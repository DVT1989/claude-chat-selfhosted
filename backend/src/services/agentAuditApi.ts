/**
 * Pure part of the audit API (no database or express import, so it is unit-testable): filter parsing, keyset cursor,
 * SQL building and the visibility rules. All values go through $n parameters; only fixed column names are in the SQL.
 *
 * Visibility (AUDIT_CONTENT_VISIBILITY): the rows themselves (who, what, when, system, status, risk) are visible to every
 * logged-in user; the CONTENT (input, output, error) depends on the mode:
 *   all   (default) everyone sees all content
 *   own   own rows in full, other users' rows without content
 *   admin only admin/owner see content, everyone else sees none (also not their own)
 * AUDIT_HIDDEN_CONTENT_TYPES (list of system_types): the content of those rows is hidden for everyone in the API; the row stays visible.
 * Search (q) only looks at content columns the viewer may see, otherwise hidden content would leak through search results.
 * Paging is a keyset cursor on (occurred_at, id), never OFFSET.
 */
import { SYSTEM_TYPES, ACTOR_TYPES, STATUSES } from './agentAuditTypes';

export type Visibility = 'all' | 'own' | 'admin';
export const RISKS = ['laag', 'midden', 'hoog'] as const;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
export const SEARCH_DEFAULT_DAYS = 30;
export const SEARCH_MAX_DAYS = 90;
export const SEARCH_TIMEOUT_MS = 5000;
export const LIST_TIMEOUT_MS = 10000;
export const LIST_OUTPUT_PREVIEW = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function visibilityMode(v: string | undefined | null): Visibility {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'own' || s === 'admin' ? s : 'all';
}

/** Comma separated list of system_types from an env var; unknown names are dropped. */
export function typeList(v: string | undefined | null): string[] {
  return String(v ?? '').split(',').map((x) => x.trim().toLowerCase()).filter((x) => (SYSTEM_TYPES as readonly string[]).includes(x));
}

export interface Viewer { userId: string; isAdmin: boolean }
export interface Ctx { mode: Visibility; viewer: Viewer; hiddenTypes: string[] }

export function canSeeContent(mode: Visibility, viewer: { userId: string; isAdmin: boolean }, rowUserId: string | null | undefined): boolean {
  if (mode === 'all') return true;
  if (mode === 'admin') return viewer.isAdmin;
  return !!rowUserId && rowUserId === viewer.userId;
}

export interface AuditFilter {
  from?: string; to?: string; user?: string; agent?: string; systemType?: string; action?: string;
  status?: string; risk?: string; q?: string; limit: number; cursor?: { t: string; id: string } | null;
}
export class FilterError extends Error {}

function pickEnum(v: unknown, allowed: readonly string[], name: string): string | undefined {
  if (v == null || v === '') return undefined;
  const s = String(v);
  if (!allowed.includes(s)) throw new FilterError(`Ongeldige waarde voor ${name}`);
  return s;
}
function pickDate(v: unknown, name: string): string | undefined {
  if (v == null || v === '') return undefined;
  const s = String(v);
  const d = new Date(s);
  if (!/^\d{4}-\d{2}-\d{2}/.test(s) || Number.isNaN(d.getTime())) throw new FilterError(`Ongeldige datum voor ${name}`);
  return d.toISOString();
}

export function encodeCursor(t: string, id: string | number): string { return Buffer.from(JSON.stringify({ t, id: String(id) })).toString('base64url'); }
export function decodeCursor(c: unknown): { t: string; id: string } | null {
  if (c == null || c === '') return null;
  try {
    const o = JSON.parse(Buffer.from(String(c), 'base64url').toString('utf8'));
    const idOk = /^\d{1,19}$/.test(String(o?.id)) || UUID_RE.test(String(o?.id));
    if (typeof o?.t !== 'string' || !idOk || !/^\d{4}-\d{2}-\d{2}[ T][0-9:.+\-Z]+$/.test(o.t)) throw new Error('x');
    return { t: o.t, id: String(o.id) };
  } catch { throw new FilterError('Ongeldige cursor'); }
}

export function parseFilter(qs: Record<string, unknown>, now = new Date()): AuditFilter {
  const f: AuditFilter = { limit: DEFAULT_LIMIT };
  const lim = qs.limit == null || qs.limit === '' ? DEFAULT_LIMIT : Number(qs.limit);
  if (!Number.isInteger(lim) || lim < 1) throw new FilterError('Ongeldige limit');
  f.limit = Math.min(lim, MAX_LIMIT);
  f.from = pickDate(qs.from, 'from');
  f.to = pickDate(qs.to, 'to');
  if (f.from && f.to && f.from > f.to) throw new FilterError('from ligt na to');
  if (qs.user != null && qs.user !== '') { if (!UUID_RE.test(String(qs.user))) throw new FilterError('Ongeldige user'); f.user = String(qs.user); }
  if (qs.agent != null && qs.agent !== '') f.agent = String(qs.agent).slice(0, 100);
  f.systemType = pickEnum(qs.system_type, SYSTEM_TYPES, 'system_type');
  f.status = pickEnum(qs.status, STATUSES, 'status');
  f.risk = pickEnum(qs.risk, RISKS, 'risk');
  if (qs.action != null && qs.action !== '') f.action = String(qs.action).slice(0, 100);
  if (qs.q != null && qs.q !== '') f.q = String(qs.q).slice(0, 200);
  // A text search over JSON input is heavy: without an explicit start it only looks at the last 30 days, and a search
  // spans at most 90 days per request.
  if (f.q) {
    if (!f.from) f.from = new Date(now.getTime() - SEARCH_DEFAULT_DAYS * 86400_000).toISOString();
    const end = f.to ? new Date(f.to).getTime() : now.getTime();
    if (end - new Date(f.from).getTime() > SEARCH_MAX_DAYS * 86400_000) throw new FilterError(`Zoeken kan over maximaal ${SEARCH_MAX_DAYS} dagen per aanvraag`);
  }
  f.cursor = decodeCursor(qs.cursor);
  return f;
}

export const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m);

const LIST_COLS = `a.id::text AS id, a.occurred_at::text AS ts, a.actor_type, a.user_id, u.name AS user_name, a.agent_id, a.agent_name,
  a.conversation_id, a.delegation_id, a.run_id, a.trigger, a.source, a.system_type, a.system_id, a.system_name, a.action, a.target,
  a.status, a.risk, a.duration_ms, a.truncated, a.attribution, a.error, left(a.output, ${LIST_OUTPUT_PREVIEW}) AS output_preview,
  (SELECT st.name FROM conversations cv JOIN scheduled_tasks st ON st.id::text = cv.metadata->>'task_id' WHERE cv.id = a.conversation_id) AS task_name`;

/** Builds the list query. One extra row is fetched (limit + 1) to know whether there is a next page. */
export function buildListSql(f: AuditFilter, ctx: Ctx = { mode: 'all', viewer: { userId: '', isAdmin: true }, hiddenTypes: [] }): { sql: string; params: unknown[] } {
  const { w, p } = buildWhere(f, ctx);
  const sql = `SELECT ${LIST_COLS} FROM agent_audit a LEFT JOIN users u ON u.id = a.user_id${w.length ? ' WHERE ' + w.join(' AND ') : ''} ORDER BY a.occurred_at DESC, a.id DESC LIMIT ${f.limit + 1}`;
  return { sql, params: p };
}

export const COUNT_CAP = 1000;
/** Number of rows matching the filters (cursor ignored), capped so a wide filter stays cheap. */
export function buildCountSql(f: AuditFilter, ctx: Ctx): { sql: string; params: unknown[] } {
  const { w, p } = buildWhere({ ...f, cursor: null }, ctx);
  return { sql: `SELECT count(*)::int AS n FROM (SELECT 1 FROM agent_audit a${w.length ? ' WHERE ' + w.join(' AND ') : ''} LIMIT ${COUNT_CAP + 1}) x`, params: p };
}

function buildWhere(f: AuditFilter, ctx: Ctx): { w: string[]; p: unknown[] } {
  const w: string[] = []; const p: unknown[] = [];
  const add = (v: unknown): string => { p.push(v); return `$${p.length}`; };
  if (f.from) w.push(`a.occurred_at >= ${add(f.from)}::timestamptz`);
  if (f.to) w.push(`a.occurred_at <= ${add(f.to)}::timestamptz`);
  if (f.user) w.push(`a.user_id = ${add(f.user)}::uuid`);
  if (f.agent) { const x = add(f.agent); w.push(`(a.agent_id::text = ${x} OR a.agent_name ILIKE '%' || ${add(likeEscape(f.agent))} || '%')`); }
  if (f.systemType) w.push(`a.system_type = ${add(f.systemType)}`);
  if (f.status) w.push(`a.status = ${add(f.status)}`);
  if (f.risk) w.push(`a.risk = ${add(f.risk)}`);
  if (f.action) w.push(`a.action ILIKE ${add(likeEscape(f.action) + '%')}`);
  if (f.q) {
    const x = add('%' + likeEscape(f.q) + '%');
    // metadata columns are always searchable; the content columns only where the viewer may see the content
    let gate = 'TRUE';
    if (ctx.mode === 'admin') gate = ctx.viewer.isAdmin ? 'TRUE' : 'FALSE';
    else if (ctx.mode === 'own') gate = `a.user_id = ${add(ctx.viewer.userId)}::uuid`;
    if (ctx.hiddenTypes.length) gate = `(${gate} AND a.system_type <> ALL(${add(ctx.hiddenTypes)}::text[]))`;
    w.push(`(a.action ILIKE ${x} OR a.target ILIKE ${x} OR a.system_name ILIKE ${x} OR a.agent_name ILIKE ${x} OR (${gate} AND (a.error ILIKE ${x} OR a.input::text ILIKE ${x} OR a.output ILIKE ${x})))`);
  }
  if (f.cursor) w.push(`(a.occurred_at, a.id) < (${add(f.cursor.t)}::timestamptz, ${add(f.cursor.id)}::bigint)`);
  return { w, p };
}

export const DETAIL_SQL = `SELECT a.id::text AS id, a.occurred_at::text AS ts, a.actor_type, a.user_id, u.name AS user_name, a.agent_id, a.agent_name,
  a.conversation_id, a.delegation_id, a.run_id, a.trigger, a.source, a.system_type, a.system_id, a.system_name, a.action, a.target,
  a.input, a.output, a.status, a.error, a.duration_ms, a.risk, a.ip, a.truncated, a.attribution,
  (SELECT st.name FROM conversations cv JOIN scheduled_tasks st ON st.id::text = cv.metadata->>'task_id' WHERE cv.id = a.conversation_id) AS task_name
  FROM agent_audit a LEFT JOIN users u ON u.id = a.user_id WHERE a.occurred_at = $2::timestamptz AND a.id = $1::bigint LIMIT 1`;

/** The detail route needs occurred_at (the "ts" of the list) so only the right partition is read. */
export function parseDetailTs(v: unknown): string {
  const s = String(v ?? '');
  if (!/^\d{4}-\d{2}-\d{2}[ T][0-9:.+\-Z]+$/.test(s) || Number.isNaN(new Date(s).getTime())) throw new FilterError('Parameter t (occurred_at uit de lijst) ontbreekt of is ongeldig');
  return s;
}

export interface ListRow { user_id: string | null; error?: string | null; output_preview?: string | null; [k: string]: unknown }

/** Removes the content of a row the viewer may not see. The row itself stays visible. */
export function applyVisibility<T extends Record<string, unknown>>(row: T, mode: Visibility, viewer: Viewer, hiddenTypes: string[] = []): T & { content_hidden: boolean } {
  const ok = canSeeContent(mode, viewer, row.user_id as string | null) && !hiddenTypes.includes(String(row.system_type ?? ''));
  if (ok) return { ...row, content_hidden: false };
  const out: Record<string, unknown> = { ...row, content_hidden: true };
  for (const k of ['input', 'output', 'output_preview', 'error', 'ip']) if (k in out) out[k] = null;
  return out as T & { content_hidden: boolean };
}

export function pageOf<T extends { id: string; ts: string }>(rows: T[], limit: number): { items: T[]; next: string | null } {
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { items, next: more && last ? encodeCursor(last.ts, last.id) : null };
}

/** Legacy audit_logs (login, admin actions): same filters where they exist; metadata falls under the same visibility. */
export function buildLegacySql(f: AuditFilter): { sql: string; params: unknown[] } {
  const w: string[] = []; const p: unknown[] = [];
  const add = (v: unknown): string => { p.push(v); return `$${p.length}`; };
  if (f.from) w.push(`l.created_at >= ${add(f.from)}::timestamptz`);
  if (f.to) w.push(`l.created_at <= ${add(f.to)}::timestamptz`);
  if (f.user) w.push(`l.user_id = ${add(f.user)}::uuid`);
  if (f.action) w.push(`l.action ILIKE ${add(likeEscape(f.action) + '%')}`);
  if (f.q) { const x = add('%' + likeEscape(f.q) + '%'); w.push(`(l.action ILIKE ${x} OR l.resource_type ILIKE ${x} OR l.metadata::text ILIKE ${x})`); }
  if (f.cursor) w.push(`(l.created_at, l.id) < (${add(f.cursor.t)}::timestamptz, ${add(f.cursor.id)}::uuid)`);
  return { sql: `SELECT l.id::text AS id, l.created_at::text AS ts, l.user_id, u.name AS user_name, l.action, l.resource_type, l.resource_id, l.ip_address AS ip, l.metadata
    FROM audit_logs l LEFT JOIN users u ON u.id = l.user_id${w.length ? ' WHERE ' + w.join(' AND ') : ''} ORDER BY l.created_at DESC, l.id DESC LIMIT ${f.limit + 1}`, params: p };
}
export { ACTOR_TYPES };
