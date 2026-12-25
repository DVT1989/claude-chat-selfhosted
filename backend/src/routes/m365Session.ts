// 2026-12-18 — aangepast door Claude (Opus 5.5) in opdracht van Sam de Vries: NAS-variant met apparaatcode-login.
import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { z } from 'zod';
import { requireAuth, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { graphRequest, fetchUrl } from '../services/m365app';
import { startSessionLogin, sessionLoginStatus, getSession, removeSession, sessionAccessToken, sessionForToken } from '../services/m365Session';
import { query } from '../db';

/**
 * "Inloggen met 365" per gesprek. /claude = loopback proxy for Claude (per-run token, bound to one conversation);
 * the rest is for the card in the chat (logged-in owner of the conversation).
 */
export const m365SessionRouter = Router();

type Who = { userId: string; conversationId: string };
const claude = Router();
claude.use(express.json({ limit: '25mb' }));
claude.use(express.raw({ type: (r) => r.method === 'PUT' && !/json/i.test(String(r.headers['content-type'] ?? '')), limit: '25mb' }));
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const who = await sessionForToken(String(req.headers['x-m365session-token'] ?? ''));
    if (!who) throw new AppError(401, 'Token ongeldig of verlopen, of dit gesprek heeft geen Microsoft-login (bied een ```m365login-blok aan)');
    (req as Request & { ms?: Who }).ms = who;
    next();
  } catch (err) { next(err); }
});

claude.get('/whoami', async (req: Request, res: Response, next: NextFunction) => {
  try { res.json(await getSession((req as Request & { ms?: Who }).ms!.conversationId)); } catch (e) { next(e); }
});

// GET|POST|PATCH|PUT /m365session/claude/graph/<path> -> https://graph.microsoft.com/v1.0/<path>, with the token of this conversation
claude.all(/^\/graph(\/.*)?$/, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!['GET', 'POST', 'PATCH', 'PUT'].includes(req.method)) throw new AppError(405, 'Verwijderen kan hier niet');
    const who = (req as Request & { ms?: Who }).ms!;
    const full = req.originalUrl.replace(/^\/m365session\/claude\/graph/, '');
    const [rawPath, ...q] = full.split('?');
    const qs = q.length ? '?' + q.join('?') : '';
    if (full.length > 4000 || /[\r\n]/.test(full)) throw new AppError(400, 'Ongeldig pad');
    if (!rawPath.startsWith('/') || /%2e|%2f|%5c|\\|\.\./i.test(rawPath) || rawPath.includes('//')) throw new AppError(400, 'Ongeldig pad');
    if (!/^[\w.~%:@!$&'()*+,;=\/-]+$/.test(rawPath)) throw new AppError(400, 'Ongeldig pad');
    if (/\$batch/i.test(rawPath)) throw new AppError(403, '$batch kan hier niet');
    const token = await sessionAccessToken(who.conversationId).catch((e) => { throw new AppError(401, (e as Error).message); });
    const headers: Record<string, string> = { Accept: String(req.headers.accept ?? 'application/json') };
    for (const h of ['prefer', 'consistencylevel']) if (req.headers[h]) headers[h] = String(req.headers[h]);
    let body: Buffer | undefined;
    if (req.method === 'PUT') { body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {})); headers['Content-Type'] = String(req.headers['content-type'] ?? 'application/octet-stream'); }
    else if (req.method !== 'GET') { body = Buffer.from(JSON.stringify(req.body ?? {})); headers['Content-Type'] = 'application/json'; }
    let r: Awaited<ReturnType<typeof graphRequest>> = await graphRequest(token, req.method, rawPath + qs, headers, body);
    if (req.method === 'GET' && [301, 302, 303, 307, 308].includes(r.status) && r.location) {
      const d = await fetchUrl(r.location);
      if (d.status === 200) r = d;
    }
    if (req.method !== 'GET') void auditLog(who.userId, 'm365session.write', 'conversation', who.conversationId, '', { method: req.method, path: rawPath.slice(0, 200), status: r.status });
    res.status(r.status).type(r.contentType).send(r.body);
  } catch (err) { next(err); }
});
claude.use((_req, _res, next) => next(new AppError(404, 'Gebruik /m365session/claude/graph/<graph-pad> of /whoami')));
m365SessionRouter.use('/claude', claude);

// ---- app (logged-in owner of the conversation)
const app = Router();
app.use(requireAuth);
app.use(express.json({ limit: '10kb' }));
const owns = async (userId: string, id: string) => {
  if (!z.string().uuid().safeParse(id).success) throw new AppError(400, 'Ongeldig gesprek');
  const r = await query('SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2', [id, userId]);
  if (!r.rows.length) throw new AppError(404, 'Gesprek niet gevonden');
};
app.post('/start', async (req, res, next) => {
  try {
    const { conversationId, tenant } = z.object({ conversationId: z.string().uuid(), tenant: z.string().max(253).optional() }).parse(req.body ?? {});
    await owns(req.user!.userId, conversationId);
    let login: Awaited<ReturnType<typeof startSessionLogin>>;
    try { login = await startSessionLogin(req.user!.userId, conversationId, tenant); } catch (e) { throw new AppError(400, (e as Error).message); }
    res.set('Cache-Control', 'no-store').json({ code: login.userCode, url: login.verificationUri, expiresAt: login.expiresAt });
  } catch (e) { next(e); }
});
app.get('/:id', async (req, res, next) => {
  try {
    await owns(req.user!.userId, req.params.id);
    const s = await getSession(req.params.id);
    const p = sessionLoginStatus(req.params.id);
    const pend = p && !s ? { pending: { status: p.status, message: p.message ?? null, code: p.login.userCode, url: p.login.verificationUri, expiresAt: p.login.expiresAt } } : {};
    res.set('Cache-Control', 'no-store').json(s ? { connected: true, ...s } : { connected: false, ...pend });
  } catch (e) { next(e); }
});
app.delete('/:id', async (req, res, next) => {
  try {
    await owns(req.user!.userId, req.params.id);
    const ok = await removeSession(req.user!.userId, req.params.id);
    if (ok) await auditLog(req.user!.userId, 'm365session.logout', 'conversation', req.params.id, req.ip ?? '', {});
    res.json({ ok });
  } catch (e) { next(e); }
});
m365SessionRouter.use(app);
