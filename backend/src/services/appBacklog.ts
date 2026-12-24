import { query } from '../db';
import { AppError } from '../middleware/errorHandler';
import { auditLog } from '../middleware/auth';

/** Backlog voor wijzigingswensen aan de app of aan agents. Los van admin_requests (rechten): geen vervaldatum, geen limiet. Bouwen gebeurt pas op commando van een admin. */
export const BACKLOG_STATUSES = ['nieuw', 'gepland', 'bezig', 'klaar', 'afgewezen'] as const;
export const BACKLOG_PRIORITIES = ['laag', 'normaal', 'hoog'] as const;
export type BacklogStatus = typeof BACKLOG_STATUSES[number];
export type BacklogPriority = typeof BACKLOG_PRIORITIES[number];
export interface BacklogItem {
  id: string; user_id: string; user_name?: string; agent: string | null; conversation_id: string | null;
  title: string; description: string; status: BacklogStatus; priority: BacklogPriority;
  dev_note: string | null; changelog_ref: string | null; created_at: string; updated_at: string;
}

export async function ensureBacklogSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS app_backlog (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agent TEXT, conversation_id UUID,
    title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'nieuw' CHECK (status IN ('nieuw','gepland','bezig','klaar','afgewezen')),
    priority TEXT NOT NULL DEFAULT 'normaal' CHECK (priority IN ('laag','normaal','hoog')),
    dev_note TEXT, changelog_ref TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await query('CREATE INDEX IF NOT EXISTS app_backlog_status_idx ON app_backlog (status, created_at DESC)');
  await query('CREATE INDEX IF NOT EXISTS app_backlog_user_idx ON app_backlog (user_id, created_at DESC)');
}

const COLS = `b.id, b.user_id, u.name AS user_name, b.agent, b.conversation_id, b.title, b.description, b.status, b.priority,
  b.dev_note, b.changelog_ref, b.created_at, b.updated_at`;
const FROM = 'FROM app_backlog b JOIN users u ON u.id = b.user_id';
const clip = (s: string, n: number) => s.trim().slice(0, n);
const UUID = /^[0-9a-f-]{36}$/i;
/** Weiger tekst die op een geheim lijkt (sleutel, token, wachtwoordregel). */
const SECRET = /(-----BEGIN [A-Z ]*PRIVATE KEY|\b(sk|pk|ghp|gho|xox[bap])-?[A-Za-z0-9_-]{20,}|\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.|(wachtwoord|password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S{6,})/i;

export async function listBacklog(opts: { userId?: string; status?: string; priority?: string; q?: string }): Promise<BacklogItem[]> {
  const where: string[] = []; const p: unknown[] = [];
  if (opts.userId) { p.push(opts.userId); where.push(`b.user_id = $${p.length}`); }
  if (opts.status && (BACKLOG_STATUSES as readonly string[]).includes(opts.status)) { p.push(opts.status); where.push(`b.status = $${p.length}`); }
  if (opts.priority && (BACKLOG_PRIORITIES as readonly string[]).includes(opts.priority)) { p.push(opts.priority); where.push(`b.priority = $${p.length}`); }
  if (opts.q) { p.push(`%${opts.q.slice(0, 100).replace(/[%_\\]/g, '\\$&')}%`); where.push(`(b.title ILIKE $${p.length} OR b.description ILIKE $${p.length})`); }
  const r = await query<BacklogItem>(`SELECT ${COLS} ${FROM} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY b.created_at DESC LIMIT 500`, p);
  return r.rows;
}

async function getItem(id: string): Promise<BacklogItem> {
  const r = await query<BacklogItem>(`SELECT ${COLS} ${FROM} WHERE b.id = $1`, [id]);
  if (!r.rows[0]) throw new AppError(404, 'Item niet gevonden');
  return r.rows[0];
}

export async function createBacklogItem(userId: string, b: { title: string; description?: string; agent?: string | null; conversationId?: string | null }): Promise<BacklogItem> {
  const title = clip(b.title, 160), description = clip(b.description ?? '', 4000);
  if (!title) throw new AppError(400, 'Titel is verplicht');
  if (SECRET.test(title) || SECRET.test(description)) throw new AppError(400, 'Zet geen wachtwoorden, tokens of sleutels in de backlog');
  const agent = b.agent ? clip(b.agent, 60) : null;
  const conv = b.conversationId && UUID.test(b.conversationId)
    ? (await query<{ id: string }>('SELECT id FROM conversations WHERE id = $1 AND user_id = $2', [b.conversationId, userId])).rows[0]?.id ?? null : null;
  const ins = await query<{ id: string }>(
    'INSERT INTO app_backlog (user_id, agent, conversation_id, title, description) VALUES ($1,$2,$3,$4,$5) RETURNING id', [userId, agent, conv, title, description]);
  const item = await getItem(ins.rows[0].id);
  await auditLog(userId, 'backlog.create', 'app_backlog', item.id, '', { title });
  return item;
}

export async function updateBacklogItem(id: string, adminId: string, ip: string, patch: { status?: BacklogStatus; priority?: BacklogPriority; dev_note?: string | null; changelog_ref?: string | null; title?: string; description?: string }): Promise<BacklogItem> {
  await getItem(id);
  const sets: string[] = ['updated_at = now()']; const p: unknown[] = [id];
  const add = (col: string, v: unknown) => { p.push(v); sets.push(`${col} = $${p.length}`); };
  if (patch.status) add('status', patch.status);
  if (patch.priority) add('priority', patch.priority);
  if (patch.dev_note !== undefined) add('dev_note', patch.dev_note ? clip(patch.dev_note, 2000) : null);
  if (patch.changelog_ref !== undefined) add('changelog_ref', patch.changelog_ref ? clip(patch.changelog_ref, 300) : null);
  if (patch.title !== undefined) { if (!clip(patch.title, 160)) throw new AppError(400, 'Titel is verplicht'); add('title', clip(patch.title, 160)); }
  if (patch.description !== undefined) add('description', clip(patch.description, 4000));
  await query(`UPDATE app_backlog SET ${sets.join(', ')} WHERE id = $1`, p);
  await auditLog(adminId, 'backlog.update', 'app_backlog', id, ip, { ...patch, dev_note: undefined });
  return getItem(id);
}
