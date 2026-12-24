/**
 * Team learning: the team memory (project_memory) grows from what is said in the conversations of a team.
 *
 * Automatic (per team switched on, default off): after a quiet team conversation Haiku pulls reusable
 * knowledge out of it (customer facts, agreements, ways of working, pitfalls) and adds it as separate
 * memory items (via 'claude'). Conversations of a restricted team project only feed that project's memory (tp_id).
 *
 * Manual (a member presses the button): Haiku reads the member's OWN chats that match the team's subject
 * and the result is added as shared team knowledge. Never automatic: only on that member's request.
 *
 * Internal tool: customer names, IPs, mail addresses may stay; secrets never (scrub + hasSecret).
 * Every run is logged (team_learn_log, with the ids of the added items) and can be undone.
 */
import { query } from '../db';
import { runStructured, getAuthStatus } from './claudeCode';
import { tryAcquire, lockReason, roomBelow } from './backgroundJobs';
import { loginExpired } from './claudeAccounts';
import { hasSecret } from './learning';
import { conversationText } from './agentTraining';
import { rankConversations } from './history';
import { addProjectMemory, deleteProjectMemory } from './sharedProjects';

const MODEL = 'haiku';
const QUIET_MIN = 20;
const WINDOW_DAYS = 14;
const PER_TICK = 3;
const MANUAL_CHATS = 6;
const MAX_ITEMS = 12;

export async function ensureTeamLearningSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS team_learn_state (
    conversation_id UUID PRIMARY KEY, learned_until TIMESTAMPTZ NOT NULL)`);
  await query(`CREATE TABLE IF NOT EXISTS team_learn_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(), project_id UUID NOT NULL, tp_id UUID, user_id UUID, conversation_id UUID,
    source TEXT NOT NULL DEFAULT 'auto', memory_ids UUID[] NOT NULL DEFAULT '{}', added INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await query('CREATE INDEX IF NOT EXISTS team_learn_log_project_idx ON team_learn_log (project_id, created_at DESC)');
}

const KINDS = ['fact', 'werkwijze', 'klant'];
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: { items: { type: 'array', maxItems: MAX_ITEMS, items: { type: 'object', additionalProperties: false, required: ['kind', 'text'],
    properties: { kind: { type: 'string', enum: KINDS }, text: { type: 'string' } } } } },
};

const system = (team: string, subject: string) => `Je haalt herbruikbare teamkennis uit gesprekken voor het team "${team}" in een chat-app.${subject ? ` Onderwerp van het team: ${subject}` : ''}
Deze kennis wordt gedeeld met ALLE leden van het team en komt in het teamgeheugen. Haal er alleen uit wat het team later helpt:
- klant: vaste feiten over een klant of omgeving (naam, tenant, systemen, contactpersoon, afspraken)
- werkwijze: vaste stappen, afspraken en hoe het team iets gedaan wil hebben, inclusief valkuilen en hoe het wel moet
- fact: overige blijvende feiten (hoe iets werkt, besluiten, paden, URL's)
STRENGE REGELS:
- Interne tool: klantnamen, servers, IP-adressen, mailadressen en namen van collega's mogen WEL.
- NOOIT wachtwoorden, tokens, sleutels of andere geheimen. Staat er [weg], laat dat item weg.
- Alleen blijvende kennis; niets tijdelijks of persoonlijks (privé, gezondheid, salaris, gevoelens).
- Een punt per item, zelfstandig leesbaar, max 2 zinnen, Nederlands.
- Lege lijst is prima: liever niets dan iets onzekers.`;

const okItem = (t: string): boolean => t.length >= 8 && t.length <= 600 && !hasSecret(t) && !/\[weg\]/.test(t);

async function mayRun(userId: string): Promise<string | null> {
  if (await getAuthStatus(userId) !== 'authenticated') return 'geen Claude-account gekoppeld';
  if (loginExpired(userId)) return 'Claude-login verlopen: opnieuw koppelen';
  if (!await roomBelow(userId)) return 'sessie boven 80% of week bijna op';
  return null;
}

async function extract(userId: string, team: string, subject: string, text: string): Promise<Array<{ kind: string; text: string }>> {
  const out = await runStructured<{ items: Array<{ kind: string; text: string }> }>(userId, {
    system: system(team, subject), prompt: text, schema: SCHEMA, model: MODEL, timeoutMs: 180_000, action: 'agentleren' });
  return (out.items ?? []).map((i) => ({ kind: KINDS.includes(i.kind) ? i.kind : 'fact', text: String(i.text ?? '').trim() })).filter((i) => okItem(i.text));
}

async function store(projectId: string, tp: string | null, userId: string, convId: string | null, source: 'auto' | 'handmatig',
  items: Array<{ kind: string; text: string }>): Promise<number> {
  const ids: string[] = [];
  for (const it of items) {
    // a duplicate returns the id of the existing item; only count items that are new
    const before = (await query('SELECT 1 FROM project_memory WHERE project_id = $1 AND lower(content) = lower($2) AND tp_id IS NOT DISTINCT FROM $3::uuid', [projectId, it.text, tp])).rowCount;
    if (before) continue;
    ids.push(await addProjectMemory(projectId, { content: it.text, kind: it.kind, topic: it.kind === 'fact' ? undefined : it.kind }, { userId, via: 'claude', conversationId: convId }, tp));
  }
  if (ids.length) await query('INSERT INTO team_learn_log (project_id, tp_id, user_id, conversation_id, source, memory_ids, added) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [projectId, tp, userId, convId, source, ids, ids.length]);
  return ids.length;
}

interface Cand { id: string; user_id: string; title: string; project_id: string; tp_id: string | null; pname: string; last: Date }

async function candidates(): Promise<Cand[]> {
  return (await query<Cand>(
    `SELECT c.id, c.user_id, COALESCE(c.title, '') AS title, c.project_id, c.team_project_id AS tp_id, p.name AS pname, max(m.created_at) AS last
     FROM conversations c
     JOIN projects p ON p.id = c.project_id AND p.settings->>'learn' = 'true'
     JOIN messages m ON m.conversation_id = c.id AND m.created_at > now() - make_interval(days => $1)
     LEFT JOIN team_learn_state s ON s.conversation_id = c.id
     WHERE c.status <> 'deleted'
     GROUP BY c.id, c.user_id, c.title, c.project_id, c.team_project_id, p.name, s.learned_until
     HAVING date_trunc('milliseconds', max(m.created_at)) > COALESCE(s.learned_until, '-infinity')
        AND max(m.created_at) < now() - make_interval(mins => $2)
        AND bool_and(COALESCE(m.metadata->>'streaming', 'false') <> 'true')
     ORDER BY max(m.created_at) LIMIT $3`, [WINDOW_DAYS, QUIET_MIN, PER_TICK])).rows;
}

export async function teamLearningTick(): Promise<{ learned: number; waiting?: string }> {
  const release = tryAcquire('agentleren');
  if (!release) return { learned: 0, waiting: lockReason()! };
  let learned = 0;
  try {
    for (const c of await candidates()) {
      const why = await mayRun(c.user_id);
      if (why) return { learned, waiting: why };
      try {
        const text = await conversationText(c.id, c.title);
        if (text) learned += await store(c.project_id, c.tp_id, c.user_id, c.id, 'auto', await extract(c.user_id, c.pname, '', text));
      } catch (err) {
        console.error(`[teamleren] ${c.id}:`, (err as Error).message);
        if (loginExpired(c.user_id)) return { learned, waiting: 'Claude-login verlopen: opnieuw koppelen' };
      }
      await query(`INSERT INTO team_learn_state (conversation_id, learned_until) VALUES ($1, $2)
                   ON CONFLICT (conversation_id) DO UPDATE SET learned_until = EXCLUDED.learned_until`, [c.id, c.last]);
    }
    return { learned };
  } finally { release(); }
}

/**
 * Manual: a member lets the team knowledge grow from his OWN chats that match the subject of the team.
 * Chats that already belong to a team are left out (those fall under the team's own learning).
 */
export async function learnFromMyChats(projectId: string, tp: string | null, userId: string): Promise<{ added: number; chats: number; waiting?: string }> {
  const p = (await query<{ name: string; instructions: string }>('SELECT name, instructions FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!p) return { added: 0, chats: 0 };
  const why = await mayRun(userId);
  if (why) return { added: 0, chats: 0, waiting: why };
  const release = tryAcquire('agentleren');
  if (!release) return { added: 0, chats: 0, waiting: lockReason()! };
  try {
    const subject = p.instructions.replace(/\s+/g, ' ').trim().slice(0, 300);
    const ranked = await rankConversations(userId, [p.name, subject].filter(Boolean), 30);
    const own = (await query<{ id: string }>(
      `SELECT id FROM conversations WHERE user_id = $1 AND project_id IS NULL AND id = ANY($2::uuid[])`, [userId, ranked.map((r) => r.conversation_id)])).rows.map((r) => r.id);
    const pick = ranked.filter((r) => own.includes(r.conversation_id)).slice(0, MANUAL_CHATS);
    if (!pick.length) return { added: 0, chats: 0 };
    const texts: string[] = [];
    for (const r of pick) { const t = await conversationText(r.conversation_id, r.title); if (t) texts.push(t); }
    if (!texts.length) return { added: 0, chats: 0 };
    const items = await extract(userId, p.name, subject, texts.join('\n\n'));
    return { added: await store(projectId, tp, userId, null, 'handmatig', items), chats: texts.length };
  } finally { release(); }
}

export async function teamLearnStatus(projectId: string): Promise<{ enabled: boolean; log: Array<{ id: string; source: string; added: number; created_at: string }> }> {
  const enabled = (await query<{ on: boolean }>(`SELECT COALESCE(settings->>'learn', 'false') = 'true' AS on FROM projects WHERE id = $1`, [projectId])).rows[0]?.on ?? false;
  const log = (await query<{ id: string; source: string; added: number; created_at: string }>(
    'SELECT id, source, added, created_at FROM team_learn_log WHERE project_id = $1 ORDER BY created_at DESC LIMIT 5', [projectId])).rows;
  return { enabled, log };
}

export async function setTeamLearning(projectId: string, on: boolean): Promise<void> {
  await query(`UPDATE projects SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{learn}', to_jsonb($2::boolean)) WHERE id = $1`, [projectId, on]);
}

/** Undo one learn run (default: the last): removes the memory items it added. */
export async function revertTeamLearning(projectId: string, logId?: string): Promise<number> {
  const last = (await query<{ id: string; tp_id: string | null; memory_ids: string[] }>(
    `SELECT id, tp_id, memory_ids FROM team_learn_log WHERE project_id = $1 ${logId ? 'AND id = $2' : ''} ORDER BY created_at DESC LIMIT 1`,
    logId ? [projectId, logId] : [projectId])).rows[0];
  if (!last) return 0;
  let n = 0;
  for (const id of last.memory_ids) if (await deleteProjectMemory(projectId, id, last.tp_id)) n++;
  await query('DELETE FROM team_learn_log WHERE id = $1', [last.id]);
  return n;
}

export function startTeamLearning(): void {
  setTimeout(() => void teamLearningTick().catch((e) => console.error('[teamleren]', e)), 260_000).unref();
  setInterval(() => void teamLearningTick().catch((e) => console.error('[teamleren]', e)), 10 * 60_000).unref();
  console.log('✓ Team-leren gestart (10 min)');
}
