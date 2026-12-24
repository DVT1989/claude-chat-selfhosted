import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { query, withTransaction } from '../db';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { isAdminRole } from '../roles';
import { SYSTEM_TYPES, ACTOR_TYPES, STATUSES } from '../services/agentAuditTypes';
import {
  parseFilter, buildListSql, buildCountSql, COUNT_CAP, buildLegacySql, DETAIL_SQL, applyVisibility, pageOf, visibilityMode, FilterError, RISKS, typeList, parseDetailTs,
  SEARCH_TIMEOUT_MS, LIST_TIMEOUT_MS,
} from '../services/agentAuditApi';

/**
 * GET /audit: read-only overview of the audit log for every logged-in user (what AI agents and users did in external
 * systems). Rows are visible to everyone; the content (input, output, error) follows AUDIT_CONTENT_VISIBILITY
 * (all | own | admin, default all). There are no write routes: the log is only filled by the backend itself.
 */
export const auditApiRouter = Router();
auditApiRouter.use(requireAuth);
auditApiRouter.use(rateLimit({
  windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `audit:${req.user?.userId ?? 'anon'}`,
  validate: { keyGeneratorIpFallback: false },
  handler: (_req, res) => { res.status(429).json({ error: 'Te veel verzoeken voor het auditlog. Probeer het over een minuut opnieuw.' }); },
}));
auditApiRouter.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch((e) => next(e instanceof FilterError ? new AppError(400, e.message) : e));
};
const viewer = (req: Request) => ({ userId: req.user!.userId, isAdmin: isAdminRole(req.user!.role) });
const mode = () => visibilityMode(process.env.AUDIT_CONTENT_VISIBILITY);
const disabled = () => typeList(process.env.AUDIT_DISABLED_TYPES);
const hidden = () => typeList(process.env.AUDIT_HIDDEN_CONTENT_TYPES);

/** Runs one read query with a statement_timeout (5 s for a search, 10 s otherwise); a timeout becomes a clear 503. */
async function timed(sql: string, params: unknown[], ms: number) {
  try {
    return await withTransaction(async (c) => {
      await c.query(`SET LOCAL statement_timeout = ${Math.floor(ms)}`);
      return c.query(sql, params);
    });
  } catch (e) {
    if ((e as { code?: string })?.code === '57014') throw new AppError(503, 'De zoekopdracht duurde te lang. Verklein de periode of verfijn de filters.');
    throw e;
  }
}

auditApiRouter.get('/meta', wrap(async (req, res) => {
  const v = viewer(req);
  const users = await query<{ id: string; name: string }>('SELECT id, name FROM users WHERE is_active = TRUE ORDER BY name').catch(() => ({ rows: [] as { id: string; name: string }[] }));
  const agents = await query<{ agent_id: string | null; agent_name: string }>(
    `SELECT DISTINCT agent_id, agent_name FROM agent_audit WHERE agent_name IS NOT NULL AND occurred_at > NOW() - INTERVAL '90 days' ORDER BY agent_name LIMIT 200`).catch(() => ({ rows: [] as { agent_id: string | null; agent_name: string }[] }));
  res.json({
    visibility: mode(), isAdmin: v.isAdmin, systemTypes: SYSTEM_TYPES, actorTypes: ACTOR_TYPES, statuses: STATUSES, risks: RISKS,
    disabledTypes: disabled(), hiddenContentTypes: hidden(), retentionDays: Number(process.env.AUDIT_RETENTION_DAYS) || 365,
    users: users.rows, agents: agents.rows,
  });
}));

auditApiRouter.get('/', wrap(async (req, res) => {
  const f = parseFilter(req.query as Record<string, unknown>);
  const v = viewer(req); const m = mode(); const h = hidden();
  const { sql, params } = buildListSql(f, { mode: m, viewer: v, hiddenTypes: h });
  const r = await timed(sql, params, f.q ? SEARCH_TIMEOUT_MS : LIST_TIMEOUT_MS);
  const page = pageOf(r.rows as { id: string; ts: string }[], f.limit);
  res.json({ items: page.items.map((row) => applyVisibility(row as Record<string, unknown>, m, v, h)), next: page.next, visibility: m });
}));

auditApiRouter.get('/count', wrap(async (req, res) => {
  const f = parseFilter(req.query as Record<string, unknown>);
  const { sql, params } = buildCountSql(f, { mode: mode(), viewer: viewer(req), hiddenTypes: hidden() });
  const r = await timed(sql, params, f.q ? SEARCH_TIMEOUT_MS : LIST_TIMEOUT_MS);
  const n = Number((r.rows[0] as { n: number } | undefined)?.n ?? 0);
  res.json({ count: Math.min(n, COUNT_CAP), capped: n > COUNT_CAP });
}));

// Management and login lines (audit_logs): admin and owner only.
auditApiRouter.get('/legacy', requireAdmin, wrap(async (req, res) => {
  const f = parseFilter(req.query as Record<string, unknown>);
  const { sql, params } = buildLegacySql(f);
  const r = await timed(sql, params, f.q ? SEARCH_TIMEOUT_MS : LIST_TIMEOUT_MS);
  const page = pageOf(r.rows as { id: string; ts: string }[], f.limit);
  res.json({ items: page.items, next: page.next });
}));

auditApiRouter.get('/detail/:id', wrap(async (req, res) => {
  const id = String(req.params.id);
  if (!/^\d{1,19}$/.test(id)) throw new AppError(404, 'Niet gevonden');
  const t = parseDetailTs(req.query.t);
  const r = await timed(DETAIL_SQL, [id, t], LIST_TIMEOUT_MS);
  if (!r.rows.length) throw new AppError(404, 'Niet gevonden');
  res.json({ item: applyVisibility(r.rows[0] as Record<string, unknown>, mode(), viewer(req), hidden()), visibility: mode() });
}));
