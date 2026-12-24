import { query } from '../db';
import { broadcastSse } from './sseEvents';
import { projectMembers, notifyMembers, tpMemberIds } from './sharedProjects';
import { ensureTeamFilesSchema } from './teamFiles';
import { ensureTeamKnowledgeSchema } from './teamKnowledge';

/**
 * Teams = the successor of projects (Sam, 2026-12-01). The `projects` table stays the team table, so chats, members, files,
 * agents, memory and federation keep their ids and keys; a team adds channels, roles, mentions and (later) sources.
 * Roles: owner (projects.user_id), admin and member (project_members.role). Phase 2/3 hooks in the model:
 * projects.settings (jsonb: knowledge, M365), team_sources (SharePoint/OneDrive), project_memory.kind/source.
 */
export type TeamRole = 'owner' | 'admin' | 'member';

export async function ensureTeamsSchema(): Promise<void> {
  await query("ALTER TABLE project_members ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member'");
  await query("ALTER TABLE projects ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'::jsonb");
  await query(`CREATE TABLE IF NOT EXISTS team_channels (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name VARCHAR(60) NOT NULL,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    is_private BOOLEAN NOT NULL DEFAULT FALSE,
    position INTEGER NOT NULL DEFAULT 0,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await query('CREATE UNIQUE INDEX IF NOT EXISTS team_channels_name_idx ON team_channels (project_id, lower(name))');
  await query('CREATE UNIQUE INDEX IF NOT EXISTS team_channels_default_idx ON team_channels (project_id) WHERE is_default');
  // NULL channel = Algemeen; NULL claude_mode in a project = 'always' (old project chats, also federation imports)
  await query('ALTER TABLE conversations ADD COLUMN IF NOT EXISTS channel_id UUID REFERENCES team_channels(id) ON DELETE SET NULL');
  await query('ALTER TABLE conversations ADD COLUMN IF NOT EXISTS claude_mode TEXT');
  await query('CREATE INDEX IF NOT EXISTS idx_conv_channel ON conversations(channel_id)');
  await query(`CREATE TABLE IF NOT EXISTS team_mentions (
    message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    from_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (message_id, user_id)
  )`);
  await query('CREATE INDEX IF NOT EXISTS team_mentions_user_idx ON team_mentions (user_id, created_at DESC)');
  // fase 2/3: bronnen (SharePoint/OneDrive) en herkomst van kennis
  await query(`CREATE TABLE IF NOT EXISTS team_sources (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await query("ALTER TABLE project_memory ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'fact'");
  await query('ALTER TABLE project_memory ADD COLUMN IF NOT EXISTS source_ref TEXT');
  await ensureTeamFilesSchema();
  await ensureTeamKnowledgeSchema();

  // one-time migration: existing members keep what they could do (admin); everyone gets the channel Algemeen
  const done = await query("SELECT 1 FROM system_config WHERE key = 'teams_migrated'");
  if (!done.rowCount) {
    await query("UPDATE project_members SET role = 'admin'");
    await query("INSERT INTO system_config (key, value) VALUES ('teams_migrated', now()::text) ON CONFLICT DO NOTHING");
  }
  await query("UPDATE conversations SET claude_mode = 'always' WHERE project_id IS NOT NULL AND claude_mode IS NULL");

  // Teams v3: projects under a team (replace the channels). team_channels stays in place (nothing dropped), but is no longer used.
  await query(`CREATE TABLE IF NOT EXISTS team_projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    team_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name VARCHAR(60) NOT NULL,
    restricted BOOLEAN NOT NULL DEFAULT FALSE,
    folder JSONB,
    position INTEGER NOT NULL DEFAULT 0,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await query('CREATE UNIQUE INDEX IF NOT EXISTS team_projects_name_idx ON team_projects (team_id, lower(name))');
  await query(`CREATE TABLE IF NOT EXISTS team_project_members (
    tp_id UUID NOT NULL REFERENCES team_projects(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (tp_id, user_id)
  )`);
  // per item: state 'off' = team item switched off in this project, 'on' = own item added to the project
  await query(`CREATE TABLE IF NOT EXISTS team_project_links (
    tp_id UUID NOT NULL REFERENCES team_projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    ref_id UUID NOT NULL,
    state TEXT NOT NULL,
    added_by UUID REFERENCES users(id) ON DELETE SET NULL,
    PRIMARY KEY (tp_id, kind, ref_id)
  )`);
  await query('ALTER TABLE conversations ADD COLUMN IF NOT EXISTS team_project_id UUID REFERENCES team_projects(id) ON DELETE SET NULL');
  await query('CREATE INDEX IF NOT EXISTS idx_conv_team_project ON conversations(team_project_id)');
  await query('ALTER TABLE project_memory ADD COLUMN IF NOT EXISTS tp_id UUID REFERENCES team_projects(id) ON DELETE CASCADE');
  await query('ALTER TABLE team_docs ADD COLUMN IF NOT EXISTS tp_id UUID REFERENCES team_projects(id) ON DELETE CASCADE');
  // one-time (idempotent): the folder of the old default channel (#Algemeen) becomes the main folder of the team.
  // Chats of the channels need no move: channel_id is no longer read, so they belong to the team itself.
  const v3 = await query("SELECT 1 FROM system_config WHERE key = 'teams_v3_migrated'");
  if (!v3.rowCount) {
    await query(`UPDATE projects p SET settings = jsonb_set(COALESCE(p.settings, '{}'::jsonb), '{rootFolder}', c.folder)
      FROM team_channels c WHERE c.project_id = p.id AND c.is_default AND c.folder IS NOT NULL
        AND NOT (COALESCE(p.settings, '{}'::jsonb) ? 'rootFolder')`);
    await query("INSERT INTO system_config (key, value) VALUES ('teams_v3_migrated', now()::text) ON CONFLICT DO NOTHING");
  }
  // one-time (idempotent): rootFolder (was a hard boundary) becomes startFolder (only where the Files tab opens)
  const v4 = await query("SELECT 1 FROM system_config WHERE key = 'teams_v4_startfolder'");
  if (!v4.rowCount) {
    await query(`UPDATE projects SET settings = jsonb_set(settings - 'rootFolder', '{startFolder}', settings->'rootFolder')
      WHERE settings ? 'rootFolder' AND NOT (settings ? 'startFolder')`);
    await query("UPDATE projects SET settings = settings - 'rootFolder' WHERE settings ? 'rootFolder'");
    await query("INSERT INTO system_config (key, value) VALUES ('teams_v4_startfolder', now()::text) ON CONFLICT DO NOTHING");
  }
}

export async function defaultChannelId(projectId: string): Promise<string> {
  const r = await query<{ id: string }>('SELECT id FROM team_channels WHERE project_id = $1 AND is_default', [projectId]);
  if (r.rows[0]) return r.rows[0].id;
  const ins = await query<{ id: string }>(
    `INSERT INTO team_channels (project_id, name, is_default) VALUES ($1,'Algemeen',TRUE) ON CONFLICT DO NOTHING RETURNING id`, [projectId]);
  return ins.rows[0]?.id ?? (await query<{ id: string }>('SELECT id FROM team_channels WHERE project_id = $1 AND is_default', [projectId])).rows[0].id;
}

export async function teamRole(projectId: string, userId: string): Promise<TeamRole | null> {
  const r = await query<{ owner: boolean; role: string | null }>(
    `SELECT (p.user_id = $2) AS owner, (SELECT role FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = $2) AS role
     FROM projects p WHERE p.id = $1`, [projectId, userId]);
  const x = r.rows[0];
  if (!x) return null;
  if (x.owner) return 'owner';
  return x.role === 'admin' ? 'admin' : x.role ? 'member' : null;
}
export const canManage = (r: TeamRole | null) => r === 'owner' || r === 'admin';

/** The effective Claude mode of a conversation: 'mention' | 'always' (null = not a team chat). */
export async function claudeModeOf(convId: string): Promise<'mention' | 'always' | null> {
  const r = await query<{ project_id: string | null; claude_mode: string | null }>('SELECT project_id, claude_mode FROM conversations WHERE id = $1', [convId]);
  const c = r.rows[0];
  if (!c?.project_id) return null;
  return c.claude_mode === 'mention' ? 'mention' : 'always';
}

// ── @mentions ──
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Members named with @ in the text (full name, or first name when it is unique in the team), and whether Claude is named. */
export function parseMentions(content: string, members: Array<{ id: string; name: string }>): { userIds: string[]; claude: boolean } {
  const text = content.normalize('NFC');
  const hit = (n: string) => new RegExp(`(^|[^\\p{L}\\p{N}])@${esc(n)}(?![\\p{L}\\p{N}])`, 'iu').test(text);
  const firsts = new Map<string, number>();
  for (const m of members) { const f = m.name.split(/\s+/)[0].toLowerCase(); firsts.set(f, (firsts.get(f) ?? 0) + 1); }
  const userIds = members.filter((m) => {
    if (hit(m.name)) return true;
    const f = m.name.split(/\s+/)[0];
    return f.length > 1 && firsts.get(f.toLowerCase()) === 1 && hit(f);
  }).map((m) => m.id);
  return { userIds, claude: hit('Claude') };
}

/** People who may be mentioned in a chat: the team, or only the selection of a restricted team project. */
async function mentionable(projectId: string, conversationId: string) {
  const all = await projectMembers(projectId);
  const tp = (await query<{ t: string | null; r: boolean | null }>(
    `SELECT c.team_project_id AS t, tp.restricted AS r FROM conversations c LEFT JOIN team_projects tp ON tp.id = c.team_project_id WHERE c.id = $1`, [conversationId])).rows[0];
  if (!tp?.t || !tp.r) return all;
  const ids = new Set(await tpMemberIds(projectId, tp.t));
  return all.filter((m) => ids.has(m.id));
}

/** Store the mentions of a message and tell the people (in-app via SSE, push when away). */
export async function recordMentions(o: { projectId: string; projectName: string; conversationId: string; messageId: string; fromId: string; fromName: string; content: string }): Promise<string[]> {
  const members = await mentionable(o.projectId, o.conversationId);
  const { userIds } = parseMentions(o.content, members);
  const targets = userIds.filter((u) => u !== o.fromId);
  for (const u of targets) {
    await query('INSERT INTO team_mentions (message_id, conversation_id, project_id, user_id, from_user_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [o.messageId, o.conversationId, o.projectId, u, o.fromId]);
  }
  if (targets.length) {
    const { sendPushToUser } = await import('./pushNotifications');
    const body = o.content.replace(/\s+/g, ' ').trim().slice(0, 140);
    await Promise.all(targets.map((u) => sendPushToUser(u, {
      title: `${o.fromName} noemde je in ${o.projectName}`, body, url: `/teams/${o.projectId}/${o.conversationId}`, conversationId: o.conversationId, tag: `mention-${o.conversationId}`,
    }, { onlyAway: true }).catch(() => undefined)));
  }
  return targets;
}

/** Post a message that only goes to the members (no Claude run). */
export async function postMemberMessage(o: { conversationId: string; projectId: string; projectName: string; userId: string; userName: string; content: string }): Promise<{ id: string; mentions: string[] }> {
  const members = await mentionable(o.projectId, o.conversationId);
  const { userIds } = parseMentions(o.content, members);
  const ins = await query<{ id: string }>(
    `INSERT INTO messages (conversation_id, role, content, metadata, user_id) VALUES ($1,'user',$2,$3::jsonb,$4) RETURNING id`,
    [o.conversationId, o.content, JSON.stringify({ team_only: true, ...(userIds.length ? { mentions: userIds } : {}) }), o.userId]);
  const id = ins.rows[0].id;
  await query('UPDATE conversations SET updated_at = now() WHERE id = $1', [o.conversationId]);
  await query(`INSERT INTO conversation_reads (conversation_id, user_id, last_read_at) VALUES ($1,$2,now())
               ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_read_at = now()`, [o.conversationId, o.userId]);
  const mentions = await recordMentions({ projectId: o.projectId, projectName: o.projectName, conversationId: o.conversationId, messageId: id, fromId: o.userId, fromName: o.userName, content: o.content });
  broadcastSse('conversation-update', { action: 'message', userId: o.userId, conversationId: o.conversationId });
  await notifyMembers(o.projectId, { action: 'shared', conversationId: o.conversationId, userId: o.userId, mention: mentions.length > 0 });
  return { id, mentions };
}

// ── Usage per member: vragers op eigen account (usage_logs.user_id = the asker) ──
export type UsageRange = '7d' | 'month' | 'prev';
export async function teamUsage(projectId: string, range: UsageRange) {
  const [from, to] = range === '7d' ? ["now() - interval '7 days'", 'now()']
    : range === 'month' ? ["date_trunc('month', now())", 'now()']
    : ["date_trunc('month', now()) - interval '1 month'", "date_trunc('month', now())"];
  const r = await query<{ user_id: string; questions: number; tokens: string }>(
    `SELECT u.user_id, count(*)::int AS questions, COALESCE(sum(u.input_tokens + u.output_tokens),0)::text AS tokens
     FROM usage_logs u JOIN conversations c ON c.id = u.conversation_id
     WHERE c.project_id = $1 AND u.created_at >= ${from} AND u.created_at < ${to} GROUP BY u.user_id`, [projectId]);
  const total = r.rows.reduce((n, x) => n + Number(x.tokens), 0);
  return r.rows.map((x) => ({ user_id: x.user_id, questions: x.questions, tokens: Number(x.tokens), share: total ? Number(x.tokens) / total : 0 }));
}
