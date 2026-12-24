import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { requireAuth, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { startAuthLogin, exchangeOAuthCode, getAuthStatus } from '../services/claudeCode';
import { kickResumes } from '../services/scheduler';
import { accountsOverview, nextSlot, removeAccount, getAccountSwitch, saveAccountSwitch, listAccounts } from '../services/claudeAccounts';

export const claudeAuthRouter = Router();
claudeAuthRouter.use(requireAuth);

// Start OAuth login — generates PKCE URL (no process spawn needed).
// Body { newAccount: true } links an extra Claude subscription instead of (re)linking account 1;
// { slot } links that existing account again (expired login): position and choice stay.
claudeAuthRouter.post('/start', async (req: Request, res: Response, next) => {
  try {
    const { newAccount, slot: reSlot } = z.object({ newAccount: z.boolean().optional(), slot: z.number().int().min(0).optional() }).parse(req.body ?? {});
    if (reSlot !== undefined && reSlot !== 0 && !listAccounts(req.user!.userId).some((a) => a.slot === reSlot)) throw new AppError(404, 'Dit account is niet gekoppeld');
    const slot = reSlot !== undefined ? reSlot : newAccount ? nextSlot(req.user!.userId) : 0;
    const { url } = await startAuthLogin(req.user!.userId, slot);
    if (!url) throw new AppError(500, 'Kon geen authenticatie URL ophalen');
    res.json({ url, slot });
  } catch (err) {
    next(err);
  }
});

// Check current auth status
claudeAuthRouter.get('/status', async (req: Request, res: Response, next) => {
  try {
    const status = await getAuthStatus(req.user!.userId);
    res.json({ status });
  } catch (err) {
    next(err);
  }
});

// All linked Claude subscriptions with their usage and which one the next message uses
claudeAuthRouter.get('/accounts', async (req: Request, res: Response, next) => {
  try {
    res.json({ accounts: await accountsOverview(req.user!.userId) });
  } catch (err) {
    next(err);
  }
});

// Chat account choice: automatic switching (all or chosen accounts) or one fixed account
claudeAuthRouter.get('/switching', async (req: Request, res: Response, next) => {
  try { res.json(await getAccountSwitch(req.user!.userId)); } catch (err) { next(err); }
});

claudeAuthRouter.put('/switching', async (req: Request, res: Response, next) => {
  try {
    const b = z.object({
      auto: z.boolean(),
      order: z.array(z.number().int().min(0).max(20)).max(21),
      excluded: z.array(z.number().int().min(0).max(20)).max(21).default([]),
    }).parse(req.body);
    if (new Set(b.order).size !== b.order.length) throw new AppError(400, 'Volgorde bevat een account dubbel');
    const userId = req.user!.userId;
    // only linked accounts stay in the order; a linked one that is missing goes last
    const linked = listAccounts(userId).map((a) => a.slot);
    const order = [...b.order.filter((s) => linked.includes(s)), ...linked.filter((s) => !b.order.includes(s))];
    // at least one account always takes part: when all are excluded, the first one joins again
    let excluded = [...new Set(b.excluded)].filter((s) => linked.includes(s));
    if (order.length && order.every((s) => excluded.includes(s))) excluded = excluded.filter((s) => s !== order[0]);
    const v = { auto: b.auto, order, excluded };
    await saveAccountSwitch(userId, v);
    kickResumes(userId, 'accountkeuze gewijzigd');
    res.json(v);
  } catch (err) { next(err); }
});

// Exchange the authorization code for OAuth tokens and write credentials
claudeAuthRouter.post('/submit-code', async (req: Request, res: Response, next) => {
  try {
    const { code } = z.object({ code: z.string().min(1).max(2000) }).parse(req.body);
    const userId = req.user!.userId;
    await exchangeOAuthCode(userId, code);
    // a newly linked account joins at the end of the list (sortByOrder puts slots missing from the order last)
    await auditLog(req.user!.userId, 'claude.oauth.grant', 'user', req.user!.userId, req.ip ?? '', {});
    kickResumes(userId, 'account gekoppeld');
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Unlink one subscription (any position, slot 0 included): only its login goes, conversations stay
claudeAuthRouter.delete('/accounts/:slot', async (req: Request, res: Response, next) => {
  try {
    const userId = req.user!.userId;
    const slot = Number(req.params.slot);
    if (!removeAccount(userId, slot)) throw new AppError(404, 'Account niet gevonden');
    // the slot number can be reused by the next account: forget its place in the order
    const sw = await getAccountSwitch(userId);
    await saveAccountSwitch(userId, { ...sw, order: sw.order.filter((s) => s !== slot), excluded: sw.excluded.filter((s) => s !== slot) });
    await auditLog(userId, 'claude.oauth.unlink', 'user', userId, req.ip ?? '', { slot });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Logout of account 1 (older clients): same as unlinking slot 0
claudeAuthRouter.delete('/', async (req: Request, res: Response, next) => {
  try {
    const userId = req.user!.userId;
    removeAccount(userId, 0);
    const sw = await getAccountSwitch(userId);
    await saveAccountSwitch(userId, { ...sw, order: sw.order.filter((s) => s !== 0), excluded: sw.excluded.filter((s) => s !== 0) });
    await auditLog(userId, 'claude.oauth.logout', 'user', userId, req.ip ?? '', {});
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
