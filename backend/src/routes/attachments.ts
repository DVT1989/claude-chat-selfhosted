import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { query } from '../db';
import { mkdirSync, writeFileSync, unlinkSync, existsSync, readFileSync, createReadStream, statSync, rmSync } from 'fs';
import { join } from 'path';
import { getUserWorkspace } from '../services/claudeCode';
import { randomUUID } from 'crypto';

import { convAccess } from '../services/sharedProjects';
import { syncAttachmentSafe } from '../services/projectFiles';
const router = Router();
router.use(requireAuth);

router.post('/:conversationId/attachments', async (req: Request, res: Response) => {
  try {
    const userId = req.user!.userId;
    const { conversationId } = req.params as Record<string, string>;
    const { fileName, mimeType, data } = req.body as { fileName: string; mimeType: string; data: string };

    if (!fileName || !mimeType || !data) {
      return res.status(400).json({ error: 'fileName, mimeType, data required' });
    }

    const conv = { rows: (await convAccess(conversationId, userId)) ? [1] : [] };
    if (conv.rows.length === 0) return res.status(404).json({ error: 'Conversation not found' });

    const buffer = Buffer.from(data, 'base64');
    if (buffer.length > 20 * 1024 * 1024) {
      return res.status(400).json({ error: 'File too large (max 20MB)' });
    }

    const uuid = randomUUID();
    const safeFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
    const storedName = `${uuid}_${safeFileName}`;

    const workspace = getUserWorkspace(userId);
    const attachDir = join(workspace, 'attachments', conversationId);
    mkdirSync(attachDir, { recursive: true });
    writeFileSync(join(attachDir, storedName), buffer);

    const result = await query(
      `INSERT INTO conversation_attachments (conversation_id, user_id, original_name, stored_name, mime_type, size_bytes)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, conversation_id, original_name, mime_type, size_bytes, created_at`,
      [conversationId, userId, fileName, storedName, mimeType, buffer.length]
    );

    syncAttachmentSafe(String(result.rows[0].id));
    res.json(result.rows[0]);
  } catch (err) {
    console.error('[attachments] upload error:', err);
    res.status(500).json({ error: 'Upload failed' });
  }
});

router.get('/:conversationId/attachments', async (req: Request, res: Response) => {
  try {
    const userId = req.user!.userId;
    const { conversationId } = req.params as Record<string, string>;

    const result = await query(
      `SELECT id, conversation_id, original_name, mime_type, size_bytes::float8 AS size_bytes, status, duration_s, width, height, (poster_name IS NOT NULL) AS has_poster, created_at
       FROM conversation_attachments
       WHERE conversation_id = $1 AND user_id = $2 AND sent_at IS NULL
       ORDER BY created_at ASC`,
      [conversationId, userId]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to list attachments' });
  }
});

/** All images of this conversation (sent ones, newest first) for the image panel strip. */
router.get('/:conversationId/images', async (req: Request, res: Response) => {
  try {
    const userId = req.user!.userId;
    const { conversationId } = req.params as Record<string, string>;
    const result = await query(
      `SELECT id, original_name, created_at
       FROM conversation_attachments
       WHERE conversation_id = $1 AND user_id = $2 AND sent_at IS NOT NULL AND lower(mime_type) LIKE 'image/%'
       ORDER BY created_at DESC, id DESC
       LIMIT 500`,
      [conversationId, userId]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to list images' });
  }
});

router.delete('/:conversationId/attachments/:attachmentId', async (req: Request, res: Response) => {
  try {
    const userId = req.user!.userId;
    const { conversationId, attachmentId } = req.params as Record<string, string>;

    const result = await query(
      `DELETE FROM conversation_attachments
       WHERE id = $1 AND conversation_id = $2 AND user_id = $3
       RETURNING stored_name, poster_name, frames_dir`,
      [attachmentId, conversationId, userId]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Not found' });

    const workspace = getUserWorkspace(userId);
    const filePath = join(workspace, 'attachments', conversationId, result.rows[0].stored_name as string);
    try { if (existsSync(filePath)) unlinkSync(filePath); } catch { /* ignore */ }
    const dir = join(workspace, 'attachments', conversationId);
    const pn = result.rows[0].poster_name as string | null, fd = result.rows[0].frames_dir as string | null;
    try { if (pn && existsSync(join(dir, pn))) unlinkSync(join(dir, pn)); } catch { /* ignore */ }
    try { if (fd) rmSync(join(dir, fd), { recursive: true, force: true }); } catch { /* ignore */ }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Delete failed' });
  }
});


router.get('/:conversationId/attachments/:attachmentId/content', async (req: Request, res: Response) => {
  try {
    const userId = req.user!.userId;
    const { conversationId, attachmentId } = req.params as Record<string, string>;
    // the file lives in the workspace of whoever made it; every member of a shared conversation/project may read it
    const result = await query<{ stored_name: string; mime_type: string; original_name: string; user_id: string; purged_at: string | null }>(
      'SELECT stored_name, mime_type, original_name, user_id, purged_at FROM conversation_attachments WHERE id = $1 AND conversation_id = $2',
      [attachmentId, conversationId]
    );
    if (!result.rows.length) { res.status(404).json({ error: 'Not found' }); return; }
    const att = result.rows[0];
    if (att.user_id !== userId && !(await convAccess(conversationId, userId))) { res.status(404).json({ error: 'Not found' }); return; }
    if (att.purged_at) { res.status(410).json({ error: 'expired' }); return; }
    const filePath = join(getUserWorkspace(att.user_id), 'attachments', conversationId, att.stored_name);
    if (!existsSync(filePath)) { res.status(404).json({ error: 'File not found' }); return; }
    if (req.query.check) { res.json({ ok: true }); return; }
    // Whitelist of safe inline MIME types — others forced as download to prevent XSS
    const SAFE_INLINE = new Set([
      'image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp',
      'image/avif', 'image/x-icon', 'image/bmp',
      'application/pdf',
      'text/plain',
      'video/mp4', 'video/webm',
    ]);
    const safeMime = SAFE_INLINE.has(att.mime_type.toLowerCase()) ? att.mime_type : 'application/octet-stream';
    res.setHeader('Content-Type', safeMime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
    res.setHeader('Cache-Control', 'private, no-cache');
    // always send the real file name, so a download is not saved as "content"; safe types stay inline
    const dispName = (att.original_name || 'bestand').replace(/[\r\n"\\]/g, '_');
    const asciiName = dispName.replace(/[^\x20-\x7e]/g, '_');
    // ?download=1 forces a real save (PWA: inline would open the file inside the app without a back button)
    const disp = !req.query.download && SAFE_INLINE.has(att.mime_type.toLowerCase()) ? 'inline' : 'attachment';
    res.setHeader('Content-Disposition', `${disp}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(dispName)}`);
    // streamed with HTTP Range (seeking in video, big files never in memory)
    const size = statSync(filePath).size;
    res.setHeader('Accept-Ranges', 'bytes');
    let start = 0, end = size - 1;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), size - 1); }
      else { start = Math.max(0, size - Number(m[2])); }
      if (start > end || start >= size) { res.status(416).setHeader('Content-Range', `bytes */${size}`); res.end(); return; }
      res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.setHeader('Content-Length', String(end - start + 1));
    if (size === 0) { res.end(); return; }
    const rs = createReadStream(filePath, { start, end });
    rs.on('error', () => { if (!res.headersSent) res.status(500); res.end(); });
    res.on('close', () => rs.destroy());
    rs.pipe(res);
  } catch (err) {
    res.status(500).json({ error: 'Failed to serve file' });
  }
});

/** Poster (first frame) of a processed video; same access rules as the content route. */
router.get('/:conversationId/attachments/:attachmentId/poster', async (req: Request, res: Response) => {
  try {
    const userId = req.user!.userId;
    const { conversationId, attachmentId } = req.params as Record<string, string>;
    const r = await query<{ poster_name: string | null; user_id: string; purged_at: string | null }>(
      'SELECT poster_name, user_id, purged_at FROM conversation_attachments WHERE id = $1 AND conversation_id = $2', [attachmentId, conversationId]);
    const a = r.rows[0];
    if (!a || !a.poster_name || a.purged_at) { res.status(404).json({ error: 'Not found' }); return; }
    if (a.user_id !== userId && !(await convAccess(conversationId, userId))) { res.status(404).json({ error: 'Not found' }); return; }
    const f = join(getUserWorkspace(a.user_id), 'attachments', conversationId, a.poster_name);
    if (!existsSync(f)) { res.status(404).json({ error: 'Not found' }); return; }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    createReadStream(f).pipe(res);
  } catch { res.status(500).json({ error: 'Failed to serve poster' }); }
});

export { router as attachmentsRouter };
