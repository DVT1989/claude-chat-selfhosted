import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth, requireAdmin, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { startLogin, finishLogin, status, sendTestMail } from '../services/watchdogGmail';

export const watchdogMailRouter = Router();

const back = (res: Response, ok: boolean, msg: string) =>
  res.redirect(`/settings/beheer?gmail=${ok ? 'ok' : 'error'}&msg=${encodeURIComponent(msg)}`);

// Google sends the browser here without an auth header; the one-time state (bound to the admin who started it) is the proof.
watchdogMailRouter.get('/callback', async (req: Request, res: Response) => {
  const { code, state, error } = req.query as Record<string, string | undefined>;
  if (error) return back(res, false, error === 'access_denied' ? 'Koppelen geannuleerd' : 'Google gaf een fout terug');
  if (!code || !state) return back(res, false, 'Ongeldige terugkeer van Google');
  try {
    const r = await finishLogin(code, state);
    await auditLog(r.userId, 'watchdog.gmail.link', 'setting', '', req.ip ?? '', {});
    back(res, true, 'Gmail gekoppeld voor watchdog-mail');
  } catch (err) {
    back(res, false, (err as Error).message);
  }
});

watchdogMailRouter.use(requireAuth, requireAdmin);

watchdogMailRouter.get('/status', async (_req: Request, res: Response, next: NextFunction) => {
  try { res.json(await status()); } catch (err) { next(err); }
});

watchdogMailRouter.post('/login', (req: Request, res: Response, next: NextFunction) => {
  try { res.json({ url: startLogin(req.user!.userId) }); }
  catch (err) { next(new AppError(400, (err as Error).message)); }
});

watchdogMailRouter.post('/test', async (_req: Request, res: Response, next: NextFunction) => {
  try { res.json(await sendTestMail()); } catch (err) { next(err); }
});
