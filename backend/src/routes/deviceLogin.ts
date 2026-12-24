import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { dlStatus } from '../services/deviceLoginRegistry';

export const deviceLoginRouter = Router();
deviceLoginRouter.use(requireAuth);

/** Outcome of a backend-polled device-code login: { status: 'wacht' | 'ingelogd' | 'mislukt' | 'onbekend' } (only status, never tokens). */
deviceLoginRouter.get('/status', (req, res) => {
  const code = String(req.query.code ?? '');
  if (!/^[A-Za-z0-9-]{4,12}$/.test(code)) { res.json({ status: 'onbekend' }); return; }
  res.json({ status: dlStatus(code) ?? 'onbekend' });
});
