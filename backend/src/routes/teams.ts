import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { query } from '../db';
import { requireAuth } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { broadcastSse } from '../services/sseEvents';
import { projectAccess, projectMembers, notifyMembers, logProjectEvent, convAccess, resolveTp, tpVisibleSql } from '../services/sharedProjects';
import { teamRole, canManage, postMemberMessage, teamUsage, claudeModeOf, type UsageRange } from '../services/teams';

export const teamsRouter = Router();
teamsRouter.use(requireAuth);

const isId = (s: string) => /^[0-9a-f-]{36}$/i.test(s);

async function needTeam(req: Request, manage = false) {
  const id = String(req.params.id);
  if (!isId(id)) throw new AppError(404, 'Team niet gevonden');
  const a = await projectAccess(id, req.user!.userId);
  if (!a) throw new AppError(404, 'Team niet gevonden');
  const role = (await teamRole(id, req.user!.userId))!;
  if (manage && !canManage(role)) throw new AppError(403, 'Alleen de eigenaar of een beheerder mag dit');
  return { a, role };
}

/** Teams of the user: role, members, projects with unread counts, mentions. */
teamsRouter.get('/', async (req: Request, res: Response, next) => {
  try {
    const uid = req.user!.userId;
    const teams = (await query<{ id: string; name: string; color: string; icon: string | null; instructions: string; owner_id: string; last_activity: string | null }>(
      `SELECT p.id, p.name, p.color, p.icon, p.instructions, p.user_id AS owner_id,
              (SELECT max(c.updated_at) FROM conversations c WHERE c.project_id = p.id AND c.status != 'deleted') AS last_activity
       FROM projects p WHERE p.user_id = $1 OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = $1)
       ORDER BY COALESCE((SELECT max(c.updated_at) FROM conversations c WHERE c.project_id = p.id AND c.status != 'deleted'), p.updated_at) DESC`, [uid])).rows;
    const ids = teams.map((t) => t.id);
    // team projects the user may see (a restricted project only for the selection, owner and admins included)
    const projects = (await query<{ id: string; team_id: string; name: string; restricted: boolean; position: number; has_folder: boolean }>(
      `SELECT t.id, t.team_id, t.name, t.restricted, t.position, (t.folder IS NOT NULL) AS has_folder FROM team_projects t
       WHERE t.team_id = ANY($2::uuid[]) AND (NOT t.restricted OR EXISTS (SELECT 1 FROM team_project_members m WHERE m.tp_id = t.id AND m.user_id = $1))
       ORDER BY t.position, t.created_at`, [uid, ids])).rows;
    // unread per conversation (other members' questions since last read) and mentions since last read, per team (tp null) or project
    const unread = (await query<{ project_id: string; tp: string | null; n: number }>(
      `SELECT c.project_id, c.team_project_id AS tp, count(m.id)::int AS n FROM conversations c
       JOIN messages m ON m.conversation_id = c.id AND m.role = 'user' AND m.user_id IS NOT NULL AND m.user_id <> $1
       LEFT JOIN conversation_reads cr ON cr.conversation_id = c.id AND cr.user_id = $1
       WHERE c.status != 'deleted' AND c.project_id = ANY($2::uuid[]) AND ${tpVisibleSql('c', '$1')}
         AND m.created_at > COALESCE(cr.last_read_at, (SELECT min(created_at) FROM project_members WHERE project_id = c.project_id), now())
       GROUP BY c.project_id, c.team_project_id`, [uid, ids])).rows;
    const ment = (await query<{ project_id: string; tp: string | null; n: number }>(
      `SELECT tm.project_id, c.team_project_id AS tp, count(*)::int AS n FROM team_mentions tm JOIN conversations c ON c.id = tm.conversation_id
       LEFT JOIN conversation_reads cr ON cr.conversation_id = tm.conversation_id AND cr.user_id = $1
       WHERE tm.user_id = $1 AND tm.project_id = ANY($2::uuid[]) AND ${tpVisibleSql('c', '$1')} AND tm.created_at > COALESCE(cr.last_read_at, 'epoch')
       GROUP BY tm.project_id, c.team_project_id`, [uid, ids])).rows;
    const roles = (await query<{ project_id: string; role: string }>('SELECT project_id, role FROM project_members WHERE user_id = $1', [uid])).rows;
    const out = [];
    for (const t of teams) {
      const members = await projectMembers(t.id);
      const mine = projects.filter((p) => p.team_id === t.id).map((p) => ({
        id: p.id, name: p.name, restricted: p.restricted, has_folder: p.has_folder,
        unread: unread.filter((x) => x.tp === p.id).reduce((n, x) => n + x.n, 0), mentions: ment.filter((x) => x.tp === p.id).reduce((n, x) => n + x.n, 0) }));
      const own = (x: { project_id: string; tp: string | null }) => x.project_id === t.id && !x.tp;
      const teamUnread = unread.filter(own).reduce((n, x) => n + x.n, 0), teamMent = ment.filter(own).reduce((n, x) => n + x.n, 0);
      const role = t.owner_id === uid ? 'owner' : roles.find((r) => r.project_id === t.id)?.role === 'admin' ? 'admin' : 'member';
      out.push({ id: t.id, name: t.name, color: t.color, icon: t.icon || 'folder', instructions: t.instructions, role, last_activity: t.last_activity,
        members: members.map((m) => ({ id: m.id, name: m.name, avatar: m.avatar && m.avatar.length < 3_000_000 ? m.avatar : null, color: m.color })),
        projects: mine, team_unread: teamUnread, team_mentions: teamMent,
        unread: teamUnread + mine.reduce((n, c) => n + c.unread, 0), mentions: teamMent + mine.reduce((n, c) => n + c.mentions, 0) });
    }
    res.json({ teams: out, mentions: out.reduce((n, t) => n + t.mentions, 0) });
  } catch (err) { next(err); }
});

/** Members with their role. */
teamsRouter.get('/:id/members', async (req: Request, res: Response, next) => {
  try {
    const { a, role } = await needTeam(req);
    const members = await projectMembers(a.id);
    const roles = (await query<{ user_id: string; role: string }>('SELECT user_id, role FROM project_members WHERE project_id = $1', [a.id])).rows;
    res.json({ my_role: role, members: members.map((m) => ({ id: m.id, name: m.name, color: m.color,
      avatar: m.avatar && m.avatar.length < 3_000_000 ? m.avatar : null,
      role: m.id === a.ownerId ? 'owner' : roles.find((r) => r.user_id === m.id)?.role === 'admin' ? 'admin' : 'member' })) });
  } catch (err) { next(err); }
});

teamsRouter.put('/:id/members/:userId/role', async (req: Request, res: Response, next) => {
  try {
    const { a, role } = await needTeam(req);
    if (role !== 'owner') throw new AppError(403, 'Alleen de eigenaar wijzigt rollen');
    const { role: nr } = z.object({ role: z.enum(['admin', 'member']) }).parse(req.body);
    const target = String(req.params.userId);
    if (target === a.ownerId) throw new AppError(400, 'De eigenaar houdt zijn rol');
    const r = await query('UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2', [a.id, target, nr]);
    if (!r.rowCount) throw new AppError(404, 'Geen lid');
    await logProjectEvent(a.id, req.user!.userId, 'member.role', (await projectMembers(a.id)).find((m) => m.id === target)?.name ?? target, { role: nr });
    await notifyMembers(a.id, { action: 'project' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ── Team projects (Teams v3): owner and admins create and manage; a restricted project is invisible outside its selection ──
const projBody = z.object({ name: z.string().trim().min(1).max(60), restricted: z.boolean().optional(), memberIds: z.array(z.string().uuid()).max(200).optional() });
async function setTpMembers(teamId: string, tp: string, ids: string[]) {
  const team = new Set((await projectMembers(teamId)).map((m) => m.id));
  const ok = [...new Set(ids)].filter((u) => team.has(u));
  await query('DELETE FROM team_project_members WHERE tp_id = $1', [tp]);
  for (const u of ok) await query('INSERT INTO team_project_members (tp_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [tp, u]);
}
async function needTp(req: Request, manage = false) {
  const { a, role } = await needTeam(req, manage);
  const t = await resolveTp(a.id, req.params.tp, req.user!.userId);
  if (!t.tp) throw new AppError(404, 'Project niet gevonden');
  return { a, role, tp: t.tp };
}
const dupMsg = (e: unknown) => ((e as { code?: string }).code === '23505' ? new AppError(409, 'Er is al een project met deze naam') : e);

teamsRouter.post('/:id/projects', async (req: Request, res: Response, next) => {
  try {
    const { a } = await needTeam(req, true);
    const b = projBody.parse(req.body);
    const pos = (await query<{ n: number }>('SELECT COALESCE(max(position),0)+1 AS n FROM team_projects WHERE team_id = $1', [a.id])).rows[0].n;
    let id: string;
    try {
      id = (await query<{ id: string }>('INSERT INTO team_projects (team_id, name, restricted, position, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [a.id, b.name, !!b.restricted, pos, req.user!.userId])).rows[0].id;
    } catch (e) { throw dupMsg(e); }
    if (b.restricted) await setTpMembers(a.id, id, [req.user!.userId, ...(b.memberIds ?? [])]);
    await logProjectEvent(a.id, req.user!.userId, 'project.add', b.name);
    await notifyMembers(a.id, { action: 'project' });
    res.status(201).json({ id });
  } catch (err) { next(err); }
});

teamsRouter.get('/:id/projects/:tp', async (req: Request, res: Response, next) => {
  try {
    const { a, tp } = await needTp(req);
    const t = (await query<{ id: string; name: string; restricted: boolean; folder: unknown }>('SELECT id, name, restricted, folder FROM team_projects WHERE id = $1', [tp])).rows[0];
    const chats = (await query<{ n: number }>("SELECT count(*)::int AS n FROM conversations WHERE team_project_id = $1 AND status != 'deleted'", [tp])).rows[0].n;
    const memberIds = t.restricted ? (await query<{ user_id: string }>('SELECT user_id FROM team_project_members WHERE tp_id = $1', [tp])).rows.map((r) => r.user_id) : [];
    res.json({ id: t.id, name: t.name, team_id: a.id, restricted: t.restricted, memberIds, folder: t.folder, chat_count: chats });
  } catch (err) { next(err); }
});

teamsRouter.patch('/:id/projects/:tp', async (req: Request, res: Response, next) => {
  try {
    const { a, tp } = await needTp(req, true);
    const b = projBody.partial().parse(req.body);
    try {
      await query('UPDATE team_projects SET name = COALESCE($2, name), restricted = COALESCE($3, restricted) WHERE id = $1', [tp, b.name ?? null, b.restricted ?? null]);
    } catch (e) { throw dupMsg(e); }
    const nowRestricted = (await query<{ r: boolean }>('SELECT restricted AS r FROM team_projects WHERE id = $1', [tp])).rows[0].r;
    if (nowRestricted && (b.memberIds || b.restricted)) {
      // the person who makes a project restricted keeps access; the selection is what the client sent
      await setTpMembers(a.id, tp, [...(b.memberIds ?? (await query<{ user_id: string }>('SELECT user_id FROM team_project_members WHERE tp_id = $1', [tp])).rows.map((r) => r.user_id)), req.user!.userId]);
    }
    await logProjectEvent(a.id, req.user!.userId, 'project.edit', b.name ?? '');
    await notifyMembers(a.id, { action: 'project' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// deleting a project deletes its chats, memory and documents; the Microsoft 365 folder stays untouched
teamsRouter.delete('/:id/projects/:tp', async (req: Request, res: Response, next) => {
  try {
    const { a, tp } = await needTp(req, true);
    const name = (await query<{ name: string }>('SELECT name FROM team_projects WHERE id = $1', [tp])).rows[0].name;
    const r = await query("UPDATE conversations SET status = 'deleted' WHERE team_project_id = $1 AND status != 'deleted'", [tp]);
    await query('DELETE FROM project_memory WHERE tp_id = $1', [tp]);
    await query('DELETE FROM team_docs WHERE tp_id = $1', [tp]);
    await query('DELETE FROM team_projects WHERE id = $1', [tp]);
    await logProjectEvent(a.id, req.user!.userId, 'project.remove', name, { chats: r.rowCount ?? 0 });
    await notifyMembers(a.id, { action: 'project' });
    res.json({ ok: true, chats: r.rowCount ?? 0 });
  } catch (err) { next(err); }
});

// connectors and agents of a project: those of the team can be switched off per item, own ones can be added
teamsRouter.get('/:id/projects/:tp/links', async (req: Request, res: Response, next) => {
  try {
    const { a, tp } = await needTp(req);
    const uid = req.user!.userId;
    const links = (await query<{ kind: string; ref_id: string; state: string; added_by: string | null }>('SELECT kind, ref_id, state, added_by FROM team_project_links WHERE tp_id = $1', [tp])).rows;
    const off = (k: string, id: string) => links.some((l) => l.kind === k && l.ref_id === id && l.state === 'off');
    const on = (k: string, id: string) => links.some((l) => l.kind === k && l.ref_id === id && l.state === 'on');
    const teamConn = (await query<{ id: string; name: string; type: string }>(
      'SELECT c.id, c.name, c.type FROM project_connectors pc JOIN connectors c ON c.id = pc.connector_id WHERE pc.project_id = $1 AND c.is_active ORDER BY c.name', [a.id])).rows;
    const teamAg = (await query<{ id: string; name: string }>(
      'SELECT g.id, g.name FROM project_agents pa JOIN agents g ON g.id = pa.agent_id WHERE pa.project_id = $1 AND pa.enabled AND g.is_active ORDER BY g.name', [a.id])).rows;
    const addedConn = (await query<{ id: string; name: string; type: string }>(
      `SELECT c.id, c.name, c.type FROM team_project_links l JOIN connectors c ON c.id = l.ref_id WHERE l.tp_id = $1 AND l.kind = 'connector' AND l.state = 'on' ORDER BY c.name`, [tp])).rows;
    const addedAg = (await query<{ id: string; name: string }>(
      `SELECT g.id, g.name FROM team_project_links l JOIN agents g ON g.id = l.ref_id WHERE l.tp_id = $1 AND l.kind = 'agent' AND l.state = 'on' ORDER BY g.name`, [tp])).rows;
    const mineConn = (await query<{ id: string; name: string; type: string }>('SELECT id, name, type FROM connectors WHERE user_id = $1 AND is_active ORDER BY name', [uid])).rows;
    const mineAg = (await query<{ id: string; name: string }>('SELECT id, name FROM agents WHERE user_id = $1 AND is_active ORDER BY name', [uid])).rows;
    const teamIds = new Set([...teamConn, ...teamAg].map((x) => x.id));
    res.json({
      connectors: [...teamConn.map((c) => ({ ...c, source: 'team', enabled: !off('connector', c.id) })), ...addedConn.filter((c) => !teamIds.has(c.id)).map((c) => ({ ...c, source: 'own', enabled: true }))],
      agents: [...teamAg.map((g) => ({ ...g, source: 'team', enabled: !off('agent', g.id) })), ...addedAg.filter((g) => !teamIds.has(g.id)).map((g) => ({ ...g, source: 'own', enabled: true }))],
      available: {
        connectors: mineConn.filter((c) => !teamIds.has(c.id) && !on('connector', c.id)),
        agents: mineAg.filter((g) => !teamIds.has(g.id) && !on('agent', g.id)),
      },
    });
  } catch (err) { next(err); }
});

// body: { kind, refId, enabled } for a team item (off = state 'off', on = no row); { kind, refId, add: true|false } for an own item
teamsRouter.put('/:id/projects/:tp/links', async (req: Request, res: Response, next) => {
  try {
    const { a, tp } = await needTp(req, true);
    const b = z.object({ kind: z.enum(['connector', 'agent']), refId: z.string().uuid(), enabled: z.boolean().optional(), add: z.boolean().optional() }).parse(req.body);
    const inTeam = b.kind === 'connector'
      ? (await query('SELECT 1 FROM project_connectors WHERE project_id = $1 AND connector_id = $2', [a.id, b.refId])).rowCount
      : (await query('SELECT 1 FROM project_agents WHERE project_id = $1 AND agent_id = $2 AND enabled', [a.id, b.refId])).rowCount;
    if (inTeam) {
      if (b.enabled === undefined) throw new AppError(400, 'enabled ontbreekt');
      if (b.enabled) await query('DELETE FROM team_project_links WHERE tp_id = $1 AND kind = $2 AND ref_id = $3', [tp, b.kind, b.refId]);
      else await query(`INSERT INTO team_project_links (tp_id, kind, ref_id, state, added_by) VALUES ($1,$2,$3,'off',$4) ON CONFLICT (tp_id, kind, ref_id) DO UPDATE SET state = 'off'`, [tp, b.kind, b.refId, req.user!.userId]);
    } else if (b.add === false) {
      await query('DELETE FROM team_project_links WHERE tp_id = $1 AND kind = $2 AND ref_id = $3', [tp, b.kind, b.refId]);
    } else if (b.add) {
      const own = (await query(`SELECT 1 FROM ${b.kind === 'connector' ? 'connectors' : 'agents'} WHERE id = $1 AND user_id = $2`, [b.refId, req.user!.userId])).rowCount;
      if (!own) throw new AppError(403, 'Alleen eigen koppelingen of agents kunnen worden toegevoegd');
      await query(`INSERT INTO team_project_links (tp_id, kind, ref_id, state, added_by) VALUES ($1,$2,$3,'on',$4) ON CONFLICT (tp_id, kind, ref_id) DO UPDATE SET state = 'on'`, [tp, b.kind, b.refId, req.user!.userId]);
    } else throw new AppError(400, 'Onbekend item');
    await notifyMembers(a.id, { action: 'project' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

teamsRouter.get('/:id/usage', async (req: Request, res: Response, next) => {
  try {
    const { a } = await needTeam(req);
    const range = z.enum(['7d', 'month', 'prev']).catch('7d').parse(req.query.range) as UsageRange;
    res.json({ range, usage: await teamUsage(a.id, range) });
  } catch (err) { next(err); }
});

// ── Conversations ──
/** Members-only message (no Claude run). */
teamsRouter.post('/conversations/:convId/messages', async (req: Request, res: Response, next) => {
  try {
    const { content } = z.object({ content: z.string().trim().min(1).max(20000) }).parse(req.body);
    const convId = String(req.params.convId);
    if (!isId(convId)) throw new AppError(404, 'Gesprek niet gevonden');
    const acc = await convAccess(convId, req.user!.userId);
    if (!acc?.projectId) throw new AppError(404, 'Gesprek niet gevonden');
    const proj = await projectAccess(acc.projectId, req.user!.userId);
    const me = (await query<{ n: string }>('SELECT COALESCE(name, email) AS n FROM users WHERE id = $1', [req.user!.userId])).rows[0]?.n ?? '';
    const r = await postMemberMessage({ conversationId: acc.conversationId, projectId: acc.projectId, projectName: proj!.name, userId: req.user!.userId, userName: me, content });
    res.status(201).json(r);
  } catch (err) { next(err); }
});

/** Claude mode of a chat: 'mention' (only on @Claude or "Vraag Claude") or 'always'. */
teamsRouter.put('/conversations/:convId/claude-mode', async (req: Request, res: Response, next) => {
  try {
    const { mode } = z.object({ mode: z.enum(['mention', 'always']) }).parse(req.body);
    const acc = await convAccess(String(req.params.convId), req.user!.userId);
    if (!acc?.projectId) throw new AppError(404, 'Gesprek niet gevonden');
    await query('UPDATE conversations SET claude_mode = $2 WHERE id = $1', [acc.conversationId, mode]);
    broadcastSse('conversation-update', { action: 'project', conversationId: acc.conversationId, userId: req.user!.userId });
    await notifyMembers(acc.projectId, { action: 'project' });
    res.json({ mode: await claudeModeOf(acc.conversationId) });
  } catch (err) { next(err); }
});

// move a team chat into a project (or back to the team with teamProjectId null)
teamsRouter.put('/conversations/:convId/project', async (req: Request, res: Response, next) => {
  try {
    const { teamProjectId } = z.object({ teamProjectId: z.string().uuid().nullable() }).parse(req.body);
    const acc = await convAccess(String(req.params.convId), req.user!.userId);
    if (!acc?.projectId) throw new AppError(404, 'Gesprek niet gevonden');
    if (acc.ownerId !== req.user!.userId && acc.projectOwnerId !== req.user!.userId) throw new AppError(403, 'Alleen de schrijver of de teameigenaar verplaatst dit gesprek');
    if (teamProjectId && !(await resolveTp(acc.projectId, teamProjectId, req.user!.userId)).tp) throw new AppError(404, 'Project niet gevonden');
    await query('UPDATE conversations SET team_project_id = $2 WHERE id = $1', [acc.conversationId, teamProjectId]);
    await notifyMembers(acc.projectId, { action: 'project' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});
