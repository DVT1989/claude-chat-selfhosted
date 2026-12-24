import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { z } from 'zod';
import { query } from '../db';
import { requireAuth } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { projectAccess } from '../services/sharedProjects';
import { teamRole, canManage } from '../services/teams';
import { resolveTp } from '../services/sharedProjects';
import {
  getTeamM365, startTeamLogin, teamLoginStatus, unlinkTeamM365, listSites, listDrives, listChildren, searchItems, itemMeta, itemTrail,
  downloadItem, downloadLink, streamItem, uploadItem, okId, GraphError, getStartFolder, fileScope,
} from '../services/teamFiles';
import { getTakeover, publicState, startTakeover, setPaused, takeBack, gate, teamFilesForToken, isActive } from '../services/teamTakeover';
import { signTeamWopi, OFFICE_EXT, VIEW_ONLY_EXT } from './wopi';

const isId = (s: string) => /^[0-9a-f-]{36}$/i.test(s);
const MAX_BYTES = 30 * 1024 * 1024; // chat tools (Claude reads the file) and uploads
const MAX_OPEN = 50 * 1024 * 1024; // Office viewer; larger files get a download button
const CHANGED = 'Het bestand is tussendoor gewijzigd (door iemand anders of in een andere sessie). Er is niets overschreven: lees het bestand opnieuw (item geeft de nieuwste eTag en modified), verwerk je wijziging daarin en probeer het opnieuw.';

/** Graph errors become clear app errors (a 5xx from Microsoft is not our 500). */
function wrap<T>(p: Promise<T>): Promise<T> {
  return p.catch((e) => {
    if (e instanceof GraphError) throw new AppError(e.status === 404 ? 404 : e.status === 403 ? 403 : e.status === 429 ? 429 : e.status === 412 ? 409 : 502, e.status === 412 ? CHANGED : e.message);
    throw e;
  });
}
function ids(q: Record<string, unknown>, needItem = true) {
  const driveId = String(q.driveId ?? ''); const itemId = q.itemId ? String(q.itemId) : null;
  if (!okId(driveId) || (itemId !== null && !okId(itemId)) || (needItem && !itemId)) throw new AppError(400, 'Ongeldig bestand of map');
  return { driveId, itemId };
}

// ── members: browse (cookie) ──
export const teamFilesRouter = Router();
teamFilesRouter.use(requireAuth);

async function need(req: Request, manage = false, linked = true) {
  const id = String(req.params.id);
  if (!isId(id) || !(await projectAccess(id, req.user!.userId))) throw new AppError(404, 'Team niet gevonden');
  const role = (await teamRole(id, req.user!.userId))!;
  if (manage && !canManage(role)) throw new AppError(403, 'Alleen de eigenaar of een beheerder mag dit');
  if (linked && !(await getTeamM365(id))) throw new AppError(409, 'Dit team heeft nog geen Microsoft 365-koppeling');
  return { id, role };
}
const h = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

teamFilesRouter.get('/:id/files/status', h(async (req, res) => {
  const { id, role } = await need(req, false, false);
  const link = await getTeamM365(id);
  const login = teamLoginStatus(id) ?? null;
  const startFolder = await getStartFolder(id);
  const t = getTakeover(id);
  res.json({
    linked: !!link, tenantName: link?.tenantName ?? null, account: link?.account ?? null, write: link?.write ?? false, linkedBy: link?.linkedBy ?? null, linkedAt: link?.linkedAt ?? null,
    canManage: canManage(role), login: login ? { status: login.status, userCode: login.login.userCode, verificationUri: login.login.verificationUri, expiresAt: login.login.expiresAt, message: login.message ?? null } : null,
    startFolder, takeover: t && isActive(t) ? publicState(t) : null,
  });
}));

teamFilesRouter.post('/:id/files/login', h(async (req, res) => {
  const { id } = await need(req, true, false);
  const login = await startTeamLogin(id, req.user!.userId).catch((e) => { throw new AppError(502, (e as Error).message); });
  res.json(login);
}));

teamFilesRouter.delete('/:id/files/link', h(async (req, res) => {
  const { id } = await need(req, true, false);
  if (isActive(getTakeover(id))) throw new AppError(409, 'Claude bedient de Bestanden nog: neem eerst het scherm terug');
  await unlinkTeamM365(id);
  res.json({ ok: true });
}));

teamFilesRouter.get('/:id/files/sites', h(async (req, res) => { const { id } = await need(req); res.json({ sites: await wrap(listSites(id, String(req.query.q ?? ''))) }); }));
teamFilesRouter.get('/:id/files/drives', h(async (req, res) => {
  const { id } = await need(req); const siteId = String(req.query.siteId ?? '');
  if (!okId(siteId) && !/^[A-Za-z0-9.,\-_]+$/.test(siteId)) throw new AppError(400, 'Ongeldige site');
  res.json({ drives: await wrap(listDrives(id, siteId)) });
}));
teamFilesRouter.get('/:id/files/children', h(async (req, res) => {
  const { id } = await need(req); const { driveId, itemId } = ids(req.query, false);
  res.json({ items: await wrap(listChildren(id, driveId, itemId)) });
}));
teamFilesRouter.get('/:id/files/search', h(async (req, res) => {
  const { id } = await need(req); const { driveId, itemId } = ids(req.query, false);
  const q = String(req.query.q ?? '').trim(); if (q.length < 2) throw new AppError(400, 'Typ minstens 2 tekens');
  res.json({ items: await wrap(searchItems(id, driveId, itemId, q)) });
}));
teamFilesRouter.get('/:id/files/item', h(async (req, res) => {
  const { id } = await need(req); const { driveId, itemId } = ids(req.query);
  res.json({ item: await wrap(itemMeta(id, driveId, itemId!)), trail: await wrap(itemTrail(id, driveId, itemId!)) });
}));
// location of a library or folder (itemId empty = library root): breadcrumb with the SharePoint site, for opening the team folder
teamFilesRouter.get('/:id/files/where', h(async (req, res) => {
  const { id } = await need(req); const { driveId, itemId } = ids(req.query, false);
  res.json({ trail: await wrap(itemTrail(id, driveId, itemId, true)) });
}));
teamFilesRouter.get('/:id/files/download', h(async (req, res) => {
  const { id } = await need(req); const { driveId, itemId } = ids(req.query);
  const meta = await wrap(itemMeta(id, driveId, itemId!));
  if (meta.folder) throw new AppError(400, 'Een map kan niet worden gedownload');
  res.setHeader('Cache-Control', 'no-store');
  // no size limit: the browser fetches straight from Microsoft's short-lived URL, nothing passes through or stays on this server
  const link = await wrap(downloadLink(id, driveId, itemId!));
  // ?check=1: only the outcome (errors as status + message), so the browser can show a failure before it starts the real download
  if (req.query.check) { res.json({ ok: true }); return; }
  if (link) { res.redirect(302, link); return; }
  const r = await wrap(streamItem(id, driveId, itemId!));
  res.setHeader('Content-Type', meta.mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`);
  const len = r.headers.get('content-length'); if (len) res.setHeader('Content-Length', len);
  await pipeline(Readable.fromWeb(r.body as never), res);
}));
teamFilesRouter.post('/:id/files/wopi', h(async (req, res) => {
  const { id } = await need(req); const { driveId, itemId } = ids(req.body ?? {});
  const meta = await wrap(itemMeta(id, driveId, itemId!));
  const ext = (meta.name.split('.').pop() ?? '').toLowerCase();
  if (!meta.folder && meta.size > MAX_OPEN) throw new AppError(413, 'Bestand is te groot om te openen; download het');
  if (meta.folder || !OFFICE_EXT.has(ext)) throw new AppError(400, 'Dit bestandstype kan niet in Collabora worden geopend');
  // pdf: view only
  const mode = (req.body ?? {}).mode === 'edit' && !VIEW_ONLY_EXT.has(ext) ? 'edit' : 'view';
  res.json({ ...signTeamWopi(req.user!.userId, id, driveId, itemId!, mode), name: meta.name });
}));

// team start folder (every team chat starts here; not a boundary) and the subfolder of a project: a simple link to one folder
const folderSchema = z.object({ driveId: z.string().max(300), itemId: z.string().max(300).nullable(), name: z.string().min(1).max(200), siteName: z.string().max(200).optional() });
teamFilesRouter.put('/:id/files/root', h(async (req, res) => {
  const { id } = await need(req, true);
  const b = folderSchema.parse(req.body);
  if (!okId(b.driveId) || (b.itemId !== null && !okId(b.itemId))) throw new AppError(400, 'Ongeldige map');
  await query("UPDATE projects SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{startFolder}', $2::jsonb) WHERE id = $1", [id, JSON.stringify(b)]);
  res.json({ ok: true });
}));
teamFilesRouter.delete('/:id/files/root', h(async (req, res) => {
  const { id } = await need(req, true, false);
  await query("UPDATE projects SET settings = settings - 'startFolder' WHERE id = $1", [id]);
  res.json({ ok: true });
}));
// the project's own 365 subfolder: must not belong to another project; may be cleared again (the folder itself stays in Microsoft 365)
teamFilesRouter.put('/:id/projects/:tp/folder', h(async (req, res) => {
  const { id } = await need(req, true);
  const t = await resolveTp(id, req.params.tp, req.user!.userId);
  if (!t.tp) throw new AppError(404, 'Project niet gevonden');
  const b = folderSchema.parse(req.body);
  if (!okId(b.driveId) || !b.itemId || !okId(b.itemId)) throw new AppError(400, 'Ongeldige map');
  const m = await wrap(itemMeta(id, b.driveId, b.itemId));
  if (!m.folder) throw new AppError(400, 'Kies een map');
  const sc = await fileScope(id, null);
  if (!sc.allowPath(b.driveId, m.path)) throw new AppError(400, 'De projectmap mag niet bij een ander project horen');
  await query('UPDATE team_projects SET folder = $2::jsonb WHERE id = $1', [t.tp, JSON.stringify(b)]);
  res.json({ ok: true });
}));
teamFilesRouter.delete('/:id/projects/:tp/folder', h(async (req, res) => {
  const { id } = await need(req, true, false);
  const t = await resolveTp(id, req.params.tp, req.user!.userId);
  if (!t.tp) throw new AppError(404, 'Project niet gevonden');
  await query('UPDATE team_projects SET folder = NULL WHERE id = $1', [t.tp]);
  res.json({ ok: true });
}));

// takeover
teamFilesRouter.post('/:id/files/takeover', h(async (req, res) => {
  const { id } = await need(req);
  const b = z.object({ task: z.string().trim().min(3).max(500), mode: z.enum(['operate', 'watch']), teamProjectId: z.string().optional(), where: z.string().max(300).optional() }).parse(req.body);
  if (b.teamProjectId && !(await resolveTp(id, b.teamProjectId, req.user!.userId)).tp) throw new AppError(404, 'Project niet gevonden');
  const u = (await query<{ name: string | null; email: string; role: string; language: string | null }>('SELECT name, email, role, language FROM users WHERE id = $1', [req.user!.userId])).rows[0];
  try {
    const t = await startTakeover({ projectId: id, userId: req.user!.userId, userName: u.name || u.email, role: u.role, language: u.language ?? 'nl', task: b.task, mode: b.mode, teamProjectId: b.teamProjectId, where: b.where });
    res.json(publicState(t));
  } catch (e) { const s = (e as { status?: number }).status; if (s) throw new AppError(s, (e as Error).message); throw e; }
}));
const tk = (fn: (id: string, uid: string) => Promise<unknown>) => h(async (req, res) => {
  const { id } = await need(req, false, false);
  try { const t = await fn(id, req.user!.userId); res.json(t && typeof t === 'object' ? publicState(t as never) : {}); }
  catch (e) { const s = (e as { status?: number }).status; if (s) throw new AppError(s, (e as Error).message); throw e; }
});
teamFilesRouter.post('/:id/files/takeover/pause', tk((id, uid) => setPaused(id, uid, true)));
teamFilesRouter.post('/:id/files/takeover/resume', tk((id, uid) => setPaused(id, uid, false)));
teamFilesRouter.post('/:id/files/takeover/back', tk((id, uid) => takeBack(id, uid)));

// ── Claude: loopback + per-run token (x-teamfiles-token) ──
export const teamFilesClaudeRouter = Router();
const claude = Router();
claude.use(express.raw({ type: () => true, limit: MAX_BYTES }));
type Who = { userId: string; projectId: string; convId: string };
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const who = await teamFilesForToken(String(req.headers['x-teamfiles-token'] ?? ''));
    if (!who) throw new AppError(401, 'Token ongeldig of verlopen');
    if (!(await teamRole(who.projectId, who.userId))) throw new AppError(404, 'Team niet gevonden');
    if (!(await getTeamM365(who.projectId))) throw new AppError(409, 'Dit team heeft geen Microsoft 365-koppeling meer');
    (req as Request & { who?: Who }).who = who;
    next();
  } catch (err) { next(err); }
});
const step = (req: Request) => String(req.headers['x-step'] ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
async function guard(req: Request, s: { kind: 'sites' | 'drives' | 'list' | 'search' | 'read' | 'edit' | 'open'; label: string; driveId?: string; itemId?: string | null; name?: string }, write = false) {
  const who = (req as Request & { who: Who }).who;
  try { await gate(who.convId, { ...s, label: step(req) || s.label }, write); }
  catch (e) { const st = (e as { status?: number }).status; throw st ? new AppError(st, (e as Error).message) : e; }
  return who;
}
const ch = (fn: (req: Request, res: Response) => Promise<void>) => h(fn);

claude.get('/whoami', ch(async (req, res) => {
  const who = (req as Request & { who: Who }).who;
  const link = (await getTeamM365(who.projectId))!;
  const t = getTakeover(who.projectId);
  const root = await getStartFolder(who.projectId);
  res.json({ tenant: link.tenantName, write: link.write && !(t && isActive(t) && t.mode === 'watch' && t.convId === who.convId), startFolder: root, hint: root ? 'startFolder is alleen de startmap van dit team; hogerop en ernaast zijn alle bestanden van het gekoppelde account zichtbaar, behalve de mappen van andere projecten.' : undefined });
}));
/** Scope of this chat: team chat = team folder minus project folders; project chat = minus the other projects. */
async function scopeOf(w: Who) {
  const tp = (await query<{ t: string | null }>('SELECT team_project_id AS t FROM conversations WHERE id = $1', [w.convId])).rows[0]?.t ?? null;
  return fileScope(w.projectId, tp);
}
claude.get('/sites', ch(async (req, res) => { const w = await guard(req, { kind: 'sites', label: 'Zoekt SharePoint-sites' }); res.json({ sites: await wrap(listSites(w.projectId, String(req.query.q ?? ''))) }); }));
claude.get('/drives', ch(async (req, res) => {
  const w = await guard(req, { kind: 'drives', label: 'Opent de bibliotheken van een site' });
  const siteId = String(req.query.siteId ?? ''); if (!/^[A-Za-z0-9.,\-_]+$/.test(siteId)) throw new AppError(400, 'Ongeldige site');
  res.json({ drives: await wrap(listDrives(w.projectId, siteId)) });
}));
claude.get('/children', ch(async (req, res) => {
  const q0 = ids(req.query, false);
  const w = await guard(req, { kind: 'list', label: 'Opent een map', driveId: q0.driveId, itemId: q0.itemId });
  const sc = await scopeOf(w); const { driveId, itemId } = sc.start(q0.driveId, q0.itemId);
  res.json({ items: await wrap(listChildren(w.projectId, driveId, itemId).then((l) => sc.filterChildren(driveId, itemId, l))) });
}));
claude.get('/search', ch(async (req, res) => {
  const q0 = ids(req.query, false);
  const q = String(req.query.q ?? '').trim(); if (q.length < 2) throw new AppError(400, 'Zoekterm te kort');
  const w = await guard(req, { kind: 'search', label: `Zoekt "${q.slice(0, 40)}"`, driveId: q0.driveId, itemId: q0.itemId });
  const sc = await scopeOf(w); const { driveId, itemId } = sc.start(q0.driveId, q0.itemId);
  if (itemId) await wrap(sc.checkItem(driveId, itemId));
  res.json({ items: await wrap(searchItems(w.projectId, driveId, itemId, q, sc.keepSearch(driveId))) });
}));
claude.get('/item', ch(async (req, res) => {
  const { driveId, itemId } = ids(req.query);
  const w = await guard(req, { kind: 'open', label: 'Bekijkt een bestand', driveId, itemId });
  await wrap((await scopeOf(w)).checkItem(driveId, itemId!));
  res.json({ item: await wrap(itemMeta(w.projectId, driveId, itemId!)) });
}));
claude.get('/content', ch(async (req, res) => {
  const { driveId, itemId } = ids(req.query);
  const w = await guard(req, { kind: 'read', label: 'Leest een bestand', driveId, itemId });
  await wrap((await scopeOf(w)).checkItem(driveId, itemId!));
  const meta = await wrap(itemMeta(w.projectId, driveId, itemId!));
  if (meta.folder) throw new AppError(400, 'Dit is een map: gebruik /children');
  if (meta.size > MAX_BYTES) throw new AppError(413, 'Bestand te groot (max 30 MB)');
  const r = await wrap(downloadItem(w.projectId, driveId, itemId!));
  if (r.status >= 400) throw new AppError(502, 'Downloaden mislukt');
  res.setHeader('Content-Type', meta.mime || 'application/octet-stream');
  res.setHeader('X-File-Name', encodeURIComponent(meta.name));
  res.send(r.body);
}));
claude.put('/content', ch(async (req, res) => {
  const { driveId, itemId } = ids(req.query);
  const w = await guard(req, { kind: 'edit', label: 'Past een bestand aan', driveId, itemId }, true);
  await wrap((await scopeOf(w)).checkItem(driveId, itemId!));
  const link = (await getTeamM365(w.projectId))!;
  if (!link.write) throw new AppError(403, 'Deze koppeling is alleen-lezen');
  const body = req.body as Buffer;
  if (!Buffer.isBuffer(body) || !body.length) throw new AppError(400, 'Lege inhoud: stuur het bestand als body (--data-binary)');
  const meta = await wrap(itemMeta(w.projectId, driveId, itemId!));
  if (meta.folder) throw new AppError(400, 'Dit is een map');
  // optional conflict check: eTag (query eTag or header If-Match, goes to Graph as If-Match) and/or lastModified (the "modified" of item)
  const eTag = String(req.query.eTag ?? req.headers['if-match'] ?? '').trim();
  const lastMod = String(req.query.lastModified ?? '').trim();
  if (lastMod) {
    const a = new Date(lastMod).getTime();
    if (Number.isNaN(a)) throw new AppError(400, 'lastModified is geen geldige datum');
    if (!meta.modified || Math.abs(a - new Date(meta.modified).getTime()) > 1000) throw new AppError(409, CHANGED);
  }
  // with only lastModified: pin the write to the eTag we just saw, so a change between the check and the upload is caught too
  const match = eTag || (lastMod ? meta.eTag ?? '' : '');
  res.json({ item: await wrap(uploadItem(w.projectId, driveId, itemId!, body, match || undefined)) });
}));
/** Live card: the item stays in SharePoint/OneDrive; the chat card opens it in Collabora through the same Graph-WOPI path as the Bestanden tab. */
claude.post('/share', ch(async (req, res) => {
  const body = (req.body && !Buffer.isBuffer(req.body) ? req.body : {}) as Record<string, unknown>;
  const q = Object.keys(body).length ? body : req.query;
  const { driveId, itemId } = ids(q);
  const w = await guard(req, { kind: 'open', label: 'Zet een bestand als live kaart in het gesprek', driveId, itemId });
  await wrap((await scopeOf(w)).checkItem(driveId, itemId!));
  const meta = await wrap(itemMeta(w.projectId, driveId, itemId!));
  if (meta.folder) throw new AppError(400, 'Dit is een map: kies een bestand');
  const name = meta.name.replace(/[\[\]\r\n]/g, ' ').slice(0, 150);
  const url = `/api/teams/${w.projectId}/files/download?driveId=${encodeURIComponent(driveId)}&itemId=${encodeURIComponent(itemId!)}`;
  res.json({ url, name, modified: meta.modified, markdown: `[${name}](${url})`, hint: 'Zet de markdown-regel letterlijk in je antwoord: de gebruiker krijgt een live kaart met Bekijken en Bewerken op het echte bestand.' });
}));
claude.use((_req, _res, next) => next(new AppError(404, 'Gebruik /teamfiles/claude/(whoami|sites|drives|children|search|item|content|share)')));
teamFilesClaudeRouter.use('/claude', claude);
