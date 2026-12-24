import fs from 'fs/promises';
import path from 'path';
import { config } from '../config';
import { query } from '../db';
import { AppError } from '../middleware/errorHandler';

export const MAX_FILE_DEFAULT = 50 * 1024 * 1024;
export const MAX_MAIL_FILES = 10;
export const MAX_MAIL_TOTAL = 25 * 1024 * 1024;

const MIME: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  txt: 'text/plain', csv: 'text/csv', json: 'application/json', zip: 'application/zip', mp3: 'audio/mpeg', mp4: 'video/mp4',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export type SendFile = { data: Buffer; mimetype: string; fileName: string };

export type ResolvedFile = { abs: string; size: number; mimetype: string; fileName: string };

/** Resolves a file of the user: a chat attachment (attachmentId) or a file in the user's own workspace (path; no hidden files, no symlinks out). Does not read the content. */
export async function resolveUserFile(userId: string, filePath: string, attachmentId: string, nameOverride: string, maxBytes = MAX_FILE_DEFAULT): Promise<ResolvedFile> {
  let abs: string; let mimetype = ''; let fileName = '';
  if (attachmentId) {
    const r = await query<{ conversation_id: string; stored_name: string; mime_type: string; original_name: string }>(
      'SELECT conversation_id, stored_name, mime_type, original_name FROM conversation_attachments WHERE id = $1 AND user_id = $2', [attachmentId, userId]);
    if (!r.rows.length) throw new AppError(404, 'attachmentId niet gevonden');
    abs = path.join(config.workspaceRoot, userId, 'attachments', r.rows[0].conversation_id, r.rows[0].stored_name);
    mimetype = r.rows[0].mime_type; fileName = r.rows[0].original_name;
  } else {
    const roots = [path.join(config.workspaceRoot, userId), path.join(config.workspaceRoot, '_teamruns', userId), path.join(config.workspaceRoot, `_admin-${userId}`)];
    const cands = path.isAbsolute(filePath) ? [filePath] : roots.map((x) => path.join(x, filePath));
    let found = '';
    for (const c of cands) { try { found = await fs.realpath(c); break; } catch { /* next */ } }
    if (!found) throw new AppError(404, 'path niet gevonden (gebruik een absoluut pad, bijvoorbeeld $PWD/ticket.pdf)');
    abs = found;
    const root = (await Promise.all(roots.map((x) => fs.realpath(x).catch(() => '')))).find((x) => x && abs.startsWith(x + path.sep));
    if (!root) throw new AppError(403, 'path moet in je eigen werkruimte liggen');
    if (path.relative(root, abs).split(path.sep).some((p) => p.startsWith('.'))) throw new AppError(403, 'Verborgen bestanden (zoals .env of .secret-*) worden niet verstuurd');
    fileName = path.basename(abs);
  }
  if (nameOverride) fileName = path.basename(nameOverride);
  let st; try { st = await fs.stat(abs); } catch { throw new AppError(404, 'Bestand niet gevonden'); }
  if (!st.isFile()) throw new AppError(400, 'Dit is geen bestand');
  if (st.size > maxBytes) throw new AppError(413, `Bestand is te groot (max ${Math.round(maxBytes / 1024 / 1024)} MB)`);
  if (!mimetype || mimetype === 'application/octet-stream') mimetype = MIME[(fileName.split('.').pop() ?? '').toLowerCase()] ?? 'application/octet-stream';
  return { abs, size: st.size, mimetype, fileName: fileName.replace(/[\r\n"\\/]+/g, '_').slice(0, 200) || 'bijlage' };
}

/** File to send: see resolveUserFile; reads the whole content. */
export async function loadSendFile(userId: string, filePath: string, attachmentId: string, nameOverride: string, maxBytes = MAX_FILE_DEFAULT): Promise<SendFile> {
  const f = await resolveUserFile(userId, filePath, attachmentId, nameOverride, maxBytes);
  return { data: await fs.readFile(f.abs), mimetype: f.mimetype, fileName: f.fileName };
}

/** Mail attachments from the request field `attachments: [{path}|{attachmentId}, fileName?]`; max 10 files and 25 MB in total (or maxTotal). */
export async function loadMailAttachments(userId: string, raw: unknown, maxTotal = MAX_MAIL_TOTAL): Promise<SendFile[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AppError(400, 'attachments moet een lijst zijn: [{"path":"..."} of {"attachmentId":"..."}, optioneel "fileName"]');
  if (raw.length > MAX_MAIL_FILES) throw new AppError(400, `Maximaal ${MAX_MAIL_FILES} bijlagen per mail`);
  const out: SendFile[] = []; let total = 0;
  for (const it of raw) {
    const o = (it && typeof it === 'object' ? it : {}) as { path?: unknown; attachmentId?: unknown; fileName?: unknown };
    const p = typeof o.path === 'string' ? o.path : '', a = typeof o.attachmentId === 'string' ? o.attachmentId : '';
    if (!p === !a) throw new AppError(400, 'Elke bijlage heeft precies een van path of attachmentId nodig');
    const f = await loadSendFile(userId, p, a, typeof o.fileName === 'string' ? o.fileName : '', maxTotal);
    total += f.data.length;
    if (total > maxTotal) throw new AppError(413, `Bijlagen samen zijn te groot (max ${Math.round(maxTotal / 1024 / 1024)} MB)`);
    out.push(f);
  }
  return out;
}

export const auditFiles = (files: SendFile[]) => files.map((f) => ({ name: f.fileName, bytes: f.data.length }));
