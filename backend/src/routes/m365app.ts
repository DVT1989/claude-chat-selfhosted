import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { AppError } from '../middleware/errorHandler';
import { m365appForToken, m365appAuthFor, graphRequest, fetchUrl, driveBase, tokenRoles, AppSettings } from '../services/m365app';

/**
 * Claude inside this container: loopback + per-run token (x-m365app-token). The app secret and Graph token never leave the backend.
 * Only mail of the configured mailbox: /users/<mailbox>/messages... and /mailFolders...; GET, POST and PATCH; no sending, no DELETE.
 */
export const m365appRouter = Router();
const claude = Router();
claude.use(express.json({ limit: '25mb' }));
claude.use(express.raw({ type: (r) => r.method === 'PUT' && !/json/i.test(String(r.headers['content-type'] ?? '')), limit: '25mb' }));
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const who = await m365appForToken(String(req.headers['x-m365app-token'] ?? ''));
    if (!who) throw new AppError(401, 'Token ongeldig of verlopen (alleen toegekende agents krijgen een token)');
    (req as Request & { ma?: typeof who }).ma = who;
    next();
  } catch (err) { next(err); }
});

function methodsFor(s: AppSettings): string[] {
  return s.target === 'drive' ? (s.allowWrite ? ['GET', 'PUT', 'POST', 'PATCH'] : ['GET']) : ['GET', 'POST', 'PATCH'];
}

// GET /m365app/claude/permissions: what this connector allows (no secrets, no Graph token)
claude.get('/permissions', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const who = (req as Request & { ma?: { userId: string; connectorId: string } }).ma!;
    const s = await m365appAuthFor(who.userId, who.connectorId);
    const out: Record<string, unknown> = {
      target: s.target, methods: methodsFor(s), delete: false,
      appRoles: tokenRoles(s.token),
    };
    if (s.target === 'mailbox') Object.assign(out, { mailbox: s.mailbox, allowedPaths: ['/users/<mailbox>/messages', '/users/<mailbox>/mailFolders'], sending: false });
    else {
      Object.assign(out, { siteId: s.siteId || undefined, driveId: s.driveId || undefined, pathPrefix: s.pathPrefix, write: s.allowWrite,
        allowedPaths: [`${s.siteId ? '/sites/<siteId>/drive' : '/drives/<driveId>'}/root:/${s.pathPrefix}[/...][:/children|:/content]`] });
      if (s.siteId) {
        try {
          const r = await graphRequest(s.token, 'GET', `/sites/${encodeURIComponent(s.siteId)}/permissions`);
          if (r.status === 200) {
            const j = JSON.parse(r.body.toString('utf8')) as { value?: { roles?: string[]; grantedToIdentitiesV2?: { application?: { id?: string; displayName?: string } }[] }[] };
            out.siteGrants = (j.value ?? []).map((v) => ({ roles: v.roles, app: v.grantedToIdentitiesV2?.[0]?.application?.displayName }));
          } else out.siteGrants = `niet op te halen (HTTP ${r.status})`;
        } catch { out.siteGrants = 'niet op te halen'; }
      }
    }
    res.json(out);
  } catch (err) { next(err); }
});

const SEND = /\/(sendMail|send|forward|reply|replyAll|createReply|createReplyAll|createForward)(\/|\?|$)/i;

// GET|POST|PATCH /m365app/claude/graph/users/<mailbox>/(messages|mailFolders)... -> https://graph.microsoft.com/v1.0/...
claude.all(/^\/graph(\/.*)?$/, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!['GET', 'POST', 'PATCH', 'PUT'].includes(req.method)) throw new AppError(405, 'Verwijderen kan hier niet');
    const who = (req as Request & { ma?: { userId: string; connectorId: string } }).ma!;
    const full = req.originalUrl.replace(/^\/m365app\/claude\/graph/, '');
    const [rawPath, ...q] = full.split('?');
    const query = q.length ? '?' + q.join('?') : '';
    if (full.length > 4000 || /[\r\n]/.test(full)) throw new AppError(400, 'Ongeldig pad');
    if (/%2e|%2f|%5c|\\|\.\./i.test(rawPath) || rawPath.includes('//')) throw new AppError(400, 'Ongeldig pad');
    const cfg = await m365appAuthFor(who.userId, who.connectorId);
    const { mailbox, token } = cfg;
    if (!methodsFor(cfg).includes(req.method)) throw new AppError(403, cfg.target === 'drive' ? 'Schrijven staat uit in deze koppeling (alleen GET)' : 'Alleen GET, POST en PATCH');
    if (cfg.target === 'drive') {
      if (!/^[\w.~%:@!$&'()*+,;=\/-]+$/.test(rawPath)) throw new AppError(400, 'Ongeldig pad');
      const dm = rawPath.match(/^\/(sites|drives)\/([^/]+)(\/.*)?$/);
      let ref = ''; try { ref = dm ? decodeURIComponent(dm[2]).toLowerCase() : ''; } catch { /* invalid escape */ }
      const want = (dm && dm[1] === 'sites' ? cfg.siteId : cfg.driveId).toLowerCase();
      if (!dm || !want || ref !== want) throw new AppError(403, `Alleen de site/drive van deze koppeling is toegestaan (gebruik ${driveBase(cfg)}/root:/${cfg.pathPrefix}...)`);
      const rm = (dm[3] ?? '').match(dm[1] === 'sites' ? /^\/drive\/root:(\/[^:]+)(:(\/(children|content|createUploadSession))?)?$/ : /^\/root:(\/[^:]+)(:(\/(children|content|createUploadSession))?)?$/);
      if (!rm) throw new AppError(403, `Alleen pad-adressering is toegestaan: ${driveBase(cfg)}/root:/${cfg.pathPrefix}/...:/children of :/content (geen items/{id})`);
      let rel = ''; try { rel = decodeURIComponent(rm[1]).replace(/^\/+/, '').replace(/\/+$/, ''); } catch { throw new AppError(400, 'Ongeldig pad'); }
      if (/[:?#\x00-\x1f]/.test(rel) || rel.split('/').some((x) => x === '..' || x === '.' || x === '')) throw new AppError(400, 'Ongeldig pad');
      const pre = cfg.pathPrefix.toLowerCase(), low = rel.toLowerCase();
      if (low !== pre && !low.startsWith(pre + '/')) throw new AppError(403, `Buiten de toegestane map: alleen ${cfg.pathPrefix}`);
      const suffix = rm[4] ?? '';
      const okWrite = (req.method === 'PUT' && suffix === 'content') || (req.method === 'POST' && (suffix === 'children' || suffix === 'createUploadSession')) || (req.method === 'PATCH' && suffix === '');
      if (req.method !== 'GET' && !okWrite) throw new AppError(403, 'Deze schrijfactie is niet toegestaan');
      const dh: Record<string, string> = { Accept: String(req.headers.accept ?? 'application/json') };
      let dbody: Buffer | undefined;
      if (req.method === 'PUT') { dbody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {})); dh['Content-Type'] = String(req.headers['content-type'] ?? 'application/octet-stream'); }
      else if (req.method !== 'GET') { dbody = Buffer.from(JSON.stringify(req.body ?? {})); dh['Content-Type'] = 'application/json'; }
      let dr: Awaited<ReturnType<typeof graphRequest>> = await graphRequest(token, req.method, rawPath + query, dh, dbody);
      if (req.method === 'GET' && [301, 302, 303, 307, 308].includes(dr.status) && dr.location) {
        dr = await fetchUrl(dr.location);
        if (dr.status === 200) { res.status(200).type(dr.contentType).send(dr.body); return; }
      }
      res.status(dr.status).type(dr.contentType).send(dr.body);
      return;
    }
    const m = rawPath.match(/^\/users\/([^/]+)(\/.*)?$/);
    let boxName = '';
    try { boxName = m ? decodeURIComponent(m[1]).toLowerCase() : ''; } catch { /* invalid escape */ }
    if (!m || boxName !== mailbox.toLowerCase()) throw new AppError(403, `Alleen de mailbox ${mailbox} is toegestaan: /graph/users/${mailbox}/...`);
    const rest = m[2] ?? '';
    if (!/^\/(messages|mailFolders)(\/|$)/.test(rest)) throw new AppError(403, 'Alleen /messages en /mailFolders zijn toegestaan');
    if (!/^[\w.~%:@!$&'()*+,;=\/-]+$/.test(rawPath)) throw new AppError(400, 'Ongeldig pad');
    if (req.method !== 'GET' && SEND.test(rest)) throw new AppError(403, 'Mail versturen, doorsturen of beantwoorden kan hier niet');
    const headers: Record<string, string> = { Accept: String(req.headers.accept ?? 'application/json') };
    for (const h of ['prefer', 'consistencylevel']) if (req.headers[h]) headers[h] = String(req.headers[h]);
    let body: Buffer | undefined;
    if (req.method !== 'GET') { body = Buffer.from(JSON.stringify(req.body ?? {})); headers['Content-Type'] = 'application/json'; }
    const r = await graphRequest(token, req.method, rawPath + query, headers, body);
    res.status(r.status).type(r.contentType).send(r.body);
  } catch (err) { next(err); }
});
claude.use((_req, _res, next) => next(new AppError(404, 'Gebruik /m365app/claude/graph/users/<mailbox>/messages...')));

m365appRouter.use('/claude', claude);
