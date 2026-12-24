/**
 * "Naar SharePoint": send a file the chat made (conversation attachment) to a SharePoint folder with the user's own
 * Microsoft 365 connector. Browsing reuses the team-files Graph layer (services/teamFiles.ts) with a personal key.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { query } from '../db';
import { requireAuth } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { getUserWorkspace } from '../services/claudeCode';
import { convAccess } from '../services/sharedProjects';
import { listSites, listDrives, listChildren, uploadNew, userKey, okId, GraphError } from '../services/teamFiles';

export const sharepointRouter = Router();
sharepointRouter.use(requireAuth);

const isId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s);
const h = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };
const BAD_NAME = /[\\/:*?"<>|\u0000-\u001f]|^\s|[\s.]$/;

/** Graph/connector errors as clear app errors (a Microsoft 5xx is not our 500). */
async function wrap<T>(p: Promise<T>): Promise<T> {
  try { return await p; } catch (e) {
    if (e instanceof GraphError) throw new AppError(e.status === 404 ? 404 : e.status === 403 ? 403 : e.status === 429 ? 429 : 502, e.status === 403 ? 'Geen rechten op deze SharePoint-locatie (of de koppeling heeft geen schrijfrechten)' : e.message);
    if (e instanceof Error && /Microsoft 365|koppel/i.test(e.message)) throw new AppError(409, e.message);
    throw e;
  }
}
async function key(req: Request, connectorId: unknown): Promise<string> {
  if (!isId(connectorId)) throw new AppError(400, 'Ongeldige koppeling');
  const r = await query('SELECT 1 FROM connectors WHERE id = $1 AND user_id = $2 AND type = \'m365\' AND is_active', [connectorId, req.user!.userId]);
  if (!r.rows.length) throw new AppError(404, 'Microsoft 365-koppeling niet gevonden');
  return userKey(req.user!.userId, connectorId);
}
const drv = (v: unknown) => { if (!okId(v)) throw new AppError(400, 'Ongeldige bibliotheek'); return v; };
const itm = (v: unknown) => { if (v === undefined || v === '' || v === null) return null; if (!okId(v)) throw new AppError(400, 'Ongeldige map'); return v; };

sharepointRouter.get('/:cid/sites', h(async (req, res) => { const k = await key(req, req.params.cid); res.json({ sites: await wrap(listSites(k, String(req.query.q ?? ''))) }); }));
sharepointRouter.get('/:cid/drives', h(async (req, res) => {
  const k = await key(req, req.params.cid); const siteId = String(req.query.siteId ?? '');
  if (!okId(siteId) && !/^[A-Za-z0-9.,\-_]+$/.test(siteId)) throw new AppError(400, 'Ongeldige site');
  res.json({ drives: await wrap(listDrives(k, siteId)) });
}));
// folders only: a destination is always a folder
sharepointRouter.get('/:cid/folders', h(async (req, res) => {
  const k = await key(req, req.params.cid);
  const items = await wrap(listChildren(k, drv(req.query.driveId), itm(req.query.itemId)));
  res.json({ items: items.filter((x) => x.folder).map((x) => ({ id: x.id, name: x.name, childCount: x.childCount })) });
}));

// ── upload jobs (in memory; progress is polled) ──
type Job = { userId: string; status: 'running' | 'done' | 'conflict' | 'error'; sent: number; total: number; item?: { name: string; webUrl: string | null }; error?: string; at: number };
const jobs = new Map<string, Job>();
setInterval(() => { for (const [id, j] of jobs) if (Date.now() - j.at > 15 * 60_000) jobs.delete(id); }, 60_000).unref();

sharepointRouter.post('/upload', h(async (req, res) => {
  const userId = req.user!.userId;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const k = await key(req, b.connectorId);
  const driveId = drv(b.driveId); const parentId = itm(b.itemId);
  if (!isId(b.conversationId) || !isId(b.attachmentId)) throw new AppError(400, 'Ongeldig bestand');
  const conversationId = b.conversationId; const attachmentId = b.attachmentId;
  if (!(await convAccess(conversationId, userId))) throw new AppError(404, 'Gesprek niet gevonden');
  // only the user's own file from this conversation
  const a = await query<{ stored_name: string; original_name: string }>(
    'SELECT stored_name, original_name FROM conversation_attachments WHERE id = $1 AND conversation_id = $2 AND user_id = $3', [attachmentId, conversationId, userId]);
  if (!a.rows.length) throw new AppError(404, 'Bestand niet gevonden');
  const file = join(getUserWorkspace(userId), 'attachments', conversationId, a.rows[0].stored_name);
  if (!existsSync(file)) throw new AppError(404, 'Bestand niet gevonden');
  const name = String(b.name ?? a.rows[0].original_name).trim();
  if (!name || name.length > 255 || BAD_NAME.test(name)) throw new AppError(400, 'Ongeldige bestandsnaam (niet toegestaan: \\ / : * ? " < > |, of beginnen met een spatie of eindigen op een punt)');
  const conflict = b.conflict === 'replace' ? 'replace' : 'fail';
  const data = readFileSync(file);
  const id = randomUUID();
  const job: Job = { userId, status: 'running', sent: 0, total: data.length, at: Date.now() };
  jobs.set(id, job);
  uploadNew(k, driveId, parentId, name, data, conflict, (n) => { job.sent = n; })
    .then((it) => { job.status = 'done'; job.sent = job.total; job.item = { name: it.name, webUrl: it.webUrl }; })
    .catch((e) => {
      if (e instanceof GraphError && e.status === 409 && e.message === 'EXISTS') job.status = 'conflict';
      else { job.status = 'error'; job.error = e instanceof GraphError ? (e.status === 403 ? 'Geen schrijfrechten op deze map. Controleer je rechten in SharePoint of koppel Microsoft 365 opnieuw.' : e.message) : e instanceof Error && /Microsoft 365|koppel/i.test(e.message) ? e.message : 'Uploaden naar SharePoint mislukt'; }
    })
    .finally(() => { job.at = Date.now(); });
  res.json({ jobId: id, total: data.length });
}));
sharepointRouter.get('/jobs/:id', h(async (req, res) => {
  const j = jobs.get(String(req.params.id));
  if (!j || j.userId !== req.user!.userId) throw new AppError(404, 'Upload niet gevonden');
  res.json({ status: j.status, sent: j.sent, total: j.total, item: j.item ?? null, error: j.error ?? null });
}));
