// Datum: 2026-12-23 | Gemaakt door: Builder (Claude Sonnet 5.5) | In opdracht van: Sam | Eigenaar: Sam
// Grote bijlagen en video via de losse bestandsdienst (services/files): uploadtoken, quotum, opruimen en
// de beschrijving van een video voor Claude. Zonder dienst of sleutel blijft de gewone upload (max 20 MB) werken.
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { existsSync, readdirSync, rmSync, statfsSync, unlinkSync } from 'fs';
import { join } from 'path';
import { query } from '../db';
import { config } from '../config';

export const SMALL_LIMIT = 20 * 1024 * 1024;
const FILES_URL = (process.env.FILES_URL || 'http://files:8080').replace(/\/+$/, '');
const KEY = (process.env.FILES_KEY || '').trim();
const mb = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
export const limits = () => ({
  maxBytes: mb(process.env.FILES_MAX_MB, 4096) * 1048576,
  quotaBytes: mb(process.env.FILES_QUOTA_MB, 20480) * 1048576, // 0 = unlimited
  retentionDays: mb(process.env.FILES_RETENTION_DAYS, 90),      // 0 = never
});
export const CHUNK_BYTES = 8 * 1024 * 1024;
export const filesKey = () => KEY;

/** Same schema as database/migrations/026_large_files.sql (existing installations get it at startup). */
export async function ensureLargeFilesSchema(): Promise<void> {
  await query(`ALTER TABLE conversation_attachments
    ALTER COLUMN size_bytes TYPE BIGINT,
    ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ready',
    ADD COLUMN IF NOT EXISTS duration_s REAL,
    ADD COLUMN IF NOT EXISTS width INTEGER,
    ADD COLUMN IF NOT EXISTS height INTEGER,
    ADD COLUMN IF NOT EXISTS poster_name TEXT,
    ADD COLUMN IF NOT EXISTS frames_dir TEXT,
    ADD COLUMN IF NOT EXISTS frame_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS process_error TEXT,
    ADD COLUMN IF NOT EXISTS purged_at TIMESTAMPTZ`);
  await query(`CREATE INDEX IF NOT EXISTS idx_conv_att_user_large ON conversation_attachments(user_id) WHERE size_bytes > ${SMALL_LIMIT} AND purged_at IS NULL`);
}

// ── availability (cached: the chat asks before every upload) ──
let up = { at: 0, ok: false };
export async function filesAvailable(): Promise<boolean> {
  if (KEY.length < 24) return false;
  if (Date.now() - up.at < 10_000) return up.ok;
  let ok = false;
  try { ok = (await fetch(FILES_URL + '/health', { signal: AbortSignal.timeout(1500) })).ok; } catch { ok = false; }
  up = { at: Date.now(), ok };
  return ok;
}

// ── upload token: HMAC-signed, verified by the files container ──
export interface UploadToken { v: 1; id: string; u: string; c: string; n: string; m: string; s: number; sn: string; uid: number; exp: number }
export function signToken(t: Omit<UploadToken, 'v' | 'exp'>, ttlSec = 24 * 3600): string {
  const p = Buffer.from(JSON.stringify({ ...t, v: 1, exp: Math.floor(Date.now() / 1000) + ttlSec })).toString('base64url');
  return `${p}.${createHmac('sha256', KEY).update(p).digest('base64url')}`;
}
export function verifyToken(token: string): UploadToken | null {
  const [p, sig] = String(token || '').split('.');
  if (!p || !sig || KEY.length < 24) return null;
  const want = createHmac('sha256', KEY).update(p).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try { const t = JSON.parse(Buffer.from(p, 'base64url').toString()) as UploadToken; return t.v === 1 && t.exp > Date.now() / 1000 ? t : null; } catch { return null; }
}
export function checkFilesKey(header: string | undefined): boolean {
  if (KEY.length < 24 || !header) return false;
  const a = Buffer.from(header), b = Buffer.from(KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}
export const newUploadId = () => randomUUID();

const VIDEO_EXT = /\.(mp4|m4v|mov|mkv|avi|webm|wmv|mpe?g|3gp|ts|mts|m2ts|flv)$/i;
export const isVideoFile = (name: string, mime: string) => /^video\//i.test(mime) || VIDEO_EXT.test(name);

/** Bytes this user has in large, not yet cleaned-up attachments. */
export async function usedLargeBytes(userId: string): Promise<number> {
  const r = await query<{ s: string | null }>(`SELECT sum(size_bytes)::text AS s FROM conversation_attachments WHERE user_id = $1 AND size_bytes > ${SMALL_LIMIT} AND purged_at IS NULL`, [userId]);
  return Number(r.rows[0]?.s ?? 0);
}

export function freeDiskBytes(): number | null {
  try { const s = statfsSync(config.workspaceRoot); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

// ── clean-up of old large files ──
/** Large attachments (> 20 MB) older than FILES_RETENTION_DAYS: file, poster and frames go, the row stays (the chat shows "verlopen"). */
export async function purgeOldLargeFiles(): Promise<number> {
  const days = limits().retentionDays;
  if (!days) return 0;
  const r = await query<{ id: string; user_id: string; conversation_id: string; stored_name: string; poster_name: string | null; frames_dir: string | null }>(
    `SELECT id, user_id, conversation_id, stored_name, poster_name, frames_dir FROM conversation_attachments
      WHERE size_bytes > ${SMALL_LIMIT} AND purged_at IS NULL AND created_at < now() - ($1 || ' days')::interval LIMIT 200`, [String(days)]);
  for (const a of r.rows) {
    const dir = join(config.workspaceRoot, a.user_id, 'attachments', a.conversation_id);
    for (const f of [a.stored_name, a.poster_name]) if (f) { try { unlinkSync(join(dir, f)); } catch { /* weg */ } }
    if (a.frames_dir) { try { rmSync(join(dir, a.frames_dir), { recursive: true, force: true }); } catch { /* weg */ } }
    await query(`UPDATE conversation_attachments SET purged_at = now(), status = 'purged' WHERE id = $1`, [a.id]);
  }
  if (r.rows.length) console.log(`[files] ${r.rows.length} oude grote bijlagen opgeruimd (ouder dan ${days} dagen)`);
  return r.rows.length;
}
export function startLargeFilesJobs(): void {
  const tick = () => { purgeOldLargeFiles().catch((e) => console.error('[files] opruimen mislukt:', e.message)); staleProcessing().catch(() => {}); };
  setTimeout(tick, 5 * 60_000); setInterval(tick, 6 * 3600_000);
}
/** Processing that never finished (files container gone for good): mark it failed so the chat stops waiting; the original stays playable/downloadable. */
async function staleProcessing(): Promise<void> {
  await query(`UPDATE conversation_attachments SET status = 'failed', process_error = 'verwerking niet afgerond'
    WHERE status = 'processing' AND created_at < now() - interval '6 hours'`);
}

// ── what Claude gets to see of a video ──
export interface VideoRow { id: string; stored_name: string; original_name: string; status: string; duration_s: number | null; width: number | null; height: number | null; frames_dir: string | null; frame_count: number }
export async function waitProcessed(id: string, maxMs = 180_000): Promise<VideoRow | null> {
  const t0 = Date.now();
  for (;;) {
    const r = await query<VideoRow>('SELECT id, stored_name, original_name, status, duration_s, width, height, frames_dir, frame_count FROM conversation_attachments WHERE id = $1', [id]);
    const row = r.rows[0] ?? null;
    if (!row || row.status !== 'processing' || Date.now() - t0 > maxMs) return row;
    await new Promise((res) => setTimeout(res, 2000));
  }
}
export function describeVideo(v: VideoRow, userId: string, convId: string): string {
  const dir = join(config.workspaceRoot, userId, 'attachments', convId);
  const dur = v.duration_s ? `${Math.floor(v.duration_s / 60)}:${String(Math.round(v.duration_s % 60)).padStart(2, '0')} min` : 'onbekende duur';
  const lines = [`Video: ${v.original_name} (${dur}${v.width ? `, ${v.width}x${v.height}` : ''}). Je kunt hem niet afspelen; bekijk de beelden hieronder met de Read-tool (elk bestand is een JPEG-frame, gelijk verdeeld over de video, in volgorde).`];
  if (v.status === 'processing') lines.push('De video wordt nog verwerkt; er zijn nog geen frames.');
  else if (v.frames_dir && v.frame_count > 0 && existsSync(join(dir, v.frames_dir))) {
    const total = v.duration_s || 0;
    const files = readdirSync(join(dir, v.frames_dir)).filter((f) => f.endsWith('.jpg')).sort();
    files.forEach((f, i) => lines.push(`- ${join(dir, v.frames_dir!, f)}${total ? ` (ca. ${Math.round((total * (i + 0.5)) / files.length)} s)` : ''}`));
  } else lines.push('Er zijn geen frames beschikbaar (verwerking mislukt of video verlopen). Zeg dat eerlijk als de inhoud nodig is.');
  return lines.join('\n');
}

/**
 * Wist workspace/<user>/attachments/<gesprek>. Bestanden van de bestandsdienst zijn van uid 20002 (groep root, 750/640):
 * de backend kan die niet altijd wissen. Lukt rmSync niet, dan wist de bestandsdienst (root) de map.
 * Met dry=true wordt alleen gemeten. Geeft { existed, bytes } terug; gooit bij een echte fout.
 */
export async function removeAttachmentDir(userId: string, convId: string, dry = false): Promise<{ existed: boolean; bytes: number }> {
  const dir = join(config.workspaceRoot, userId, 'attachments', convId);
  if (!existsSync(dir)) return { existed: false, bytes: 0 };
  if (!dry) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* bestandsdienst probeert het */ }
    if (!existsSync(dir)) return { existed: true, bytes: 0 };
  }
  const r = await fetch(FILES_URL + '/internal/purge', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-files-key': KEY },
    body: JSON.stringify({ user: userId, conv: convId, dry }), signal: AbortSignal.timeout(60_000),
  });
  if (!r.ok) throw new Error(`bestandsdienst ${r.status}`);
  const j = await r.json() as { bytes?: number; existed?: boolean };
  return { existed: !!j.existed, bytes: j.bytes ?? 0 };
}
