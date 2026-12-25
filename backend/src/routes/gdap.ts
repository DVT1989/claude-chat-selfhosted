import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { requireAuth } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import {
  startGdapLogin, gdapLoginStatus, gdapForToken, listCustomers, resolveTenant, readUsers, readUser, readGroups, readGroupMembers, readLicenses,
  createProposal, getProposal, publicProposal, approveProposal, rejectProposal, GDAP_ACTIONS, GdapAction,
} from '../services/gdap';

/** GDAP helpdesk. /claude = loopback proxy for Claude (read + propose only); the rest is for the settings page and the approve buttons. */
export const gdapRouter = Router();

type Who = { userId: string; connectorId: string; conversationId: string | null };
const claude = Router();
claude.use(express.json({ limit: '100kb' }));
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const who = await gdapForToken(String(req.headers['x-gdap-token'] ?? ''));
    if (!who) throw new AppError(401, 'Token ongeldig of verlopen (alleen de eigenaar en agent Mailer krijgen een token)');
    (req as Request & { gd?: Who }).gd = who;
    next();
  } catch (err) { next(err); }
});
const wrap = (h: (req: Request, res: Response, w: Who) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
  h(req, res, (req as Request & { gd?: Who }).gd!).then((r) => { if (r !== undefined) res.json(r); }).catch(next);
};
const arg = (req: Request, k: string): string => String((req.method === 'GET' ? req.query[k] : (req.body ?? {})[k]) ?? '');

// Read (free). One tenant per call: tenantId = GUID, domain or company name from /customers.
claude.get('/customers', wrap(async (_r, _s, w) => ({ customers: await listCustomers(w.connectorId) })));
claude.get('/users', wrap(async (req, _s, w) => ({ users: await readUsers(w.connectorId, (await resolveTenant(w.connectorId, arg(req, 'tenant'))).tenantId, arg(req, 'search'), Number(arg(req, 'top')) || 50) })));
claude.get('/user', wrap(async (req, _s, w) => readUser(w.connectorId, (await resolveTenant(w.connectorId, arg(req, 'tenant'))).tenantId, arg(req, 'user'))));
claude.get('/groups', wrap(async (req, _s, w) => ({ groups: await readGroups(w.connectorId, (await resolveTenant(w.connectorId, arg(req, 'tenant'))).tenantId, arg(req, 'search')) })));
claude.get('/group-members', wrap(async (req, _s, w) => ({ members: await readGroupMembers(w.connectorId, (await resolveTenant(w.connectorId, arg(req, 'tenant'))).tenantId, arg(req, 'group')) })));
claude.get('/licenses', wrap(async (req, _s, w) => ({ licenses: await readLicenses(w.connectorId, (await resolveTenant(w.connectorId, arg(req, 'tenant'))).tenantId) })));
claude.get('/proposal', wrap(async (req, _s, w) => publicProposal(await getProposal(arg(req, 'id'), w.userId))));

// Change = proposal only. Nothing happens until the owner presses approve.
claude.post('/propose', wrap(async (req, _s, w) => {
  const action = arg(req, 'action') as GdapAction;
  if (!GDAP_ACTIONS.includes(action)) throw new AppError(400, `action moet een van ${GDAP_ACTIONS.join(', ')} zijn`);
  const tenant = await resolveTenant(w.connectorId, arg(req, 'tenant'));
  const p = await createProposal({ userId: w.userId, connectorId: w.connectorId, conversationId: w.conversationId }, tenant, action, req.body ?? {});
  const pub = publicProposal(p);
  return { ...pub, note: 'Voorstel staat klaar. Zet het kaartblok hieronder letterlijk in je antwoord; de gebruiker keurt goed of af.', block: '```gdap-voorstel\n' + JSON.stringify({ id: pub.id }) + '\n```' };
}));
claude.use((_req, _res, next) => next(new AppError(404, 'Onbekend pad: gebruik /customers, /users, /user, /groups, /group-members, /licenses, /propose of /proposal')));
gdapRouter.use('/claude', claude);

// ---- app (logged-in user)
const app = Router();
app.use(requireAuth);
app.use(express.json({ limit: '10kb' }));
app.post('/login', async (req, res, next) => { try { res.json(await startGdapLogin(req.user!.userId)); } catch (e) { next(e); } });
app.get('/login', (req, res) => {
  const s = gdapLoginStatus(req.user!.userId);
  res.json(s ? { status: s.status, message: s.message ?? null, account: s.account ?? null } : { status: 'none' });
});
app.get('/proposals/:id', async (req, res, next) => { try { res.json(publicProposal(await getProposal(req.params.id, req.user!.userId))); } catch (e) { next(e); } });
app.post('/proposals/:id/approve', async (req, res, next) => { try { res.json(await approveProposal(req.params.id, req.user!.userId, req.ip ?? '')); } catch (e) { next(e); } });
app.post('/proposals/:id/reject', async (req, res, next) => { try { res.json(await rejectProposal(req.params.id, req.user!.userId, req.ip ?? '')); } catch (e) { next(e); } });
gdapRouter.use(app);
