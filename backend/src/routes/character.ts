import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { SOUL_MAX } from '../services/agentCharacter';
import { runStructured } from '../services/claudeCode';
import { getUserCharacter, setUserCharacter, SOUL_SYSTEM, soulPrompt } from '../services/userCharacter';

/** Character of the user's main Claude (tone, emotion, soul) and soul generation for agents and the main Claude. */
export const characterRouter = Router();
characterRouter.use(requireAuth);

const opt = z.string().trim().max(80).nullable();
const putSchema = z.object({ tone: opt, emotion: opt, soul: z.string().trim().max(SOUL_MAX).nullable() }).strict();

characterRouter.get('/me', async (req: Request, res: Response, next: NextFunction) => {
  try { res.json(await getUserCharacter(req.user!.userId)); } catch (err) { next(err); }
});

characterRouter.put('/me', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const b = putSchema.parse(req.body);
    const v = { tone: b.tone || null, emotion: b.emotion || null, soul: b.soul || null };
    await setUserCharacter(req.user!.userId, v);
    res.json(v);
  } catch (err) { next(err); }
});

const busy = new Set<string>();
const genSchema = z.object({
  name: z.string().trim().max(60).default(''),
  description: z.string().max(1000).default(''),
  prompt: z.string().max(20000).default(''),
  tone: z.string().trim().max(80).nullable().optional(),
  emotion: z.string().trim().max(80).nullable().optional(),
  current: z.string().max(SOUL_MAX).nullable().optional(),
  instruction: z.string().trim().max(1000).nullable().optional(),
});

/** Generate a soul from name, description and prompt, or refine the current one with a free instruction. */
characterRouter.post('/generate', async (req: Request, res: Response, next: NextFunction) => {
  const userId = req.user!.userId;
  let mine = false;
  try {
    const b = genSchema.parse(req.body);
    if (b.instruction && !b.current?.trim()) throw new AppError(400, 'Er is nog geen ziel om te verfijnen');
    if (!b.instruction && !b.name && !b.description.trim() && !b.prompt.trim()) throw new AppError(400, 'Vul eerst een naam of beschrijving in');
    if (busy.has(userId)) throw new AppError(429, 'Claude is al bezig met een ziel');
    busy.add(userId); mine = true;
    const schema = { type: 'object', additionalProperties: false, required: ['soul'], properties: { soul: { type: 'string' } } };
    const out = await runStructured<{ soul: string }>(userId, { system: SOUL_SYSTEM, prompt: soulPrompt(b), schema, model: 'sonnet', timeoutMs: 120_000, action: 'soul' });
    const soul = String(out.soul ?? '').trim().slice(0, SOUL_MAX);
    if (!soul) throw new AppError(502, 'Claude gaf geen tekst terug');
    res.json({ soul });
  } catch (err) { next(err); } finally { if (mine) busy.delete(userId); }
});
