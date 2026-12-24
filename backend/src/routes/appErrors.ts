import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { AppError } from '../middleware/errorHandler';
import { requireAuth, requireAdmin, auditLog } from '../middleware/auth';
import { query } from '../db';
import { userForMemoryToken } from '../services/memory';
import * as ae from '../services/appErrors';

/**
 * /app-errors: browser reports (any logged-in user, rate limited), the admin overview, and a loopback route
 * for Builder (memory token) to mark an error as fixed.
 */
export const appErrorsRouter = Router();
const idOk = (v: string): string => { if (!/^[0-9a-f-]{36}$/i.test(v)) throw new AppError(404, 'Niet gevonden'); return v; };
const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

// ── Builder (loopback + memory token) ──
const claude = Router();
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const userId = await userForMemoryToken(String(req.headers['x-memory-token'] ?? ''));
    if (!userId) throw new AppError(401, 'Token ongeldig of verlopen');
    (req as Request & { aeUser?: string }).aeUser = userId;
    next();
  } catch (err) { next(err); }
});
claude.post('/:id/fixed', wrap(async (req, res) => {
  const userId = (req as Request & { aeUser?: string }).aeUser!;
  const role = await query<{ role: string }>('SELECT role FROM users WHERE id = $1', [userId]);
  if (role.rows[0]?.role !== 'admin') throw new AppError(403, 'Alleen beheerders');
  const e = await ae.setStatus(idOk(String(req.params.id)), 'fixed');
  if (!e) throw new AppError(404, 'Fout niet gevonden');
  await auditLog(userId, 'app_error.fixed', 'app_error', e.id, req.ip ?? '', { source: e.source });
  res.json({ ok: true, status: e.status });
}));
appErrorsRouter.use('/claude', claude);

// ── Browser reports ──
const clientLimiter = rateLimit({
  windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `apperr:${req.user?.userId ?? 'anon'}`,
  validate: { keyGeneratorIpFallback: false },
  handler: (_req, res) => { res.status(429).json({ error: 'Te veel meldingen' }); },
});
const clientBody = z.object({
  message: z.string().min(1).max(1000), stack: z.string().max(8000).optional(),
  url: z.string().max(500).optional(), kind: z.enum(['error', 'unhandledrejection', 'boundary']).optional(),
  build: z.string().max(80).optional(),
});

const authed = Router();
authed.use(requireAuth);
authed.post('/client', clientLimiter, wrap(async (req, res) => {
  const b = clientBody.parse(req.body);
  let path = '';
  try { path = new URL(b.url ?? '', 'http://x').pathname; } catch { /* ignore */ }
  // the path only (no query string or hash: may carry tokens); the user agent helps with browser-specific faults
  void ae.reportError('frontend', { message: b.message, stack: b.stack },
    { where: path, kind: b.kind ?? 'error', build: b.build, ua: String(req.headers['user-agent'] ?? '').slice(0, 160) },
    { userId: req.user!.userId, message: b.message });
  res.status(202).json({ ok: true });
}));

// ── Admins ──
authed.get('/', requireAdmin, wrap(async (req, res) => {
  const q = req.query;
  res.json(await ae.listErrors({
    status: typeof q.status === 'string' ? q.status : undefined, source: typeof q.source === 'string' ? q.source : undefined,
    q: typeof q.q === 'string' ? q.q : undefined, limit: Number(q.limit) || 50, offset: Number(q.offset) || 0,
  }));
}));
authed.get('/:id', requireAdmin, wrap(async (req, res) => {
  const e = await ae.getError(idOk(String(req.params.id)));
  if (!e) throw new AppError(404, 'Fout niet gevonden');
  res.json({ error: e });
}));
authed.post('/:id/fix', requireAdmin, wrap(async (req, res) => {
  const r = await ae.fixWithAda(req.user!.userId, idOk(String(req.params.id)));
  await auditLog(req.user!.userId, 'app_error.fix', 'app_error', r.error.id, req.ip ?? '', { delegationId: r.delegationId });
  res.json(r);
}));
for (const [path, status] of [['resolve', 'fixed'], ['ignore', 'ignored'], ['reopen', 'new']] as const) {
  authed.post(`/:id/${path}`, requireAdmin, wrap(async (req, res) => {
    const e = await ae.setStatus(idOk(String(req.params.id)), status);
    if (!e) throw new AppError(404, 'Fout niet gevonden');
    await auditLog(req.user!.userId, `app_error.${path}`, 'app_error', e.id, req.ip ?? '', {});
    res.json({ error: e });
  }));
}
appErrorsRouter.use('/', authed);
