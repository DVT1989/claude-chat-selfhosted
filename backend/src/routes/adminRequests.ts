import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { userForMemoryToken } from '../services/memory';
import { scopeForProjectToken } from '../services/sharedProjects';
import { createRequest, listRequests, decideRequest, completeRequest } from '../services/adminRequests';

/** Verzoeken aan admins: Claude (loopback + memory token) dient in, admins beslissen via de app. */
export const adminRequestsRouter = Router();

const createSchema = z.object({
  title: z.string().min(1).max(200), reason: z.string().min(1).max(4000),
  command: z.string().max(4000).nullish(), conversationId: z.string().max(60).nullish(),
  kind: z.enum(['general', 'admin_run']).optional(), messageId: z.string().max(60).nullish(),
}).strict();
const doneSchema = z.object({ ok: z.boolean(), result: z.string().max(4000).default('') }).strict();
const idOk = (id: string) => { if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(400, 'Ongeldig id'); return id; };

const claude = Router();
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const tok = String(req.headers['x-memory-token'] ?? '');
    const userId = (await userForMemoryToken(tok)) ?? (await scopeForProjectToken(tok))?.userId ?? null;
    if (!userId) throw new AppError(401, 'Token ongeldig of verlopen');
    (req as Request & { arUser?: string }).arUser = userId;
    next();
  } catch (err) { next(err); }
});
const who = (req: Request) => (req as Request & { arUser?: string }).arUser!;
claude.post('/', async (req, res, next) => {
  try {
    const b = createSchema.parse(req.body);
    const r = await createRequest(who(req), b.conversationId ?? null, b);
    res.status(201).json({ id: r.id, status: r.status, message: 'Verzoek verstuurd naar alle admins; de eerste beslissing telt.' });
  } catch (e) { next(e); }
});
claude.get('/', async (req, res, next) => {
  try { res.json({ requests: await listRequests({ userId: who(req) }) }); } catch (e) { next(e); }
});
adminRequestsRouter.use('/claude', claude);

const app = Router();
app.use(requireAuth);
app.get('/mine', async (req, res, next) => {
  try { res.json({ requests: await listRequests({ userId: req.user!.userId }) }); } catch (e) { next(e); }
});
app.get('/', requireAdmin, async (req, res, next) => {
  try { res.json({ requests: await listRequests({ open: req.query.open === '1' }) }); } catch (e) { next(e); }
});
app.post('/:id/approve', requireAdmin, async (req, res, next) => {
  try { res.json(await decideRequest(idOk(String(req.params.id)), req.user!.userId, true, req.ip ?? '')); } catch (e) { next(e); }
});
app.post('/:id/reject', requireAdmin, async (req, res, next) => {
  try { res.json(await decideRequest(idOk(String(req.params.id)), req.user!.userId, false, req.ip ?? '')); } catch (e) { next(e); }
});
app.post('/:id/done', requireAdmin, async (req, res, next) => {
  try { const b = doneSchema.parse(req.body); res.json(await completeRequest(idOk(String(req.params.id)), req.user!.userId, b.ok, b.result, req.ip ?? '')); } catch (e) { next(e); }
});
adminRequestsRouter.use('/', app);
