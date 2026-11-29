import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { startGmailLogin, finishGmailLogin, googleMailClient } from '../services/gmailOauth';

/** /gmail/oauth: "Inloggen met Google" for a private Gmail mailbox. Mounted before the /gmail IMAP proxy. */
export const gmailOauthRouter = Router();

const back = (res: Response, ok: boolean, msg: string) =>
  res.redirect(`/settings/m365?gmail=${ok ? 'ok' : 'error'}&msg=${encodeURIComponent(msg)}`);

// Google sends the browser here. No auth header is possible, so the one-time state (bound to the user) is the proof.
gmailOauthRouter.get('/callback', async (req: Request, res: Response) => {
  const { code, state, error } = req.query as Record<string, string | undefined>;
  if (error) return back(res, false, error === 'access_denied' ? 'Inloggen geannuleerd' : error);
  if (!code || !state) return back(res, false, 'Ongeldige terugkeer van Google');
  try {
    const r = await finishGmailLogin(code, state);
    await auditLog(r.userId, r.created ? 'connector.create' : 'connector.gmail.login', 'connector', r.connectorId, req.ip ?? '', { type: 'gmail', auth: 'oauth', email: r.email });
    back(res, true, `Gmail gekoppeld: ${r.email}`);
  } catch (err) {
    back(res, false, (err as Error).message);
  }
});

gmailOauthRouter.use(requireAuth);

gmailOauthRouter.get('/status', (_req: Request, res: Response) => { res.json({ configured: !!googleMailClient() }); });

gmailOauthRouter.post('/start', (req: Request, res: Response, next: NextFunction) => {
  try {
    const b = z.object({ connectorId: z.string().uuid().optional() }).parse(req.body ?? {});
    res.json({ url: startGmailLogin(req.user!.userId, b.connectorId) });
  } catch (err) { next(err instanceof z.ZodError ? err : new AppError(400, (err as Error).message)); }
});
