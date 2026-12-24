import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { AppError } from '../middleware/errorHandler';
import { agenthubForToken, agenthubAuthFor, hubRequest } from '../services/agenthub';

/** Claude inside this container: loopback + per-run token (x-agenthub-token). The agent token never leaves the backend. */
export const agenthubRouter = Router();
const claude = Router();
claude.use(express.json({ limit: '25mb' }));
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const who = await agenthubForToken(String(req.headers['x-agenthub-token'] ?? ''));
    if (!who) throw new AppError(401, 'Token ongeldig of verlopen (alleen toegekende agents krijgen een token)');
    (req as Request & { sh?: typeof who }).sh = who;
    next();
  } catch (err) { next(err); }
});

// GET|POST /agenthub/claude/agent/... -> <hub>/api/v1/agent/... (alleen het agent-deel van de API)
claude.all(/^\/agent(\/.*)?$/, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!['GET', 'POST'].includes(req.method)) throw new AppError(405, 'Alleen GET en POST');
    const who = (req as Request & { sh?: { userId: string; connectorId: string } }).sh!;
    const path = req.originalUrl.replace(/^\/agenthub\/claude/, '');
    if (!/^\/agent(\/[\w.~%:@!$&'()*+,;=-]+)*(\?[\w.~%:@!$&'()*+,;=\/?-]*)?$/.test(path) || path.includes('..')) throw new AppError(400, 'Ongeldig pad');
    const { config, token } = await agenthubAuthFor(who.userId, who.connectorId);
    const headers: Record<string, string> = {};
    const idem = req.headers['idempotency-key'];
    if (idem) headers['Idempotency-Key'] = String(idem);
    let body: Buffer | undefined;
    if (req.method === 'POST') { body = Buffer.from(JSON.stringify(req.body ?? {})); headers['Content-Type'] = 'application/json'; }
    const r = await hubRequest(config, token, req.method, path, headers, body);
    if (r.retryAfter) res.setHeader('Retry-After', r.retryAfter);
    res.status(r.status).type(r.contentType).send(r.body);
  } catch (err) { next(err); }
});
claude.use((_req, _res, next) => next(new AppError(404, 'Gebruik GET of POST /agenthub/claude/agent/...')));

agenthubRouter.use('/claude', claude);
