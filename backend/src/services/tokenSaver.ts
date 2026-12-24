/**
 * Token savers per user (users.preferences.token_saver), off unless set:
 *  - compact_pct: auto-compact threshold as a percentage of the 200k window (40..75; 55 = 110k). Default stays 75.
 *  - cold_restart: after more than 1 hour of silence AND a session context above 60k tokens, the next run starts
 *    a NEW session with a digest (title + last messages) instead of resuming; details via history-search.
 * Why: after an hour the prompt cache is gone, so resuming a long session rewrites the whole history (1.25x).
 */
import { existsSync, readdirSync, statSync, openSync, readSync, closeSync } from 'fs';
import { join } from 'path';
import { query } from '../db';
import { getUserHomeDir } from './claudeCode';

export interface TokenSaver { compact_pct?: number; cold_restart?: boolean }

const COLD_AFTER_MS = 60 * 60_000;
const COLD_MIN_TOKENS = 60_000;
const DIGEST_MESSAGES = 8;
const DIGEST_CHARS = 700;
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; v: TokenSaver }>();

export async function getTokenSaver(userId: string): Promise<TokenSaver> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.v;
  let v: TokenSaver = {};
  try {
    const r = await query<{ ts: TokenSaver | null }>("SELECT preferences->'token_saver' AS ts FROM users WHERE id = $1", [userId]);
    v = r.rows[0]?.ts ?? {};
  } catch { /* off */ }
  cache.set(userId, { at: Date.now(), v });
  return v;
}

/** Compact threshold in percent of the 200k window, or null for the default. Never below 40 (80k). */
export function compactPct(ts: TokenSaver): number | null {
  const p = Number(ts.compact_pct);
  if (!Number.isFinite(p)) return null;
  return Math.min(75, Math.max(40, Math.round(p)));
}

function sessionFile(userId: string, sessionId: string): string | null {
  try {
    const base = join(getUserHomeDir(userId), '.claude', 'projects');
    for (const d of readdirSync(base)) {
      const f = join(base, d, `${sessionId}.jsonl`);
      if (existsSync(f)) return f;
    }
  } catch { /* none */ }
  return null;
}

/** Context size of the last turn (input + cache read + cache write) and the time of the last activity. */
function sessionState(file: string): { tokens: number; idleMs: number } | null {
  try {
    const st = statSync(file);
    const len = Math.min(st.size, 256 * 1024);
    const buf = Buffer.alloc(len);
    const fd = openSync(file, 'r');
    try { readSync(fd, buf, 0, len, st.size - len); } finally { closeSync(fd); }
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"usage"')) continue;
      try {
        const u = JSON.parse(lines[i])?.message?.usage;
        if (u) return { tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), idleMs: Date.now() - st.mtimeMs };
      } catch { /* partial first line */ }
    }
  } catch { /* none */ }
  return null;
}

function plain(content: string): string {
  let t = content;
  if (t.startsWith('[')) {
    try {
      const arr = JSON.parse(t) as { type?: string; text?: string }[];
      t = arr.filter((b) => b?.type === 'text' && b.text).map((b) => b.text).join('\n');
    } catch { /* raw */ }
  }
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > DIGEST_CHARS ? `${t.slice(0, DIGEST_CHARS)}…` : t;
}

/** Null = resume as usual. Otherwise: start a new session and put the digest in front of the prompt. */
export async function coldRestart(userId: string, convId: string, sessionId: string): Promise<{ digest: string; tokens: number; idleMin: number } | null> {
  const ts = await getTokenSaver(userId);
  if (!ts.cold_restart) return null;
  const f = sessionFile(userId, sessionId);
  const s = f ? sessionState(f) : null;
  if (!s || s.idleMs < COLD_AFTER_MS || s.tokens < COLD_MIN_TOKENS) return null;
  const conv = (await query<{ title: string | null }>('SELECT title FROM conversations WHERE id = $1', [convId])).rows[0];
  // newest first; the message being answered right now may already be stored: drop it
  const rows = (await query<{ role: string; content: string }>(
    'SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT $2', [convId, DIGEST_MESSAGES + 1])).rows;
  if (rows[0]?.role === 'user') rows.shift();
  const last = rows.slice(0, DIGEST_MESSAGES).reverse().map((m) => `- ${m.role === 'user' ? 'Gebruiker' : 'Jij'}: ${plain(m.content)}`).filter((l) => l.length > 14);
  const digest = [
    `[Nieuwe sessie na ${Math.round(s.idleMs / 60_000)} min stilte, om cachekosten te sparen: de vorige sessie had ${Math.round(s.tokens / 1000)}k tokens context. Het gesprek loopt gewoon door.]`,
    `Gesprek: "${conv?.title ?? 'zonder titel'}" (conversation_id ${convId}).`,
    'De laatste berichten (ingekort):',
    ...last,
    'Mis je een detail van eerder in dit gesprek? Zoek het met de history-search (conversation_id hierboven) en in je geheugen voordat je de gebruiker iets vraagt.',
  ].join('\n');
  return { digest, tokens: s.tokens, idleMin: Math.round(s.idleMs / 60_000) };
}
