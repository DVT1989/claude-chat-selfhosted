import { Router, Request, Response } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { query } from '../db';
import { requireAuth, auditLog } from '../middleware/auth';
import { encrypt, decrypt } from '../services/crypto';
import { AppError } from '../middleware/errorHandler';
import { SECRET_LABEL_RE } from '../services/conversationSecrets';

/** Passwords for a conversation (wachtwoord card). Owner of the conversation only. A GET never returns the value. */
export const conversationSecretsRouter = Router();
conversationSecretsRouter.use(requireAuth);

const Body = z.object({ value: z.string().min(1).max(4096) }).strict();

async function ownConv(req: Request): Promise<{ conversationId: string; userId: string }> {
  const userId = req.user!.userId;
  const conversationId = String(req.params.conversationId);
  const r = await query('SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2', [conversationId, userId]).catch(() => null);
  if (!r?.rows.length) throw new AppError(404, 'Gesprek niet gevonden');
  return { conversationId, userId };
}
function labelOf(req: Request): string {
  const label = String(req.params.label ?? '');
  if (!SECRET_LABEL_RE.test(label)) throw new AppError(400, 'Ongeldig label (a-z, 0-9, - en _, max 64)');
  return label;
}
const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: (e?: unknown) => void) => { fn(req, res).catch(next); };

conversationSecretsRouter.get('/:conversationId/secrets', wrap(async (req, res) => {
  const { conversationId } = await ownConv(req);
  const r = await query<{ label: string; updated_at: string }>('SELECT label, updated_at FROM conversation_secrets WHERE conversation_id = $1 ORDER BY label', [conversationId]);
  res.json({ secrets: r.rows.map((x) => ({ label: x.label, status: 'opgeslagen', updated_at: x.updated_at })) });
}));

conversationSecretsRouter.get('/:conversationId/secrets/:label', wrap(async (req, res) => {
  const { conversationId } = await ownConv(req);
  const label = labelOf(req);
  const r = await query<{ updated_at: string }>('SELECT updated_at FROM conversation_secrets WHERE conversation_id = $1 AND label = $2', [conversationId, label]);
  res.json({ label, status: r.rows.length ? 'opgeslagen' : 'leeg', updated_at: r.rows[0]?.updated_at ?? null });
}));

// Reveal: owner only (403 for anyone else), per user rate limit, never cached, label (not value) in the audit log.
const revealLimiter = rateLimit({
  windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `reveal:${req.user?.userId ?? 'anon'}`,
  validate: { keyGeneratorIpFallback: false },
  handler: (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.status(429).json({ error: 'Te vaak getoond. Probeer het over een minuut opnieuw.' }); },
});
conversationSecretsRouter.post('/:conversationId/secrets/:label/reveal', revealLimiter, wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  const userId = req.user!.userId;
  const conversationId = String(req.params.conversationId);
  const label = labelOf(req);
  const c = await query<{ user_id: string }>('SELECT user_id FROM conversations WHERE id = $1', [conversationId]).catch(() => null);
  if (!c?.rows.length) throw new AppError(404, 'Gesprek niet gevonden');
  if (c.rows[0].user_id !== userId) throw new AppError(403, 'Alleen de eigenaar van het gesprek mag dit tonen');
  const r = await query<{ value_enc: string }>('SELECT value_enc FROM conversation_secrets WHERE conversation_id = $1 AND label = $2', [conversationId, label]);
  if (!r.rows.length) throw new AppError(404, 'Geen wachtwoord met dit label');
  await auditLog(userId, 'conversation_secret.reveal', 'conversation', conversationId, req.ip ?? '', { label });
  res.json({ label, value: decrypt(r.rows[0].value_enc) });
}));

conversationSecretsRouter.post('/:conversationId/secrets/:label', wrap(async (req, res) => {
  const { conversationId, userId } = await ownConv(req);
  const label = labelOf(req);
  const { value } = Body.parse(req.body);
  const r = await query(
    `INSERT INTO conversation_secrets (conversation_id, user_id, label, value_enc) VALUES ($1, $2, $3, $4)
     ON CONFLICT (conversation_id, label) DO NOTHING RETURNING id`, [conversationId, userId, label, encrypt(value)]);
  if (!r.rows.length) throw new AppError(409, 'Er is al een wachtwoord met dit label; gebruik PUT om te vervangen');
  await auditLog(userId, 'conversation_secret.create', 'conversation', conversationId, req.ip ?? "", { label });
  res.status(201).json({ label, status: 'opgeslagen' });
}));

conversationSecretsRouter.put('/:conversationId/secrets/:label', wrap(async (req, res) => {
  const { conversationId, userId } = await ownConv(req);
  const label = labelOf(req);
  const { value } = Body.parse(req.body);
  await query(
    `INSERT INTO conversation_secrets (conversation_id, user_id, label, value_enc) VALUES ($1, $2, $3, $4)
     ON CONFLICT (conversation_id, label) DO UPDATE SET value_enc = EXCLUDED.value_enc, user_id = EXCLUDED.user_id, updated_at = NOW()`,
    [conversationId, userId, label, encrypt(value)]);
  await auditLog(userId, 'conversation_secret.put', 'conversation', conversationId, req.ip ?? "", { label });
  res.json({ label, status: 'opgeslagen' });
}));

conversationSecretsRouter.delete('/:conversationId/secrets/:label', wrap(async (req, res) => {
  const { conversationId, userId } = await ownConv(req);
  const label = labelOf(req);
  await query('DELETE FROM conversation_secrets WHERE conversation_id = $1 AND label = $2', [conversationId, label]);
  await auditLog(userId, 'conversation_secret.delete', 'conversation', conversationId, req.ip ?? "", { label });
  res.json({ label, status: 'leeg' });
}));
