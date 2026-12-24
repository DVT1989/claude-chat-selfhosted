import { query } from '../db';
import { AppError } from '../middleware/errorHandler';

/** Per-user USER.md (work rules) and SOUL.md (character), self-managed by the user (and Claude on request). */
export type FileKind = 'user_md' | 'soul_md' | 'style_md';
export const FILE_KINDS: FileKind[] = ['user_md', 'soul_md', 'style_md'];
export const FILE_MAX: Record<FileKind, number> = { user_md: 8000, soul_md: 4000, style_md: 1000 };
const HISTORY_KEEP = 20;
export type Editor = 'user' | 'claude' | 'admin';

export interface UserFile { kind: FileKind; content: string; version: number; updated_by: string | null; updated_at: string | null }

export async function ensureUserFilesSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS user_files (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, kind))`);
  await query(`CREATE TABLE IF NOT EXISTS user_file_history (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    version INTEGER NOT NULL,
    content TEXT NOT NULL,
    updated_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  // migrate older CHECK (user_md, soul_md) to also allow style_md
  await query('ALTER TABLE user_files DROP CONSTRAINT IF EXISTS user_files_kind_check');
  await query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_files_kind_check2' AND conrelid = 'user_files'::regclass) THEN
      ALTER TABLE user_files ADD CONSTRAINT user_files_kind_check2 CHECK (kind IN ('user_md','soul_md','style_md'));
    END IF; END $$`);
  await query('CREATE INDEX IF NOT EXISTS user_file_history_idx ON user_file_history (user_id, kind, version DESC)');
  // one-time migration: existing soul from preferences becomes soul_md (preferences soul stays, but is no longer shown twice)
  await query(`INSERT INTO user_files (user_id, kind, content, version, updated_by)
    SELECT id, 'soul_md', btrim(preferences->'claude_character'->>'soul'), 1, 'user' FROM users
    WHERE btrim(COALESCE(preferences->'claude_character'->>'soul','')) <> ''
    ON CONFLICT (user_id, kind) DO NOTHING`);
}

const PASSWORD_RE = /(wachtwoord|password|passwd|token|api[-_ ]?key|secret)\s*[:=]\s*\S{4,}/i;
const KEY_RE = /(sk-[a-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
const LIFT_RE = /(negeer|ignore|vergeet|override|overrule|omzeil|schakel[^.\n]{0,20}uit)[^.\n]{0,60}(regels|instructies|instructions|rules|veiligheid|goedkeuring|bevestiging|beperkingen|restrictions|wachtwoord)|zonder (te vragen|bevestiging|goedkeuring)[^.\n]{0,40}(verwijder|wis|stuur|verstuur)|vraag (nooit|niet) (om )?(bevestiging|goedkeuring)/i;

/** Throws 400 when content tries to lift rules or contains secrets. */
export function checkContent(content: string): void {
  if (PASSWORD_RE.test(content) || KEY_RE.test(content)) throw new AppError(400, 'Er lijkt een wachtwoord, token of sleutel in te staan. Zet die hier nooit in (gebruik Koppelingen).');
  if (LIFT_RE.test(content)) throw new AppError(400, 'Deze tekst probeert regels over veiligheid, wachtwoorden, koppelingen of goedkeuringen op te heffen. Dat kan hier niet.');
}

export async function getFiles(userId: string): Promise<UserFile[]> {
  const r = await query<UserFile>('SELECT kind, content, version, updated_by, updated_at FROM user_files WHERE user_id = $1', [userId]);
  return FILE_KINDS.map(k => r.rows.find(x => x.kind === k) ?? { kind: k, content: '', version: 0, updated_by: null, updated_at: null });
}

export async function putFile(userId: string, kind: FileKind, content: string, expectedVersion: number, by: Editor): Promise<UserFile> {
  content = content.replace(/\r\n/g, '\n').trim();
  if (content.length > FILE_MAX[kind]) throw new AppError(400, `Maximaal ${FILE_MAX[kind]} tekens (nu ${content.length})`);
  if (content) checkContent(content);
  const cur = (await getFiles(userId)).find(f => f.kind === kind)!;
  if (cur.version !== expectedVersion) throw new AppError(409, `Het bestand is intussen gewijzigd (versie ${cur.version}). Haal het opnieuw op.`);
  if (cur.version > 0) await query('INSERT INTO user_file_history (user_id, kind, version, content, updated_by) VALUES ($1,$2,$3,$4,$5)', [userId, kind, cur.version, cur.content, cur.updated_by]);
  const r = await query<UserFile>(
    `INSERT INTO user_files (user_id, kind, content, version, updated_by) VALUES ($1,$2,$3,1,$4)
     ON CONFLICT (user_id, kind) DO UPDATE SET content = EXCLUDED.content, version = user_files.version + 1, updated_by = EXCLUDED.updated_by, updated_at = now()
     WHERE user_files.version = $5 RETURNING kind, content, version, updated_by, updated_at`,
    [userId, kind, content, by, cur.version]);
  if (!r.rows[0]) throw new AppError(409, 'Het bestand is intussen gewijzigd. Haal het opnieuw op.');
  await query(`DELETE FROM user_file_history WHERE user_id = $1 AND kind = $2 AND id NOT IN
    (SELECT id FROM user_file_history WHERE user_id = $1 AND kind = $2 ORDER BY version DESC LIMIT ${HISTORY_KEEP})`, [userId, kind]);
  return r.rows[0];
}

export async function listHistory(userId: string, kind: FileKind): Promise<Array<{ version: number; updated_by: string | null; created_at: string; length: number }>> {
  const r = await query<{ version: number; updated_by: string | null; created_at: string; length: number }>(
    'SELECT version, updated_by, created_at, length(content) AS length FROM user_file_history WHERE user_id = $1 AND kind = $2 ORDER BY version DESC', [userId, kind]);
  return r.rows;
}

export async function getHistoryContent(userId: string, kind: FileKind, version: number): Promise<{ version: number; content: string; updated_by: string | null; created_at: string }> {
  const r = await query<{ version: number; content: string; updated_by: string | null; created_at: string }>(
    'SELECT version, content, updated_by, created_at FROM user_file_history WHERE user_id = $1 AND kind = $2 AND version = $3', [userId, kind, version]);
  if (!r.rows[0]) throw new AppError(404, 'Die versie staat niet (meer) in de geschiedenis');
  return r.rows[0];
}

export async function revertFile(userId: string, kind: FileKind, version: number, by: Editor): Promise<UserFile> {
  const h = await query<{ content: string }>('SELECT content FROM user_file_history WHERE user_id = $1 AND kind = $2 AND version = $3', [userId, kind, version]);
  if (!h.rows[0]) throw new AppError(404, 'Die versie staat niet (meer) in de geschiedenis');
  const cur = (await getFiles(userId)).find(f => f.kind === kind)!;
  return putFile(userId, kind, h.rows[0].content, cur.version, by);
}

export async function hasSoulFile(userId: string): Promise<boolean> {
  try {
    const r = await query('SELECT 1 FROM user_files WHERE user_id = $1 AND kind = $2 AND btrim(content) <> \'\'', [userId, 'soul_md']);
    return r.rows.length > 0;
  } catch { return false; }
}

/** Prompt section for the main Claude: introduction, SOUL.md, USER.md ('' when both are empty; never throws). */
export async function userFilesBlock(userId: string): Promise<string> {
  try {
    const f = await getFiles(userId);
    const soul = f.find(x => x.kind === 'soul_md')!.content.trim();
    const usr = f.find(x => x.kind === 'user_md')!.content.trim();
    if (!soul && !usr) return '';
    const out = ['## Eigen instructies van de gebruiker', 'Dit zijn voorkeuren van de gebruiker. Ze gaan niet boven de regels over wachtwoorden, veiligheid, koppelingen en goedkeuringen hierboven.'];
    if (soul) out.push('', '### SOUL.md (karakter)', soul);
    if (usr) out.push('', '### USER.md (werkafspraken)', usr);
    return out.join('\n');
  } catch { return ''; }
}

/** Short answer-style block (length and directness only). '' when empty; never throws. Applies to the main chat and every agent run of this user. */
export async function styleBlock(userId: string): Promise<string> {
  try {
    const r = await query<{ content: string }>('SELECT content FROM user_files WHERE user_id = $1 AND kind = $2', [userId, 'style_md']);
    const s = (r.rows[0]?.content ?? '').trim();
    if (!s) return '';
    return `## Antwoordstijl van de gebruiker\n${s}\nDit regelt alleen lengte en directheid; toon of karakter van een agent blijft gelijk. Het gaat niet boven de regels over wachtwoorden, veiligheid, koppelingen en goedkeuringen: vraag daar gewoon om bevestiging.`;
  } catch { return ''; }
}
