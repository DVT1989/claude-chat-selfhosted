/**
 * Telegram images (photo or image document) as conversation attachments.
 * Datum: 2026-12-22. Gemaakt door: Builder (Claude Sonnet 5.5). In opdracht van: Wouter. Eigenaar: Example B.V.
 */
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { query } from '../../db';
import { getUserWorkspace } from '../claudeCode';
import { syncAttachmentSafe } from '../projectFiles';
import * as tg from './api';

export interface TgImageRef { fileId: string; name: string; mime: string }

interface MediaMsg {
  photo?: Array<{ file_id: string; width?: number; height?: number; file_size?: number }>;
  document?: { file_id: string; file_name?: string; mime_type?: string };
  message_id?: number;
}

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic' };

/** Images in one message: the largest photo size, or a document with an image mime type. */
export function imagesOf(msg: MediaMsg | undefined): TgImageRef[] {
  if (!msg) return [];
  if (msg.photo?.length) {
    const best = msg.photo.reduce((a, b) => ((b.file_size ?? b.width ?? 0) >= (a.file_size ?? a.width ?? 0) ? b : a));
    return [{ fileId: best.file_id, name: `telegram-${msg.message_id ?? Date.now()}.jpg`, mime: 'image/jpeg' }];
  }
  const d = msg.document;
  if (d?.mime_type?.startsWith('image/')) {
    return [{ fileId: d.file_id, name: d.file_name || `telegram-${msg.message_id ?? Date.now()}.${EXT[d.mime_type] ?? 'jpg'}`, mime: d.mime_type }];
  }
  return [];
}

/** Downloads the images and stores them as attachments of the conversation; returns the attachment ids. */
export async function saveImages(token: string, userId: string, convId: string, refs: TgImageRef[]): Promise<string[]> {
  const ids: string[] = [];
  let lastErr = '';
  for (const ref of refs) {
    try {
      const buf = await tg.downloadFile(token, ref.fileId);
      const safe = ref.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
      const stored = `${randomUUID()}_${safe}`;
      const dir = join(getUserWorkspace(userId), 'attachments', convId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, stored), buf);
      const r = await query<{ id: string }>(
        `INSERT INTO conversation_attachments (conversation_id, user_id, original_name, stored_name, mime_type, size_bytes)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [convId, userId, ref.name, stored, ref.mime, buf.length]);
      syncAttachmentSafe(String(r.rows[0].id));
      ids.push(String(r.rows[0].id));
    } catch (e) {
      lastErr = (e as Error).message;
      console.error('[telegram] image download failed:', lastErr);
    }
  }
  if (refs.length && !ids.length) throw new Error(`De foto kon niet worden opgehaald bij Telegram (${lastErr}). Stuur hem opnieuw.`);
  return ids;
}
