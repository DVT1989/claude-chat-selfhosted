import { mkdirSync, writeFileSync, rmSync, chmodSync, readdirSync, readFileSync, lstatSync, openSync, writeSync, fsyncSync, closeSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { query } from '../db';
import { decrypt, encrypt } from './crypto';
import { auditLog } from '../middleware/auth';
import { chownRun } from './runUsers';

/** Labels are file-name safe: .secret-<label> in the workspace. */
export const SECRET_LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const FILE_PREFIX = '.secret-';

/** Remove the .secret-<label> files this run wrote (not those of a parallel run in the same workspace). */
export function wipeSecretFiles(dir: string, labels: string[]): void {
  for (const l of labels) rmSync(join(dir, FILE_PREFIX + l), { force: true });
}

/** Write this conversation's secrets as .secret-<label> (mode 600, owned by the run user). Returns the labels written. */
export async function writeSecretFiles(conversationId: string, dir: string, onlyUserId?: string): Promise<string[]> {
  // shared project: only the secrets the asker gave himself (never those of another member of the chat)
  const rows = (await query<{ label: string; value_enc: string }>(
    'SELECT label, value_enc FROM conversation_secrets WHERE conversation_id = $1 AND ($2::uuid IS NULL OR user_id = $2::uuid)', [conversationId, onlyUserId ?? null])).rows;
  const written: string[] = [];
  for (const r of rows) {
    try {
      mkdirSync(dir, { recursive: true });
      const p = join(dir, FILE_PREFIX + r.label);
      writeFileSync(p, decrypt(r.value_enc), { mode: 0o600 });
      chmodSync(p, 0o600);
      chownRun(p);
      written.push(r.label);
    } catch (err) { console.error('[secrets] could not write file:', (err as Error).message); }
  }
  return written;
}

/** Max length of a stored value (same limit as the card dialog). */
export const SECRET_MAX_LEN = 4096;
const NEW_PREFIX = '.secret-new-';

/** Delete a secret file for good: shred -u, or overwrite and unlink when shred is missing or fails. Never throws. */
export function shredFile(p: string): void {
  try { execFileSync('shred', ['-u', '-n', '1', p], { stdio: 'ignore', timeout: 5000 }); return; } catch { /* fallback below */ }
  try {
    const st = lstatSync(p);
    if (st.isFile()) { const fd = openSync(p, 'r+'); try { writeSync(fd, Buffer.alloc(st.size)); fsyncSync(fd); } finally { closeSync(fd); } }
  } catch { /* still unlink */ }
  try { rmSync(p, { force: true }); } catch (err) { console.error('[secrets] could not delete file:', (err as Error).message); }
}

/**
 * End of a run: pick up .secret-new-<label> files Claude generated in the workspace, store them encrypted under
 * <label> (existing label: update) and shred the files. Only files from this run (mtime >= startedAt) are taken,
 * so a parallel run in the same workspace keeps its own; older leftovers (> 1 h) are shredded unread.
 * Values are never logged: only the label goes to audit_logs. Returns the labels stored.
 */
export async function collectNewSecrets(conversationId: string, dir: string, startedAt: number): Promise<string[]> {
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.startsWith(NEW_PREFIX)); } catch { return []; }
  if (!names.length) return [];
  const owner = (await query<{ user_id: string }>('SELECT user_id FROM conversations WHERE id = $1', [conversationId]).catch(() => null))?.rows[0]?.user_id;
  const stored: string[] = [];
  for (const n of names) {
    const p = join(dir, n);
    const label = n.slice(NEW_PREFIX.length);
    try {
      const st = lstatSync(p);
      if (!st.isFile()) { continue; }
      if (st.mtimeMs < startedAt - 1000) { if (Date.now() - st.mtimeMs > 3600_000) shredFile(p); continue; }
      if (!owner || !SECRET_LABEL_RE.test(label)) { console.warn('[secrets] .secret-new file skipped (invalid label or conversation)'); shredFile(p); continue; }
      if (st.size > SECRET_MAX_LEN + 2) { console.warn(`[secrets] .secret-new-${label} skipped: too large`); shredFile(p); continue; }
      const value = readFileSync(p, 'utf8').replace(/\r?\n$/, '');
      shredFile(p);
      if (!value) continue;
      await query(
        `INSERT INTO conversation_secrets (conversation_id, user_id, label, value_enc) VALUES ($1, $2, $3, $4)
         ON CONFLICT (conversation_id, label) DO UPDATE SET value_enc = EXCLUDED.value_enc, updated_at = NOW()`,
        [conversationId, owner, label, encrypt(value)]);
      await auditLog(owner, 'conversation_secret.generate', 'conversation', conversationId, '', { label });
      stored.push(label);
    } catch (err) { console.error('[secrets] .secret-new pickup failed:', (err as Error).message); shredFile(p); }
  }
  return stored;
}
