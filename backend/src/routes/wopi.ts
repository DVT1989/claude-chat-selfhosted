import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'fs';
import { join } from 'path';
import { config } from '../config';
import { query } from '../db';
import { AppError } from '../middleware/errorHandler';
import { requireAuth } from '../middleware/auth';
import { getUserWorkspace } from '../services/claudeCode';
import { teamRole } from '../services/teams';
import { convAccess } from '../services/sharedProjects';
import { syncAttachmentSafe } from '../services/projectFiles';
import { getTeamM365, itemMeta, streamItem, uploadItem, okId, GraphError } from '../services/teamFiles';

/**
 * WOPI host for Collabora Online (CODE): view and edit Office files that are chat attachments.
 *  - POST /conversations/:cid/attachments/:aid/wopi   (cookie auth, owner only) -> short-lived access_token
 *  - GET/POST /wopi/files/:id[/contents]               (access_token, called by the collabora container)
 * The token is bound to one user and one attachment, expires after 4 hours, and 'view' tokens cannot write.
 */
export const OFFICE_EXT = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'csv', 'doc', 'xls', 'ppt', 'rtf', 'odg', 'pdf']);
/** opens in Collabora, but never editable (pdf opens in Draw: saving would not give a pdf back) */
export const VIEW_ONLY_EXT = new Set(['pdf']);
const TOKEN_TTL_S = 4 * 3600;
const MAX_PUT = 50 * 1024 * 1024;
const KEEP_VERSIONS = 5;

interface WopiClaims { u: string; a: string; m: 'view' | 'edit'; aud: 'wopi' }
interface AttRow {
  id: string; conversation_id: string; user_id: string; original_name: string; stored_name: string;
  mime_type: string; size_bytes: number; version: number; updated_at: Date; prev_stored: string[];
}

const extOf = (n: string) => (n.split('.').pop() ?? '').toLowerCase();
const attPath = (r: AttRow, stored = r.stored_name) => join(getUserWorkspace(r.user_id), 'attachments', r.conversation_id, stored);

async function mayUseAtt(att: AttRow, userId: string): Promise<boolean> {
  return att.user_id === userId || !!(await convAccess(att.conversation_id, userId));
}

async function loadAtt(id: string): Promise<AttRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const r = await query<AttRow>(
    `SELECT id, conversation_id, user_id, original_name, stored_name, mime_type, size_bytes, version, updated_at, COALESCE(prev_stored, '[]'::jsonb) AS prev_stored
       FROM conversation_attachments WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

// ── Team files (SharePoint/OneDrive through the team link): the same WOPI calls, backed by Graph ──
const gId = (p: string, d: string, i: string) => 'g.' + Buffer.from(JSON.stringify([p, d, i])).toString('base64url');
function gRef(id: string): { p: string; d: string; i: string } | null {
  if (!id.startsWith('g.')) return null;
  try {
    const [p, d, i] = JSON.parse(Buffer.from(id.slice(2), 'base64url').toString('utf8')) as string[];
    return /^[0-9a-f-]{36}$/i.test(p) && okId(d) && okId(i) ? { p, d, i } : null;
  } catch { return null; }
}
export function signTeamWopi(userId: string, projectId: string, driveId: string, itemId: string, mode: 'view' | 'edit') {
  const id = gId(projectId, driveId, itemId);
  const token = jwt.sign({ u: userId, a: id, m: mode, aud: 'wopi' } satisfies WopiClaims, config.jwtSecret, { expiresIn: TOKEN_TTL_S });
  return { action: '/browser/dist/cool.html', wopiSrc: `http://backend:4000/wopi/files/${id}`, accessToken: token, ttl: Date.now() + TOKEN_TTL_S * 1000, mode };
}

/** Router for the (cookie-authenticated) session endpoint; mounted under /conversations. */
export const wopiSessionRouter = Router();
wopiSessionRouter.use(requireAuth);
wopiSessionRouter.post('/:cid/attachments/:aid/wopi', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { cid, aid } = req.params as Record<string, string>;
    const att = await loadAtt(aid);
    // the maker, or any member of the (shared) conversation/project it belongs to
    if (!att || att.conversation_id !== cid || !(await mayUseAtt(att, userId))) throw new AppError(404, 'Bestand niet gevonden');
    if (!OFFICE_EXT.has(extOf(att.original_name))) throw new AppError(400, 'Dit bestandstype kan niet in Collabora worden geopend');
    const mode = (req.body ?? {}).mode === 'edit' && !VIEW_ONLY_EXT.has(extOf(att.original_name)) ? 'edit' : 'view';
    const claims: WopiClaims = { u: userId, a: att.id, m: mode, aud: 'wopi' };
    const token = jwt.sign(claims, config.jwtSecret, { expiresIn: TOKEN_TTL_S });
    const wopiSrc = `http://backend:4000/wopi/files/${att.id}`;
    res.json({
      // the form post in the browser goes to the same origin; nginx forwards /browser to collabora
      action: '/browser/dist/cool.html',
      wopiSrc,
      accessToken: token,
      ttl: Date.now() + TOKEN_TTL_S * 1000,
      mode,
    });
  } catch (err) { next(err); }
});

/** GET /conversations/:cid/attachments/:aid/info: size, version and whether it can open in Collabora (for the file card). */
wopiSessionRouter.get('/:cid/attachments/:aid/info', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { cid, aid } = req.params as Record<string, string>;
    const att = await loadAtt(aid);
    if (!att || att.conversation_id !== cid || !(await mayUseAtt(att, req.user!.userId))) throw new AppError(404, 'Bestand niet gevonden');
    res.json({ name: att.original_name, size: att.size_bytes, mime: att.mime_type, version: att.version, updatedAt: att.updated_at, office: OFFICE_EXT.has(extOf(att.original_name)) });
  } catch (err) { next(err); }
});

/** WOPI endpoints, called by the collabora container with ?access_token=. */
export const wopiRouter = Router();

function auth(req: Request, needWrite: boolean) {
  const t = String(req.query.access_token ?? (req.headers.authorization ?? '').replace(/^Bearer /i, ''));
  let c: WopiClaims;
  try { c = jwt.verify(t, config.jwtSecret) as WopiClaims; } catch { throw new AppError(401, 'Ongeldig of verlopen token'); }
  if (c.aud !== 'wopi' || c.a !== req.params.id) throw new AppError(401, 'Token hoort niet bij dit bestand');
  if (needWrite && c.m !== 'edit') throw new AppError(403, 'Alleen-lezen toegang');
  return c;
}
async function authedAtt(req: Request, needWrite: boolean) {
  const c = auth(req, needWrite);
  const att = await loadAtt(c.a);
  // re-check access on every call: the token alone is not enough
  if (!att || !(await mayUseAtt(att, c.u))) throw new AppError(404, 'Bestand niet gevonden');
  return { c, att };
}

async function graphAuthed(req: Request, needWrite: boolean) {
  const c = auth(req, needWrite);
  const ref = gRef(c.a);
  if (!ref) throw new AppError(404, 'Bestand niet gevonden');
  // the token alone is not enough: still a member, and the team still has its link
  if (!(await teamRole(ref.p, c.u)) || !(await getTeamM365(ref.p))) throw new AppError(404, 'Bestand niet gevonden');
  return { c, ref };
}

wopiRouter.get('/files/:id', async (req, res, next) => {
  try {
    if (gRef(req.params.id)) {
      const { c, ref } = await graphAuthed(req, false);
      const m = await itemMeta(ref.p, ref.d, ref.i);
      const u = await query<{ name: string }>('SELECT name FROM users WHERE id = $1', [c.u]);
      const canWrite = c.m === 'edit' && !VIEW_ONLY_EXT.has(extOf(m.name)) && (await getTeamM365(ref.p))?.write !== false;
      res.json({ BaseFileName: m.name, Size: m.size, OwnerId: ref.p, UserId: c.u, UserFriendlyName: u.rows[0]?.name ?? 'Gebruiker', Version: String(m.modified ?? ''),
        LastModifiedTime: m.modified ?? new Date().toISOString(), UserCanWrite: canWrite, ReadOnly: !canWrite, UserCanNotWriteRelative: true, SupportsUpdate: canWrite, SupportsLocks: false,
        PostMessageOrigin: config.appUrl, DisablePrint: false });
      return;
    }
    const { c, att } = await authedAtt(req, false);
    const u = await query<{ name: string }>('SELECT name FROM users WHERE id = $1', [c.u]);
    const canWrite = c.m === 'edit' && !VIEW_ONLY_EXT.has(extOf(att.original_name));
    res.json({
      BaseFileName: att.original_name,
      Size: att.size_bytes,
      OwnerId: att.user_id,
      UserId: c.u,
      UserFriendlyName: u.rows[0]?.name ?? 'Gebruiker',
      Version: String(att.version),
      LastModifiedTime: new Date(att.updated_at).toISOString(),
      UserCanWrite: canWrite,
      ReadOnly: !canWrite,
      UserCanNotWriteRelative: true,
      SupportsUpdate: canWrite,
      SupportsLocks: false,
      PostMessageOrigin: config.appUrl,
      DisablePrint: false,
    });
  } catch (err) { next(err); }
});

wopiRouter.get('/files/:id/contents', async (req, res, next) => {
  try {
    if (gRef(req.params.id)) {
      const { ref } = await graphAuthed(req, false);
      const r = await streamItem(ref.p, ref.d, ref.i);
      res.setHeader('Content-Type', 'application/octet-stream');
      const len = r.headers.get('content-length'); if (len) res.setHeader('Content-Length', len);
      await pipeline(Readable.fromWeb(r.body as never), res);
      return;
    }
    const { att } = await authedAtt(req, false);
    const p = attPath(att);
    if (!existsSync(p)) throw new AppError(404, 'Bestand ontbreekt');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-WOPI-ItemVersion', String(att.version));
    res.send(readFileSync(p));
  } catch (err) { next(err); }
});

wopiRouter.post('/files/:id/contents', express.raw({ type: () => true, limit: MAX_PUT }), async (req, res, next) => {
  try {
    if (gRef(req.params.id)) {
      const { ref } = await graphAuthed(req, true);
      if ((await getTeamM365(ref.p))?.write === false) throw new AppError(403, 'Alleen-lezen koppeling');
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) throw new AppError(400, 'Lege inhoud');
      const cur = await itemMeta(ref.p, ref.d, ref.i);
      const ts = req.headers['x-cool-wopi-timestamp'] ?? req.headers['x-lool-wopi-timestamp'];
      if (typeof ts === 'string' && ts && cur.modified && Math.abs(new Date(ts).getTime() - new Date(cur.modified).getTime()) > 1000) { res.status(409).json({ COOLStatusCode: 1010 }); return; }
      if (VIEW_ONLY_EXT.has(extOf(cur.name))) throw new AppError(403, 'Alleen-lezen bestandstype');
      // pin to the version Collabora loaded: a change between the check and the upload gives 412 from Graph
      const up = await uploadItem(ref.p, ref.d, ref.i, body, cur.eTag ?? undefined).catch((e) => { if (e instanceof GraphError && e.status === 412) { res.status(409).json({ COOLStatusCode: 1010 }); return null; } throw e; });
      if (!up) return;
      res.json({ LastModifiedTime: up.modified ?? new Date().toISOString() });
      return;
    }
    const { att } = await authedAtt(req, true);
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || body.length === 0) throw new AppError(400, 'Lege inhoud');
    // conflict check (Collabora sends the LastModifiedTime it loaded)
    const ts = req.headers['x-cool-wopi-timestamp'] ?? req.headers['x-lool-wopi-timestamp'];
    if (typeof ts === 'string' && ts && Math.abs(new Date(ts).getTime() - new Date(att.updated_at).getTime()) > 1000) {
      res.status(409).json({ COOLStatusCode: 1010 });
      return;
    }
    const safe = att.original_name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
    const stored = `${randomUUID()}_${safe}`;
    const dir = join(getUserWorkspace(att.user_id), 'attachments', att.conversation_id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, stored), body);
    // new version: the old file stays (last KEEP_VERSIONS), the download link always serves the newest
    const prev = [...att.prev_stored, att.stored_name];
    const drop = prev.splice(0, Math.max(0, prev.length - KEEP_VERSIONS));
    const r = await query<{ updated_at: Date }>(
      `UPDATE conversation_attachments SET stored_name = $2, size_bytes = $3, version = version + 1, updated_at = now(), prev_stored = $4::jsonb
        WHERE id = $1 RETURNING updated_at`, [att.id, stored, body.length, JSON.stringify(prev)]);
    for (const d of drop) { try { unlinkSync(attPath(att, d)); } catch { /* already gone */ } }
    syncAttachmentSafe(att.id);
    res.json({ LastModifiedTime: new Date(r.rows[0].updated_at).toISOString() });
  } catch (err) { next(err); }
});
