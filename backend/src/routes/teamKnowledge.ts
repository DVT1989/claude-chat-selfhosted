import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { z } from 'zod';
import { query } from '../db';
import { requireAuth } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { projectAccess, listProjectMemory, logProjectEvent, notifyMembers, resolveTp } from '../services/sharedProjects';
import { teamRole, canManage } from '../services/teams';
import { listProfiles, setProfile, PROFILE_MAX, listDocs, addDoc, deleteDoc, docOwner, MAX_DOC_BYTES } from '../services/teamKnowledge';

/**
 * Team tabs Kennis (profiles, documents; the memory items use /projects/:id/memory) and Koppelingen (connectors shared with the team).
 * Everyone in the team reads; profiles: own or manager; documents: every member adds, uploader or manager removes;
 * links: only owner and admins (link their own connectors, unlink any).
 */
export const teamKnowledgeRouter = Router();
teamKnowledgeRouter.use(requireAuth);

const isId = (s: string) => /^[0-9a-f-]{36}$/i.test(s);
const h = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };
async function need(req: Request, manage = false) {
  const id = String(req.params.id);
  if (!isId(id) || !(await projectAccess(id, req.user!.userId))) throw new AppError(404, 'Team niet gevonden');
  const role = (await teamRole(id, req.user!.userId))!;
  if (manage && !canManage(role)) throw new AppError(403, 'Alleen de eigenaar of een beheerder mag dit');
  return { id, role, uid: req.user!.userId };
}

// ── Kennis ──
teamKnowledgeRouter.get('/:id/knowledge', h(async (req, res) => {
  const { id, role, uid } = await need(req);
  const t = await resolveTp(id, req.query.tp, uid);
  if (!t.ok) throw new AppError(404, 'Project niet gevonden');
  const [memories, profiles, docs] = await Promise.all([listProjectMemory(id, String(req.query.q ?? ''), 200, t.tp), listProfiles(id), listDocs(id, t.tp)]);
  res.json({ my_role: role, memories, profiles, docs, profile_max: PROFILE_MAX });
}));

teamKnowledgeRouter.put('/:id/profiles/:userId', h(async (req, res) => {
  const { id, role, uid } = await need(req);
  const target = String(req.params.userId);
  if (target !== uid && !canManage(role)) throw new AppError(403, 'Je past alleen je eigen profiel aan');
  if (!(await listProfiles(id)).some((p) => p.user_id === target)) throw new AppError(404, 'Geen lid');
  const { profile } = z.object({ profile: z.string().max(PROFILE_MAX * 2) }).parse(req.body);
  await setProfile(id, target, uid, profile);
  await logProjectEvent(id, uid, 'profile.update', profile.trim().slice(0, 80), { userId: target });
  void notifyMembers(id, { action: 'knowledge' });
  res.json({ profiles: await listProfiles(id) });
}));

teamKnowledgeRouter.post('/:id/docs', express.raw({ type: () => true, limit: MAX_DOC_BYTES }), h(async (req, res) => {
  const { id, uid } = await need(req);
  const t = await resolveTp(id, req.query.tp, uid);
  if (!t.ok) throw new AppError(404, 'Project niet gevonden');
  const name = String(req.query.name ?? '').replace(/[\\/\u0000-\u001f]/g, '_').trim().slice(0, 200);
  const body = req.body as Buffer;
  if (!name) throw new AppError(400, 'Bestandsnaam ontbreekt');
  if (!Buffer.isBuffer(body) || !body.length) throw new AppError(400, 'Leeg bestand');
  const doc = await addDoc(id, uid, name, String(req.headers['x-file-type'] ?? ''), body, t.tp);
  await logProjectEvent(id, uid, 'doc.add', name, { status: doc.status });
  void notifyMembers(id, { action: 'knowledge' });
  res.json({ doc });
}));

teamKnowledgeRouter.delete('/:id/docs/:docId', h(async (req, res) => {
  const { id, role, uid } = await need(req);
  const docId = String(req.params.docId);
  const t = await resolveTp(id, req.query.tp, uid);
  if (!t.ok) throw new AppError(404, 'Project niet gevonden');
  const o = isId(docId) ? await docOwner(id, docId, t.tp) : null;
  if (!o) throw new AppError(404, 'Niet gevonden');
  if (o.createdBy !== uid && !canManage(role)) throw new AppError(403, 'Alleen de uploader, de eigenaar of een beheerder mag dit');
  const d = await deleteDoc(id, docId, t.tp);
  await logProjectEvent(id, uid, 'doc.delete', d?.name ?? docId, {});
  void notifyMembers(id, { action: 'knowledge' });
  res.json({ ok: true });
}));

// ── Koppelingen: connectors shared with the team (project_connectors) ──
interface LinkRow { id: string; name: string; type: string; by: string | null; mine: boolean; shared: boolean }
async function linkList(id: string, uid: string) {
  const shared = (await query<LinkRow>(
    `SELECT c.id, c.name, c.type, COALESCE(u.name, u.email) AS by, (c.user_id = $2) AS mine, true AS shared
     FROM project_connectors pc JOIN connectors c ON c.id = pc.connector_id LEFT JOIN users u ON u.id = c.user_id
     WHERE pc.project_id = $1 ORDER BY c.name`, [id, uid])).rows;
  const available = (await query<LinkRow>(
    `SELECT c.id, c.name, c.type, NULL AS by, true AS mine, false AS shared FROM connectors c
     WHERE c.user_id = $2 AND c.is_active AND NOT EXISTS (SELECT 1 FROM project_connectors pc WHERE pc.project_id = $1 AND pc.connector_id = c.id) ORDER BY c.name`, [id, uid])).rows;
  return { shared, available };
}

teamKnowledgeRouter.get('/:id/links', h(async (req, res) => {
  const { id, role, uid } = await need(req);
  const l = await linkList(id, uid);
  res.json({ can_manage: canManage(role), shared: l.shared, available: canManage(role) ? l.available : [] });
}));

teamKnowledgeRouter.put('/:id/links/:connectorId', h(async (req, res) => {
  const { id, uid } = await need(req, true);
  const cid = String(req.params.connectorId);
  const c = isId(cid) ? (await query<{ name: string }>('SELECT name FROM connectors WHERE id = $1 AND user_id = $2 AND is_active', [cid, uid])).rows[0] : undefined;
  if (!c) throw new AppError(404, 'Koppeling niet gevonden: je koppelt alleen je eigen koppelingen');
  await query('INSERT INTO project_connectors (project_id, connector_id, added_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, cid, uid]);
  await logProjectEvent(id, uid, 'connector.share', c.name, { connectorId: cid });
  void notifyMembers(id, { action: 'links' });
  res.json(await linkList(id, uid).then((l) => ({ can_manage: true, ...l })));
}));

teamKnowledgeRouter.delete('/:id/links/:connectorId', h(async (req, res) => {
  const { id, uid } = await need(req, true);
  const cid = String(req.params.connectorId);
  const c = isId(cid) ? (await query<{ name: string }>('SELECT c.name FROM project_connectors pc JOIN connectors c ON c.id = pc.connector_id WHERE pc.project_id = $1 AND pc.connector_id = $2', [id, cid])).rows[0] : undefined;
  if (!c) throw new AppError(404, 'Koppeling niet gevonden');
  await query('DELETE FROM project_connectors WHERE project_id = $1 AND connector_id = $2', [id, cid]);
  await logProjectEvent(id, uid, 'connector.unshare', c.name, { connectorId: cid });
  void notifyMembers(id, { action: 'links' });
  res.json(await linkList(id, uid).then((l) => ({ can_manage: true, ...l })));
}));
