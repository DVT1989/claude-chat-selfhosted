// Datum: 2026-12-23 | Gemaakt door: Builder (Claude Sonnet 5.5) | In opdracht van: Sam | Eigenaar: Sam
// Grote bijlagen: upload-sessie voor de chat (/conversations/:id/uploads) en de interne routes van de bestandsdienst.
import { Router, Request, Response } from 'express';
import { mkdirSync, existsSync, statSync } from 'fs';
import { join } from 'path';
import { requireAuth, auditLog } from '../middleware/auth';
import { query } from '../db';
import { config } from '../config';
import { convAccess } from '../services/sharedProjects';
import { ensureRunUid, chownRun } from '../services/runUsers';
import { syncAttachmentSafe } from '../services/projectFiles';
import {
  CHUNK_BYTES, SMALL_LIMIT, limits, filesAvailable, signToken, verifyToken, checkFilesKey, newUploadId,
  isVideoFile, usedLargeBytes, freeDiskBytes,
} from '../services/largeFiles';
import { randomUUID } from 'crypto';

export const uploadsRouter = Router();
uploadsRouter.use(requireAuth);

/** Whether the chat may use the chunked upload (the files service answers and a key is set) + limits. */
uploadsRouter.get('/:conversationId/uploads/info', async (req: Request, res: Response) => {
  const lim = limits();
  const ok = await filesAvailable();
  let used = 0;
  try { used = await usedLargeBytes(req.user!.userId); } catch { /* geen quotum-info */ }
  res.json({ available: ok, smallLimit: SMALL_LIMIT, maxBytes: lim.maxBytes, quotaBytes: lim.quotaBytes, usedBytes: used, retentionDays: lim.retentionDays, chunkSize: CHUNK_BYTES });
});

/** Start (or resume, the client keeps the id) an upload session: a signed token for the files service. */
uploadsRouter.post('/:conversationId/uploads', async (req: Request, res: Response) => {
  try {
    const userId = req.user!.userId;
    const { conversationId } = req.params as Record<string, string>;
    const { fileName, mimeType, size } = req.body as { fileName?: string; mimeType?: string; size?: number };
    const bytes = Number(size);
    if (!fileName || !Number.isFinite(bytes) || bytes <= 0) return res.status(400).json({ error: 'fileName and size required' });
    if (!(await convAccess(conversationId, userId))) return res.status(404).json({ error: 'Conversation not found' });
    if (!(await filesAvailable())) return res.status(503).json({ error: 'files_unavailable' });
    const lim = limits();
    if (lim.maxBytes && bytes > lim.maxBytes) return res.status(413).json({ error: 'file_too_large', maxBytes: lim.maxBytes });
    if (lim.quotaBytes && bytes > SMALL_LIMIT) {
      const used = await usedLargeBytes(userId);
      if (used + bytes > lim.quotaBytes) return res.status(413).json({ error: 'quota_exceeded', usedBytes: used, quotaBytes: lim.quotaBytes });
    }
    const free = freeDiskBytes();
    if (free !== null && free < bytes + 2 * 1024 ** 3) return res.status(507).json({ error: 'disk_full' });

    const uid = await ensureRunUid(userId);
    const dir = join(config.workspaceRoot, userId, 'attachments', conversationId);
    for (const d of [join(config.workspaceRoot, userId, 'attachments'), dir]) {
      if (!existsSync(d)) { mkdirSync(d, { recursive: true, mode: 0o2770 }); try { chownRun(d); } catch { /* eigenaar */ } }
    }
    const uuid = randomUUID();
    const safe = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
    const id = newUploadId();
    const mime = (mimeType || 'application/octet-stream').slice(0, 100);
    const token = signToken({ id, u: userId, c: conversationId, n: fileName.slice(0, 255), m: mime, s: bytes, sn: `${uuid}_${safe}`, uid });
    res.json({ uploadId: id, token, chunkSize: CHUNK_BYTES, endpoint: `/files/u/${id}` });
  } catch (err) {
    console.error('[files] sessie mislukt:', err);
    res.status(500).json({ error: 'Upload session failed' });
  }
});

// ── internal routes for the files container (x-files-key) ──
export const internalFilesRouter = Router();
internalFilesRouter.use((req, res, next) => {
  if (!checkFilesKey(req.get('x-files-key'))) { res.status(403).json({ error: 'forbidden' }); return; }
  next();
});

/** The last chunk is in: register the attachment. Video is registered as 'processing' and handed back for conversion. */
internalFilesRouter.post('/register', async (req: Request, res: Response) => {
  try {
    const t = verifyToken(String(req.body?.token || ''));
    if (!t) return res.status(403).json({ error: 'bad token' });
    if (!(await convAccess(t.c, t.u))) return res.status(404).json({ error: 'Conversation not found' });
    const file = join(config.workspaceRoot, t.u, 'attachments', t.c, t.sn);
    if (!existsSync(file) || statSync(file).size !== t.s) return res.status(409).json({ error: 'size mismatch' });
    const dup = await query('SELECT id FROM conversation_attachments WHERE conversation_id = $1 AND stored_name = $2', [t.c, t.sn]);
    const video = isVideoFile(t.n, t.m);
    let row;
    if (dup.rows.length) row = (await query('SELECT id, conversation_id, original_name, mime_type, size_bytes, status, created_at FROM conversation_attachments WHERE id = $1', [dup.rows[0].id])).rows[0];
    else row = (await query(
      `INSERT INTO conversation_attachments (conversation_id, user_id, original_name, stored_name, mime_type, size_bytes, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, conversation_id, original_name, mime_type, size_bytes, status, created_at`,
      [t.c, t.u, t.n, t.sn, t.m, t.s, video ? 'processing' : 'ready'])).rows[0];
    row.size_bytes = Number(row.size_bytes);
    if (!video && t.s <= 100 * 1048576) syncAttachmentSafe(String(row.id));
    await auditLog(t.u, 'files.upload', 'attachment', String(row.id), '', { bytes: t.s, video });
    res.json({ ...row, process: video && row.status === 'processing' });
  } catch (err) {
    console.error('[files] register mislukt:', err);
    res.status(500).json({ error: 'register failed' });
  }
});

/** Conversion done (or failed): store the final file name, poster, frames and metadata. */
internalFilesRouter.post('/processed', async (req: Request, res: Response) => {
  try {
    const b = req.body as Record<string, unknown>;
    const id = String(b.attachmentId || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'bad id' });
    if (b.status === 'failed') {
      await query(`UPDATE conversation_attachments SET status = 'failed', process_error = $2 WHERE id = $1`, [id, String(b.error || '').slice(0, 300)]);
      return res.json({ ok: true });
    }
    const safe = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(v) ? v : null);
    const storedName = safe(b.storedName);
    if (!storedName) return res.status(400).json({ error: 'bad storedName' });
    const num = (v: unknown) => (Number.isFinite(Number(v)) && v !== null && v !== undefined ? Number(v) : null);
    await query(
      `UPDATE conversation_attachments SET status = 'ready', stored_name = $2, mime_type = COALESCE($3, mime_type), size_bytes = COALESCE($4, size_bytes),
         duration_s = $5, width = $6, height = $7, poster_name = $8, frames_dir = $9, frame_count = COALESCE($10, 0), process_error = NULL
       WHERE id = $1`,
      [id, storedName, typeof b.mime === 'string' ? b.mime.slice(0, 100) : null, num(b.sizeBytes), num(b.durationS), num(b.width), num(b.height), safe(b.posterName), safe(b.framesDir), num(b.frameCount)]);
    const u = await query<{ user_id: string }>('SELECT user_id FROM conversation_attachments WHERE id = $1', [id]);
    if (u.rows[0]) await auditLog(u.rows[0].user_id, 'files.processed', 'attachment', id, '', { action: b.action ?? null });
    res.json({ ok: true });
  } catch (err) {
    console.error('[files] processed mislukt:', err);
    res.status(500).json({ error: 'processed failed' });
  }
});

/** After a restart of the files container: what still has to be converted. */
internalFilesRouter.get('/pending', async (_req: Request, res: Response) => {
  const r = await query<{ id: string; user_id: string; conversation_id: string; stored_name: string; mime_type: string }>(
    `SELECT id, user_id, conversation_id, stored_name, mime_type FROM conversation_attachments WHERE status = 'processing' ORDER BY created_at LIMIT 50`);
  const items = [];
  for (const a of r.rows) {
    let uid = 0; try { uid = await ensureRunUid(a.user_id); } catch { /* admin of onbekend */ }
    items.push({ attachmentId: a.id, dir: join(config.workspaceRoot, a.user_id, 'attachments', a.conversation_id), storedName: a.stored_name, uid, mime: a.mime_type });
  }
  res.json({ items });
});
