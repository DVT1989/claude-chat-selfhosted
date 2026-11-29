import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import * as sr from '../services/sessionReset';

export const sessionResetRouter = Router();
sessionResetRouter.use(requireAuth);

const cat = z.object({ enabled: z.boolean(), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) });
const cfgSchema = z.object({ chats: cat, admin: cat, tasks: cat });

const isAdmin = (req: Request) => req.user!.role === 'admin';

sessionResetRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { config, last, results } = await sr.getConfig(userId);
    const counts: Record<string, number> = {};
    const running: Record<string, boolean> = {};
    for (const c of sr.CATEGORIES) {
      if (c === 'admin' && !isAdmin(req)) continue;
      counts[c] = (await sr.candidates(userId, c)).length;
      running[c] = sr.isRunning(userId, c);
    }
    res.json({ config, last, results, counts, running, admin: isAdmin(req) });
  } catch (err) { next(err); }
});

sessionResetRouter.put('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = cfgSchema.parse(req.body);
    if (!isAdmin(req)) body.admin.enabled = false;
    await sr.saveConfig(req.user!.userId, body);
    await auditLog(req.user!.userId, 'session_reset.config', 'user', req.user!.userId, req.ip ?? '');
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Reset a category now (memory first, then the session); runs in the background
sessionResetRouter.post('/run', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { category } = z.object({ category: z.enum(['chats', 'admin', 'tasks']) }).parse(req.body);
    if (category === 'admin' && !isAdmin(req)) throw new AppError(403, 'Alleen voor beheerders');
    const userId = req.user!.userId;
    if (sr.isRunning(userId, category)) { res.status(409).json({ error: 'Deze reset loopt al' }); return; }
    await auditLog(userId, 'session_reset.run', 'user', userId, req.ip ?? '', { category });
    void sr.runCategory(userId, category).catch((e) => console.error('[sessionReset] manual run failed:', (e as Error).message));
    res.status(202).json({ started: true });
  } catch (err) { next(err); }
});

// One conversation (admin chat, a task or any chat)
sessionResetRouter.post('/conversation/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(400, 'Ongeldig id');
    res.json({ outcome: await sr.resetConversation(req.user!.userId, id) });
  } catch (err) { next(err); }
});
