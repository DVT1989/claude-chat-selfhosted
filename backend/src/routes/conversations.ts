import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { query } from '../db';
import { requireAuth } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { resumeUserNow, scheduleResume, cancelScheduledResume, getScheduledResumeTime, getScheduledResumeInfo } from '../services/scheduler';
import { broadcastSse, broadcastSseTo } from '../services/sseEvents';
import { unreadConversations, markRead, actionNeededSql } from '../services/unread';
import { messagePreview } from '../services/preview';
import { activeTaskList } from '../services/streamBroker';
import { activeAgentCalls } from '../services/claudeCode';
import { archiveConversation, restoreConversation } from '../services/conversationArchive';
import { discardEmptyConversation } from '../services/conversationPurge';

import { searchConversationContent } from '../services/history';
import { convAccess, tpVisibleSql, notifyMembers, projectAccess, projectMembers } from '../services/sharedProjects';

export const conversationsRouter = Router();
conversationsRouter.use(requireAuth);

// List conversations for current user
conversationsRouter.get('/', async (req: Request, res: Response, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit as string ?? '50', 10) || 50, 1), 100);
    const offset = Math.max(parseInt(req.query.offset as string ?? '0', 10) || 0, 0);
    // main = own chats, auto = automatic tasks and Telegram/WhatsApp, archive = archived (both kinds)
    const view = ['auto', 'archive'].includes(req.query.view as string) ? (req.query.view as string) : 'main';
    // an automatic conversation that needs the user (open question or run error) moves to the main list until it is read
    const act = actionNeededSql('c', '$1');
    const viewSql = view === 'archive' ? "c.status = 'archived'" : view === 'auto' ? `c.status = 'active' AND c.list_kind = 'auto' AND NOT ${act}` : `c.status = 'active' AND (c.list_kind = 'chat' OR ${act})`;

    const result = await query<{
      id: string; title: string; model: string; status: string; archived_at: string | null; list_kind: string; action_needed: boolean; action_kind: string | null; source: string | null;
      provider_account_id: string | null; token_count: number; project_id: string | null; team_project_id: string | null; claude_mode: string | null; user_id: string;
      updated_at: string; created_at: string;
      last_role: string | null; last_tail: string | null; avatar: unknown; agent_id: string | null;
    }>(
      `SELECT c.id, c.title, c.model, c.status, c.archived_at, c.list_kind, ${act} AS action_needed,
              CASE WHEN ${act} THEN (SELECT CASE WHEN m.metadata ? 'error' THEN 'error' ELSE 'question' END FROM messages m WHERE m.conversation_id = c.id AND m.role IN ('user','assistant') ORDER BY m.created_at DESC LIMIT 1) END AS action_kind,
              CASE WHEN c.metadata->>'task_id' IS NOT NULL THEN 'task' WHEN c.metadata->>'telegram' = 'true' OR c.metadata->>'telegram_agent_bot' IS NOT NULL THEN 'telegram' WHEN COALESCE(c.metadata->>'whatsapp', 'false') <> 'false' OR c.metadata->>'whatsapp_own' = 'true' THEN 'whatsapp' END AS source, c.provider_account_id, c.user_id,
              c.token_count, c.project_id, c.team_project_id, CASE WHEN c.project_id IS NULL THEN NULL WHEN c.claude_mode = 'mention' THEN 'mention' ELSE 'always' END AS claude_mode, c.updated_at, c.created_at, c.metadata->'avatar' AS avatar, c.metadata->>'agent_id' AS agent_id,
              lm.role AS last_role, lm.tail AS last_tail
       FROM conversations c
       -- Last message for the WhatsApp-style preview line; only its tail (tool answers can be huge)
       LEFT JOIN LATERAL (
         SELECT m.role, right(m.content, 6000) AS tail
         FROM messages m
         WHERE m.conversation_id = c.id AND m.role IN ('user', 'assistant')
         ORDER BY m.created_at DESC
         LIMIT 1
       ) lm ON true
       LEFT JOIN projects pj ON pj.id = c.project_id
       WHERE ${viewSql}
         -- own loose chats, plus every chat of a project that is mine or that I am a member of
         AND ((c.project_id IS NULL AND c.user_id = $1) OR pj.user_id = $1
              OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = c.project_id AND pm.user_id = $1))
         AND ${tpVisibleSql('c', '$1')}
         -- the admin system conversation lives under Settings → Admin-chat, not in the chat list
         AND COALESCE((c.metadata->>'isSystem')::boolean, false) = false
         -- Claude sessions on a device live in that device's activity log, not in the chat list
         AND COALESCE((c.metadata->>'device_log')::boolean, false) = false
         -- device terminal sessions (Claude taking over a terminal) live on the device page
         AND c.metadata->>'deviceTerminal' IS NULL
         -- agent workplaces (delegations) are reached through their card in the parent conversation
         AND c.metadata->>'delegation_id' IS NULL
       ORDER BY c.updated_at DESC
       LIMIT $2 OFFSET $3`,
      [req.user!.userId, limit, offset],
    );

    // unread: conversations, not messages (dots per row, count per folder, total for the rail and the app icon)
    const un = await unreadConversations(req.user!.userId);
    const unreadMsgs = new Map(un.map((u) => [u.id, u.messages]));
    const teamUnreadIds = new Set(un.filter((u) => u.shared).map((u) => u.id));
    const unread_projects: Record<string, number> = {};
    for (const u of un) if (u.project_id && u.status === 'active') unread_projects[u.project_id] = (unread_projects[u.project_id] ?? 0) + 1;
    res.json({
      // archived conversations never count; automatic ones are counted apart (tab badge) and in the total
      unread_total: un.filter((u) => u.status === 'active').length,
      // unread chats in shared projects (Teams): the Teams icon shows these, the Chats icon the rest
      // the admin chat (only counted while its bell is on): shown on the Admin-chat item, not on Chats
      unread_admin: un.filter((u) => u.status === 'active' && u.system).length,
      unread_teams: un.filter((u) => u.status === 'active' && u.shared).length,
      unread_auto: un.filter((u) => u.status === 'active' && u.list_kind === 'auto' && !u.action && !u.system).length,
      unread_projects,
      conversations: result.rows.map(({ last_role, last_tail, ...c }) => ({
        ...c,
        is_unread: unreadMsgs.has(c.id),
        unread_team: teamUnreadIds.has(c.id),
        unread_messages: unreadMsgs.get(c.id) ?? 0,
        last_message: last_role ? { role: last_role, preview: messagePreview(last_tail) } : null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// Mark a conversation as read (open + tab visible). Other devices of the user update through SSE.
conversationsRouter.post('/:id/read', async (req: Request, res: Response, next) => {
  try {
    const acc = await convAccess(String(req.params.id), req.user!.userId);
    if (!acc) throw new AppError(404, 'Gesprek niet gevonden');
    await markRead(acc.conversationId, req.user!.userId);
    broadcastSseTo([req.user!.userId], 'conversation-update', { action: 'read', conversationId: acc.conversationId, userId: req.user!.userId });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Conversations of this user with a Claude run going on: their own run, or an agent working for them (delegation).
// `who` per conversation: the people/agents busy in it, the one who started first first (colour: team member colour,
// agent colour, null = the viewer's accent in a normal chat).
export interface BusyWho { key: string; name: string; color: string | null; agent: boolean }
// Search in the message content (list search bar); own conversations only. Before '/:id'.
conversationsRouter.get('/search', async (req: Request, res: Response, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    if (q.trim().length < 3) return res.json({ hits: [] });
    res.json({ hits: await searchConversationContent(req.user!.userId, q, 30) });
  } catch (e) { next(e); }
});

conversationsRouter.get('/busy', async (req: Request, res: Response, next) => {
  try {
    const started = new Map<string, number>();
    for (const t of activeTaskList()) if (/^[0-9a-f-]{36}$/i.test(t.conversationId)) started.set(t.conversationId, t.startedAt);
    const running = [...started.keys()];
    if (running.length === 0) { res.json({ ids: [], who: {} }); return; }
    const uid = req.user!.userId;
    const r = await query<{ id: string }>(
      `WITH run AS (SELECT unnest($1::uuid[]) AS id),
            ids AS (SELECT id FROM run
                    UNION SELECT d.parent_conversation_id FROM agent_delegations d JOIN run ON run.id = d.conversation_id
                    WHERE d.parent_conversation_id IS NOT NULL)
       SELECT DISTINCT c.id FROM conversations c JOIN ids ON ids.id = c.id
       LEFT JOIN projects pj ON pj.id = c.project_id
       WHERE c.status != 'deleted'
         AND ((c.project_id IS NULL AND c.user_id = $2) OR pj.user_id = $2
              OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = c.project_id AND pm.user_id = $2))
         AND ${tpVisibleSql('c', '$2')}`,
      [running, uid]);
    const ids = r.rows.map((x) => x.id);
    res.json({ ids, who: await busyWho(ids, started) });
  } catch (err) { next(err); }
});

async function busyWho(ids: string[], started: Map<string, number>): Promise<Record<string, BusyWho[]>> {
  if (ids.length === 0) return {};
  const conv = (await query<{ id: string; project_id: string | null; user_id: string; asker: string | null }>(
    `SELECT c.id, c.project_id, c.user_id,
            (SELECT m.user_id FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user' ORDER BY m.created_at DESC LIMIT 1) AS asker
     FROM conversations c WHERE c.id = ANY($1::uuid[])`, [ids])).rows;
  const del = (await query<{ conversation_id: string; parent_conversation_id: string | null; user_id: string; agent_id: string | null }>(
    `SELECT conversation_id, parent_conversation_id, user_id, agent_id FROM agent_delegations
     WHERE conversation_id = ANY($1::uuid[]) OR parent_conversation_id = ANY($1::uuid[])`, [ids])).rows;
  const userIds = new Set<string>(); const agentIds = new Set<string>(); const projIds = new Set<string>();
  for (const c of conv) { userIds.add(c.asker ?? c.user_id); if (c.project_id) projIds.add(c.project_id); }
  for (const d of del) { userIds.add(d.user_id); if (d.agent_id) agentIds.add(d.agent_id); }
  const relevant = new Set<string>([...ids, ...del.map((d) => d.conversation_id)]);
  const calls = [...activeAgentCalls.values()].filter((a) => a.conversationId && relevant.has(a.conversationId));
  for (const a of calls) if (a.agentId) agentIds.add(a.agentId);
  const agentNames = calls.filter((a) => !a.agentId).map((a) => a.agentName);
  const names = new Map((await query<{ id: string; name: string }>('SELECT id, COALESCE(name, email) AS name FROM users WHERE id = ANY($1::uuid[])', [[...userIds]])).rows.map((u) => [u.id, u.name]));
  const agents = new Map((await query<{ id: string; name: string; color: string | null }>('SELECT id, name, color FROM agents WHERE id = ANY($1::uuid[]) OR name = ANY($2::text[])', [[...agentIds], agentNames])).rows.map((a) => [a.id, a]));
  const cols = new Map<string, string>(); // `${project}:${user}` -> colour
  if (projIds.size) {
    const pc = (await query<{ pid: string; uid: string; color: string | null }>(
      `SELECT id AS pid, user_id AS uid, owner_color AS color FROM projects WHERE id = ANY($1::uuid[])
       UNION ALL SELECT project_id, user_id, color FROM project_members WHERE project_id = ANY($1::uuid[])`, [[...projIds]])).rows;
    for (const x of pc) if (x.color) cols.set(`${x.pid}:${x.uid}`, x.color);
  }
  const first = (n: string) => n.split(/\s+/)[0] || n;
  const out: Record<string, BusyWho[]> = {};
  for (const c of conv) {
    const entries: Array<{ at: number; w: BusyWho }> = [];
    const at = (id: string) => started.get(id) ?? Number.MAX_SAFE_INTEGER;
    const human = (uidX: string, t: number) => entries.push({ at: t, w: { key: `u:${uidX}`, name: first(names.get(uidX) ?? '?'), color: (c.project_id && cols.get(`${c.project_id}:${uidX}`)) || null, agent: false } });
    const agent = (aid: string | null, t: number) => { const a = aid ? agents.get(aid) : null; if (a) entries.push({ at: t + 1, w: { key: `a:${a.id}`, name: a.name, color: a.color, agent: true } }); };
    if (started.has(c.id) && !del.some((d) => d.conversation_id === c.id)) human(c.asker ?? c.user_id, at(c.id));
    for (const d of del) {
      if (d.conversation_id === c.id) { human(d.user_id, at(c.id)); agent(d.agent_id, at(c.id)); }
      else if (d.parent_conversation_id === c.id && started.has(d.conversation_id)) { human(d.user_id, at(d.conversation_id)); agent(d.agent_id, at(d.conversation_id)); }
    }
    // agents working in this chat right now (Agent tool / SendMessage chains, subagents), also in the workplace of a delegation
    const parentOf = (x: string | undefined) => (x ? del.find((d) => d.conversation_id === x)?.parent_conversation_id ?? null : null);
    for (const a of calls) {
      if (a.conversationId !== c.id && parentOf(a.conversationId) !== c.id) continue;
      const ag = (a.agentId && agents.get(a.agentId)) || [...agents.values()].find((x) => x.name === a.agentName);
      if (ag) entries.push({ at: a.since, w: { key: `a:${ag.id}`, name: ag.name, color: ag.color, agent: true } });
    }
    const seen = new Set<string>();
    out[c.id] = entries.sort((x, y) => x.at - y.at).map((e) => e.w).filter((w) => !seen.has(w.key) && seen.add(w.key)).slice(0, 4);
  }
  return out;
}

// Own avatar per conversation: initials (default), an emoji or a small image (data URL, resized in the browser)
conversationsRouter.put('/:id/avatar', async (req: Request, res: Response, next) => {
  try {
    const body = z.discriminatedUnion('type', [
      z.object({ type: z.literal('initials') }),
      z.object({ type: z.literal('emoji'), value: z.string().min(1).max(16) }),
      z.object({ type: z.literal('image'), value: z.string().max(2_900_000).regex(/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/)
        .refine((v) => v.length <= 400_000 || v.startsWith('data:image/gif;'), 'GIF max 2 MB') }),
    ]).parse(req.body);
    const id = String(req.params.id);
    const acc = await convAccess(id, req.user!.userId);
    if (!acc) throw new AppError(404, 'Conversation not found');
    if (acc.projectId && acc.ownerId !== req.user!.userId && acc.projectOwnerId !== req.user!.userId) throw new AppError(403, 'Alleen de schrijver of de teameigenaar past dit gesprek aan');
    const avatar = body.type === 'initials' ? null
      : body.type === 'emoji' ? { type: 'emoji', value: body.value }
      : { type: 'image', v: Date.now().toString(36) };
    await query(
      `UPDATE conversations SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'avatar' - 'avatar_img')
         || CASE WHEN $2::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('avatar', $2::jsonb) END
         || CASE WHEN $3::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('avatar_img', $3::text) END
       WHERE id = $1`,
      [id, avatar ? JSON.stringify(avatar) : null, body.type === 'image' ? body.value : null]);
    if (acc.projectId) await notifyMembers(acc.projectId, { action: 'project', conversationId: id });
    res.json({ avatar });
  } catch (err) { next(err); }
});

conversationsRouter.get('/:id/avatar.img', async (req: Request, res: Response, next) => {
  try {
    const id = String(req.params.id);
    if (!(await convAccess(id, req.user!.userId))) throw new AppError(404, 'Conversation not found');
    const r = await query<{ img: string | null }>("SELECT metadata->>'avatar_img' AS img FROM conversations WHERE id = $1", [id]);
    const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/.exec(r.rows[0]?.img ?? '');
    if (!m) throw new AppError(404, 'No avatar');
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(Buffer.from(m[2], 'base64'));
  } catch (err) { next(err); }
});

// Get single conversation + messages
conversationsRouter.get('/:id', async (req: Request, res: Response, next) => {
  try {
    const { id } = req.params as Record<string, string>;

    const convResult = await query<{
      id: string; user_id: string; title: string; model: string;
      status: string; provider_account_id: string | null;
      token_count: number; metadata: Record<string, unknown>;
      updated_at: string; created_at: string;
    }>(
      `SELECT id, user_id, title, model, status, provider_account_id,
              token_count, metadata, updated_at, created_at
       FROM conversations WHERE id = $1`,
      [id],
    );

    // own chat, or a chat of a project the user is a member of; anyone else gets a 404
    const acc = await convAccess(id, req.user!.userId);
    if (!convResult.rows[0] || !acc) throw new AppError(404, 'Conversation not found');
    const members = acc.projectId && acc.shared ? await projectMembers(acc.projectId) : null;

    // Default: the last 15 messages (+ has_more); ?before=<message id> pages further back; ?all=1 = everything
    const all = req.query.all === '1';
    const lim = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '15'), 10) || 15));
    const before = typeof req.query.before === 'string' ? req.query.before : '';
    let rows: Record<string, unknown>[];
    let hasMore = false;
    if (all) {
      rows = (await query(
        `SELECT id, conversation_id, role, content, token_count, metadata, created_at, user_id
         FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
        [id],
      )).rows;
    } else {
      if (before && !/^[0-9a-f-]{36}$/i.test(before)) throw new AppError(400, 'Invalid before');
      const r = await query(
        `SELECT id, conversation_id, role, content, token_count, metadata, created_at, user_id
         FROM messages WHERE conversation_id = $1
           ${before ? 'AND (created_at, id) < (SELECT created_at, id FROM messages WHERE id = $3 AND conversation_id = $1)' : ''}
         ORDER BY created_at DESC, id DESC LIMIT $2`,
        before ? [id, lim + 1, before] : [id, lim + 1],
      );
      hasMore = r.rows.length > lim;
      rows = r.rows.slice(0, lim).reverse();
    }
    const messagesResult = { rows };

    const connectorsResult = await query(
      `SELECT c.id, c.name, c.type FROM connectors c
       INNER JOIN conversation_connectors cc ON cc.connector_id = c.id
       WHERE cc.conversation_id = $1`,
      [id],
    );

    res.json({
      conversation: convResult.rows[0],
      messages: messagesResult.rows,
      has_more: hasMore,
      connectors: connectorsResult.rows,
      project_id: acc.projectId,
      team_project_id: acc.teamProjectId,
      claude_mode: acc.projectId ? await (await import('../services/teams')).claudeModeOf(id) : null,
      members: members?.map((m) => ({ id: m.id, name: m.name, avatar: m.avatar && m.avatar.length < 3_000_000 ? m.avatar : null, is_owner: m.is_owner })) ?? null,
    });
  } catch (err) {
    next(err);
  }
});

// Create conversation
conversationsRouter.post('/', async (req: Request, res: Response, next) => {
  try {
    const schema = z.object({
      title: z.string().min(1).max(500).optional(),
      model: z.string().max(100).optional(),
      connectorIds: z.array(z.string().uuid()).optional(),
      /** a Claude session on this device: kept out of the chat list, shown in the device's activities */
      deviceId: z.string().uuid().optional(),
      projectId: z.string().uuid().optional(),
      /** team chat: optionally in a project of the team, and when Claude answers */
      teamProjectId: z.string().uuid().optional(),
      claudeMode: z.enum(['mention', 'always']).optional(),
      /** direct chat with this agent: every run in the conversation is that agent */
      agentId: z.string().uuid().optional(),
    });
    const body = schema.parse(req.body);

    // Resolve initial model: explicit body.model > user's default_model > 'sonnet'
    let initialModel = body.model;
    if (!initialModel) {
      const u = await query<{ default_model: string | null }>(
        'SELECT default_model FROM users WHERE id = $1',
        [req.user!.userId],
      );
      initialModel = u.rows[0]?.default_model ?? 'sonnet';
    }

    if (body.projectId) {
      if (!await projectAccess(body.projectId, req.user!.userId)) throw new AppError(404, 'Project not found');
    }
    let teamProjectId: string | null = null;
    if (body.teamProjectId) {
      if (!body.projectId) throw new AppError(400, 'Project zonder team');
      const ok = await query(
        `SELECT 1 FROM team_projects tp WHERE tp.id = $1 AND tp.team_id = $2
           AND (NOT tp.restricted OR EXISTS (SELECT 1 FROM team_project_members m WHERE m.tp_id = tp.id AND m.user_id = $3))`,
        [body.teamProjectId, body.projectId, req.user!.userId]);
      if (!ok.rowCount) throw new AppError(404, 'Project niet gevonden');
      teamProjectId = body.teamProjectId;
    }
    let agentId: string | null = null;
    if (body.agentId) {
      const { listAgents } = await import('../services/agents');
      if (!(await listAgents(req.user!.userId)).some((a) => a.id === body.agentId && a.is_active)) throw new AppError(404, 'Agent niet gevonden');
      agentId = body.agentId;
    }

    const result = await query<{
      id: string; title: string; model: string; status: string; project_id: string | null;
      token_count: number; updated_at: string; created_at: string;
    }>(
      `INSERT INTO conversations (user_id, title, model, metadata, project_id, team_project_id, claude_mode)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
       RETURNING id, title, model, status, project_id, team_project_id, claude_mode, token_count, updated_at, created_at`,
      [
        req.user!.userId,
        body.title ?? 'New conversation',
        initialModel,
        JSON.stringify({ ...(body.deviceId ? { device_id: body.deviceId, device_log: true } : {}), ...(agentId ? { agent_id: agentId } : {}) }),
        body.projectId ?? null,
        teamProjectId,
        body.projectId ? (body.claudeMode ?? 'mention') : null,
      ],
    );

    const conv = result.rows[0];

    // Link connectors
    if (body.connectorIds?.length) {
      for (const connId of body.connectorIds) {
        const check = await query(
          'SELECT id FROM connectors WHERE id = $1 AND user_id = $2',
          [connId, req.user!.userId],
        );
        if (check.rows[0]) {
          await query(
            'INSERT INTO conversation_connectors (conversation_id, connector_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [conv.id, connId],
          );
        }
      }
    }

    broadcastSse('conversation-update', { action: 'created', userId: req.user!.userId });
    res.status(201).json({ conversation: conv });
  } catch (err) {
    next(err);
  }
});

conversationsRouter.post('/:id/archive', async (req: Request, res: Response, next) => {
  try {
    if (!(await archiveConversation(req.user!.userId, String(req.params.id)))) throw new AppError(404, 'Gesprek niet gevonden of al gearchiveerd');
    res.json({ ok: true });
  } catch (err) { next(err); }
});

conversationsRouter.post('/:id/restore', async (req: Request, res: Response, next) => {
  try {
    if (!(await restoreConversation(req.user!.userId, String(req.params.id)))) throw new AppError(404, 'Gesprek niet gevonden of niet gearchiveerd');
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Update conversation
// Push per conversation: off unless switched on (metadata.push_on)
conversationsRouter.get('/:id/push', async (req: Request, res: Response, next) => {
  try {
    const r = await query<{ on: boolean | null }>("SELECT (metadata->>'push_on')::boolean AS on FROM conversations WHERE id = $1 AND user_id = $2", [String(req.params.id), req.user!.userId]);
    if (!r.rows[0]) throw new AppError(404, 'Conversation not found');
    res.json({ on: !!r.rows[0].on });
  } catch (err) { next(err); }
});

conversationsRouter.put('/:id/push', async (req: Request, res: Response, next) => {
  try {
    const { on } = z.object({ on: z.boolean() }).parse(req.body);
    const r = await query("UPDATE conversations SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'push_muted') || jsonb_build_object('push_on', $1::boolean) WHERE id = $2 AND user_id = $3 RETURNING id", [on, String(req.params.id), req.user!.userId]);
    if (!r.rows[0]) throw new AppError(404, 'Conversation not found');
    res.json({ on });
  } catch (err) { next(err); }
});

conversationsRouter.put('/:id', async (req: Request, res: Response, next) => {
  try {
    const schema = z.object({
      /** empty = back to the automatic title */
      title: z.string().max(500).optional(),
      model: z.string().max(100).optional(),
      status: z.enum(['active', 'archived']).optional(),
      connectorIds: z.array(z.string().uuid()).optional(),
      /** move into a project, or null to take it out */
      projectId: z.string().uuid().nullable().optional(),
    });
    const body = schema.parse(req.body);
    const { id } = req.params as Record<string, string>;

    // Verify access: own chat, or any chat of a project the user belongs to
    const acc = await convAccess(id, req.user!.userId);
    if (!acc) throw new AppError(404, 'Conversation not found');
    const mine = acc.ownerId === req.user!.userId;
    // in a team chat only the writer or the team owner renames or archives
    if (acc.projectId && (body.title !== undefined || body.status !== undefined) && !mine && acc.projectOwnerId !== req.user!.userId) {
      throw new AppError(403, 'Alleen de schrijver of de teameigenaar past dit gesprek aan');
    }
    if (body.connectorIds !== undefined && !mine) throw new AppError(403, 'Alleen de maker past de koppelingen van dit gesprek aan');

    const updates: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    let newTitle: string | undefined;
    if (body.title !== undefined) {
      const tt = body.title.trim();
      if (tt) {
        newTitle = tt;
        updates.push(`metadata = COALESCE(metadata, '{}'::jsonb) || '{"title_locked":true}'::jsonb`);
      } else {
        // unlock: back to the automatic title, starting from the first question; the next moment may refine it
        const f = (await query<{ content: string }>(`SELECT content FROM messages WHERE conversation_id = $1 AND role = 'user' ORDER BY created_at ASC LIMIT 1`, [id])).rows[0];
        const raw = (f?.content ?? '').replace(/\s+/g, ' ').trim();
        newTitle = raw ? raw.slice(0, 80) + (raw.length > 80 ? '…' : '') : 'Nieuw gesprek';
        updates.push(`metadata = COALESCE(metadata, '{}'::jsonb) - 'title_locked' - 'title_checked'`);
      }
      updates.push(`title = $${idx++}`); values.push(newTitle);
    }
    if (body.model !== undefined) { updates.push(`model = $${idx++}`); values.push(body.model); }
    if (body.status !== undefined) { updates.push(`status = $${idx++}`); values.push(body.status); }
    if (body.projectId !== undefined) {
      // taking a chat out of a shared project (or moving it to another project) is blocked: the others still use it
      if (acc.projectId && acc.shared && body.projectId !== acc.projectId) {
        throw new AppError(409, 'Een chat in een gedeeld project kan er niet meer uit: de andere leden gebruiken hem');
      }
      if (body.projectId) {
        if (!mine && body.projectId !== acc.projectId) throw new AppError(403, 'Alleen de maker zet een eigen gesprek in een project');
        if (!await projectAccess(body.projectId, req.user!.userId)) throw new AppError(404, 'Project not found');
      }
      updates.push(`project_id = $${idx++}`); values.push(body.projectId);
    }

    if (updates.length > 0) {
      values.push(id);
      await query(`UPDATE conversations SET ${updates.join(', ')} WHERE id = $${idx}`, values);
    }

    if (body.connectorIds !== undefined) {
      await query('DELETE FROM conversation_connectors WHERE conversation_id = $1', [id]);
      for (const connId of body.connectorIds) {
        const check = await query('SELECT id FROM connectors WHERE id = $1 AND user_id = $2', [connId, req.user!.userId]);
        if (check.rows[0]) {
          await query('INSERT INTO conversation_connectors (conversation_id, connector_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, connId]);
        }
      }
    }

    if (acc.projectId && (body.title !== undefined || body.status !== undefined)) await notifyMembers(acc.projectId, { action: 'project', conversationId: id });
    if (newTitle !== undefined) broadcastSse('conversation-update', { action: 'title', userId: acc.ownerId, conversationId: id });
    res.json({ ok: true, title: newTitle });
  } catch (err) {
    next(err);
  }
});

// Delete conversation
conversationsRouter.delete('/:id', async (req: Request, res: Response, next) => {
  try {
    // the writer, or the owner of the project the chat is in
    const result = await query(
      `UPDATE conversations c SET status = 'deleted', metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('deletedAt', now()) WHERE c.id = $1
         AND c.status != 'deleted'
         AND (c.user_id = $2 OR EXISTS (SELECT 1 FROM projects p WHERE p.id = c.project_id AND p.user_id = $2))
       RETURNING c.project_id`,
      [String(req.params.id), req.user!.userId],
    );
    if (result.rowCount === 0) throw new AppError(404, 'Conversation not found');
    // the other members of the team drop the chat from their list
    const pid = result.rows[0]?.project_id as string | null;
    if (pid) await notifyMembers(pid, { action: 'deleted', conversationId: String(req.params.id) });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Definitief wissen van een leeg gesprek (nooit een bericht); 409 als er toch iets in zit
conversationsRouter.delete('/:id/empty', async (req: Request, res: Response, next) => {
  try {
    const id = String(req.params.id);
    if (activeTaskList().some((t) => t.conversationId === id)) throw new AppError(409, 'Conversation is not empty');
    const r = await discardEmptyConversation(req.user!.userId, id);
    if (r === 'notfound') throw new AppError(404, 'Conversation not found');
    if (r === 'notempty') throw new AppError(409, 'Conversation is not empty');
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Export conversation as JSON
conversationsRouter.get('/:id/export', async (req: Request, res: Response, next) => {
  try {
    const { id } = req.params as Record<string, string>;
    // own chat, or a chat of a team the user belongs to
    const convResult = await query(
      'SELECT * FROM conversations WHERE id = $1 AND status != $2',
      [id, 'deleted'],
    );
    if (!convResult.rows[0] || !(await convAccess(id, req.user!.userId))) throw new AppError(404, 'Conversation not found');

    const messagesResult = await query(
      'SELECT role, content, token_count, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC',
      [id],
    );
    const stateResult = await query('SELECT state FROM conversation_states WHERE conversation_id = $1', [id]);

    const exported = {
      version: '1.0',
      exportedAt: new Date().toISOString(),
      conversation: convResult.rows[0],
      messages: messagesResult.rows,
      state: stateResult.rows[0]?.state ?? null,
    };

    const format = String(req.query.format ?? 'json').toLowerCase();
    if (format === 'md' || format === 'markdown' || format === 'txt') {
      const md = format === 'txt';
      const c = convResult.rows[0] as { title?: string };
      const body = (messagesResult.rows as { role: string; content: unknown; created_at: string }[]).map((m) => {
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        const who = m.role === 'user' ? 'Jij' : m.role === 'assistant' ? 'Claude' : m.role;
        return md ? `[${who}] ${text}` : `## ${who}\n\n${text}`;
      }).join('\n\n');
      const out = md ? `${c.title ?? 'Gesprek'}\n\n${body}\n` : `# ${c.title ?? 'Gesprek'}\n\n${body}\n`;
      res.setHeader('Content-Type', md ? 'text/plain; charset=utf-8' : 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="conversation-${id}.${md ? 'txt' : 'md'}"`);
      res.send(out);
      return;
    }
    if (format !== 'json') throw new AppError(400, 'Onbekend formaat: gebruik json, md of txt');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="conversation-${id}.json"`);
    res.json(exported);
  } catch (err) {
    next(err);
  }
});

// ── Schedule-resume routes ────────────────────────────────────

// GET: check if a resume is scheduled for this conversation
conversationsRouter.get('/:id/schedule-resume', async (req: Request, res: Response, next) => {
  try {
    const { id } = req.params as Record<string, string>;
    // Verify ownership
    const owned = await query('SELECT id FROM conversations WHERE id = $1 AND user_id = $2 AND status != $3', [id, req.user!.userId, 'deleted']);
    if (!owned.rows[0]) throw new AppError(404, 'Conversation not found');

    const scheduledFor = await getScheduledResumeTime(id);
    // agentsOnly: only interrupted agents wait (their bubbles show it), not the conversation itself
    const info = await getScheduledResumeInfo(id);
    res.json({ scheduledFor: scheduledFor?.toISOString() ?? null, agents: info?.agents ?? [], agentsOnly: !!info && !info.message });
  } catch (err) { next(err); }
});

// POST: schedule a resume
conversationsRouter.post('/:id/schedule-resume', async (req: Request, res: Response, next) => {
  try {
    const { id } = req.params as Record<string, string>;
    const schema = z.object({
      message: z.string().min(1).max(32000),
      scheduledFor: z.string().datetime(),
    });
    const body = schema.parse(req.body);

    // Verify ownership
    const owned = await query('SELECT id FROM conversations WHERE id = $1 AND user_id = $2 AND status != $3', [id, req.user!.userId, 'deleted']);
    if (!owned.rows[0]) throw new AppError(404, 'Conversation not found');

    const executeAt = new Date(body.scheduledFor);
    await scheduleResume({ userId: req.user!.userId, conversationId: id, message: body.message }, executeAt);

    res.json({ ok: true, scheduledFor: executeAt.toISOString() });
  } catch (err) { next(err); }
});

// POST: try the waiting resumes of this user right now (button 'Nu hervatten')
conversationsRouter.post('/:id/resume-now', async (req: Request, res: Response, next) => {
  try {
    const { id } = req.params as Record<string, string>;
    const owned = await query('SELECT id FROM conversations WHERE id = $1 AND user_id = $2 AND status != $3', [id, req.user!.userId, 'deleted']);
    if (!owned.rows[0]) throw new AppError(404, 'Conversation not found');
    res.json({ ok: true, started: await resumeUserNow(req.user!.userId, 'handmatig hervat') });
  } catch (err) { next(err); }
});

// DELETE: cancel a scheduled resume
conversationsRouter.delete('/:id/schedule-resume', async (req: Request, res: Response, next) => {
  try {
    const { id } = req.params as Record<string, string>;
    const owned = await query('SELECT id FROM conversations WHERE id = $1 AND user_id = $2', [id, req.user!.userId]);
    if (!owned.rows[0]) throw new AppError(404, 'Conversation not found');

    await cancelScheduledResume(id);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Import conversation
conversationsRouter.post('/import', async (req: Request, res: Response, next) => {
  try {
    const schema = z.object({
      conversation: z.object({
        title: z.string(),
        model: z.string(),
      }),
      messages: z.array(z.object({
        role: z.string(),
        content: z.string(),
      })),
    });
    const body = schema.parse(req.body);

    const convResult = await query<{ id: string }>(
      `INSERT INTO conversations (user_id, title, model)
       VALUES ($1, $2, $3) RETURNING id`,
      [req.user!.userId, body.conversation.title, body.conversation.model],
    );
    const convId = convResult.rows[0].id;

    for (const msg of body.messages) {
      await query(
        'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)',
        [convId, msg.role, msg.content],
      );
    }

    res.status(201).json({ conversationId: convId });
  } catch (err) {
    next(err);
  }
});
