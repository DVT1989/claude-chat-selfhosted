import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { startNinjaLogin, finishNinjaLogin, ninjaOauthClient } from '../services/ninjaoneOauth';

/** /ninjaone/oauth: "Inloggen met NinjaOne" (user-bound token). Mounted before the /ninjaone Claude proxy. */
export const ninjaoneOauthRouter = Router();

const back = (res: Response, ok: boolean, msg: string) =>
  res.redirect(`/settings/connectors?ninjaone=${ok ? 'ok' : 'error'}&msg=${encodeURIComponent(msg)}`);

// NinjaOne sends the browser here: no auth header possible, the one-time state (bound to the user) is the proof.
ninjaoneOauthRouter.get('/callback', async (req: Request, res: Response) => {
  const { code, state, error, error_description } = req.query as Record<string, string | undefined>;
  if (error) return back(res, false, error === 'access_denied' ? 'Inloggen geannuleerd' : (error_description || error));
  if (!code || !state) return back(res, false, 'Ongeldige terugkeer van NinjaOne');
  try {
    const r = await finishNinjaLogin(code, state);
    await auditLog(r.userId, r.created ? 'connector.create' : 'connector.ninjaone.login', 'connector', r.connectorId, req.ip ?? '', { type: 'ninjaone', auth: 'oauth' });
    back(res, true, 'NinjaOne gekoppeld op je eigen naam');
  } catch (err) { back(res, false, (err as Error).message); }
});

ninjaoneOauthRouter.use(requireAuth);
ninjaoneOauthRouter.get('/status', (_req: Request, res: Response) => { res.json({ configured: !!ninjaOauthClient() }); });
ninjaoneOauthRouter.post('/start', (req: Request, res: Response, next: NextFunction) => {
  try {
    const b = z.object({ connectorId: z.string().uuid().optional() }).parse(req.body ?? {});
    res.json({ url: startNinjaLogin(req.user!.userId, b.connectorId) });
  } catch (err) { next(err instanceof z.ZodError ? err : new AppError(400, (err as Error).message)); }
});
