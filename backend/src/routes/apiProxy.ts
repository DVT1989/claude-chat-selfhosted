import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { AppError } from '../middleware/errorHandler';
import { auditLog } from '../middleware/auth';
import { apiForToken, apiConnFor, apiBase, authParts, buildUrl, isBlocked, rawRequest, saveNotes, NOTES_MAX } from '../services/apiConn';

/** Claude in deze container: loopback + token per run (x-api-token). Het geheim van de API blijft in de backend. */
export const apiProxyRouter = Router();
const claude = Router();
claude.use(express.raw({ type: () => true, limit: '25mb' }));
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const who = await apiForToken(String(req.headers['x-api-token'] ?? ''));
    if (!who) throw new AppError(401, 'Token ongeldig of verlopen (alleen toegekende agents krijgen een token)');
    (req as Request & { ap?: typeof who }).ap = who;
    next();
  } catch (err) { next(err); }
});

const bodyOf = (req: Request): Buffer | undefined => {
  if (Buffer.isBuffer(req.body) && req.body.length) return req.body;
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && Object.keys(req.body).length) return Buffer.from(JSON.stringify(req.body));
  return undefined;
};

// GET/PUT /api-proxy/claude/<naam>/_notes: leernotitie van de koppeling
claude.all(/^\/[^/]+\/_notes\/?$/, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const who = (req as Request & { ap?: { userId: string; connectorId: string } }).ap!;
    const conn = await apiConnFor(who.userId, who.connectorId);
    if (req.method === 'GET') { res.type('text/plain; charset=utf-8').send(conn.notes); return; }
    if (req.method !== 'PUT') throw new AppError(405, 'Gebruik GET of PUT');
    let text = (bodyOf(req) ?? Buffer.alloc(0)).toString('utf8');
    if (String(req.headers['content-type'] ?? '').includes('json')) { try { const j = JSON.parse(text) as { notes?: unknown }; if (typeof j?.notes === 'string') text = j.notes; } catch { /* ruwe tekst */ } }
    text = text.replace(/\0/g, '').trim();
    if (text.length > NOTES_MAX) throw new AppError(413, `Notitie te lang (${text.length} tekens, maximaal ${NOTES_MAX}). Maak hem korter en probeer opnieuw.`);
    await saveNotes(who.userId, who.connectorId, text);
    await auditLog(who.userId, 'connector.notes', 'connector', who.connectorId, '', { via: 'claude', length: text.length });
    res.json({ ok: true, length: text.length });
  } catch (err) { next(err); }
});

// ANY /api-proxy/claude/<naam>/<pad> -> {basis-URL}/<pad>
claude.all(/^\/([^/]+)\/(.*)$/, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const who = (req as Request & { ap?: { userId: string; connectorId: string } }).ap!;
    const sub = String((req.params as unknown as string[])[1] ?? '');
    const method = req.method.toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new AppError(405, 'Methode niet toegestaan');
    const conn = await apiConnFor(who.userId, who.connectorId);
    const cfg = conn.config;
    const base = apiBase(cfg);
    if (!base) throw new AppError(400, 'Basis-URL van de koppeling is ongeldig');
    if (method !== 'GET' && cfg.access !== 'readwrite') throw new AppError(403, 'Deze koppeling is alleen-lezen: alleen GET is toegestaan');
    if (isBlocked(cfg.blocked, method, sub)) throw new AppError(403, 'Deze methode of dit pad is geblokkeerd in de koppeling');
    const a = await authParts(cfg, conn.credentials);
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    const url = buildUrl(base, sub, qs, a.query?.[0]);
    if (a.query) url.searchParams.set(a.query[0], a.query[1]);
    const payload = method === 'GET' ? undefined : bodyOf(req);
    const ct = String(req.headers['content-type'] ?? '');
    const r = await rawRequest(url, method, {
      // curl sends */* by default; ask JSON first (Laravel APIs like Snipe-IT otherwise answer with HTML)
      Accept: (() => { const ac = String(req.headers.accept ?? '').trim(); return !ac || ac === '*/*' ? 'application/json, */*;q=0.8' : ac; })(), ...(ct && payload ? { 'Content-Type': ct } : {}), ...a.headers,
    }, payload, cfg.allow_self_signed === true);
    const rct = r.headers['content-type'];
    if (r.headers.location) res.setHeader('x-upstream-location', String(r.headers.location));
    res.status(r.status).type(typeof rct === 'string' ? rct : 'application/octet-stream').send(r.body);
  } catch (err) { next(err); }
});
claude.use((_req, _res, next) => next(new AppError(404, 'Gebruik /api-proxy/claude/<naam>/<pad>')));

apiProxyRouter.use('/claude', claude);
