// Gemaakt op 2026-12-18 door Builder (Claude Sonnet 5.5) in opdracht van Sam; eigenaar: Sam.
// /skills/claude: eigen skills beheren vanuit de chat of een agent (loopback + x-memory-token, zoals routes/memory.ts).
import { Router, Request, Response, NextFunction } from 'express';
import { existsSync, lstatSync, readFileSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { query } from '../db';
import { userForMemoryToken } from '../services/memory';
import { runTokenInfo } from '../services/delegations';
import { getUserHomeDir } from '../services/claudeCode';
import { listOwnSkills, prepareSkill, saveOwnSkill, deleteOwnSkill, isValidSkillName, slugify, MAX_SKILL_BYTES } from '../services/userSkills';
import { record } from '../services/agentAudit';

export const skillsClaudeRouter = Router();
const MANIFEST = '/shared-skills/MANIFEST.json';
const MAX_OWN = 100;

skillsClaudeRouter.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const userId = await userForMemoryToken(String(req.headers['x-memory-token'] ?? ''));
    if (!userId) throw new AppError(401, 'Token ongeldig of verlopen');
    (req as Request & { skillUser?: string }).skillUser = userId;
    next();
  } catch (err) { next(err); }
});
const uid = (req: Request) => (req as Request & { skillUser?: string }).skillUser!;

/** Names of NAS-synced shared skills (read-only for bots). */
function manifestNames(): Set<string> {
  try {
    const m = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { skills?: Array<{ name?: string }> };
    return new Set((m.skills ?? []).map((s) => String(s.name ?? '')).filter(Boolean));
  } catch { return new Set(); }
}

/** Why this name may not be written by a bot (shared, NAS-synced or built-in skill), or null. */
function protectedReason(home: string, name: string): string | null {
  if (manifestNames().has(name)) return 'gedeelde skill';
  const dir = join(home, '.claude', 'skills', name);
  try {
    if (lstatSync(dir).isSymbolicLink()) return 'gedeelde skill';
    if (existsSync(join(dir, '.shared-copy'))) return 'gedeelde skill';
    if (existsSync(join(dir, '.builtin'))) return 'ingebouwde skill';
  } catch { /* not there yet */ }
  return null;
}

/** Who is acting: the agent of the calling run (x-run-token -> conversation metadata), or null in the main chat. */
async function actor(req: Request, userId: string) {
  const run = await runTokenInfo(String(req.headers['x-run-token'] ?? '')).catch(() => null);
  const conversationId = run && run.userId === userId ? run.conversationId : null;
  let agentId: string | null = null, agentName: string | null = null, trigger = 'chat';
  if (conversationId) {
    const m = ((await query('SELECT metadata FROM conversations WHERE id = $1 AND user_id = $2', [conversationId, userId])).rows[0]?.metadata ?? {}) as Record<string, unknown>;
    const id = [m.delegated_agent_id, m.agent_id, m.telegram_agent_bot].find((v) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)) as string | undefined;
    if (id) {
      agentId = id;
      agentName = ((await query('SELECT name FROM agents WHERE id = $1', [id])).rows[0]?.name as string | undefined) ?? null;
    }
    if (m.delegation_id) trigger = 'delegatie';
  }
  return { conversationId, agentId, agentName, trigger };
}

async function audit(req: Request, userId: string, action: 'skill.save' | 'skill.delete', name: string, detail: Record<string, unknown>) {
  const a = await actor(req, userId).catch(() => ({ conversationId: null, agentId: null, agentName: null, trigger: 'chat' }));
  record({ actorType: 'agent', userId, agentId: a.agentId, agentName: a.agentName, conversationId: a.conversationId, trigger: a.trigger,
    source: 'route', systemType: 'overig', action, target: name, input: detail, status: 'ok', attribution: a.agentId ? 'zeker' : 'geschat' });
  await auditLog(userId, action === 'skill.save' ? 'skill.save' : 'skill.delete', 'skill', name, '', { via: 'chat', agent: a.agentName, ...detail });
}

const bodySchema = z.object({
  name: z.string().max(100).optional(),
  description: z.string().max(1024).optional(),
  instructions: z.string().max(MAX_SKILL_BYTES).optional(),
  skillMd: z.string().max(MAX_SKILL_BYTES).optional(),
}).strict();

skillsClaudeRouter.get('/', async (req, res, next) => {
  try {
    const home = getUserHomeDir(uid(req));
    const skills = listOwnSkills(home).map((s) => ({ name: s.name, description: s.description, sizeKB: s.sizeKB, updatedAt: s.updatedAt, readonly: protectedReason(home, s.name) ?? undefined }));
    res.json({ skills, shared: [...manifestNames()].sort() });
  } catch (err) { next(err); }
});

skillsClaudeRouter.get('/:name', async (req, res, next) => {
  try {
    const name = String(req.params.name);
    if (!isValidSkillName(name)) throw new AppError(404, 'Skill niet gevonden');
    const file = join(getUserHomeDir(uid(req)), '.claude', 'skills', name, 'SKILL.md');
    if (!existsSync(file)) throw new AppError(404, 'Skill niet gevonden');
    res.json({ name, content: readFileSync(file, 'utf8') });
  } catch (err) { next(err); }
});

/** Create or update an own skill. Body: {name, description, instructions} or {skillMd}. */
async function save(req: Request, res: Response, next: NextFunction, fixedName?: string) {
  try {
    const userId = uid(req);
    const input = bodySchema.parse(req.body);
    if (fixedName) input.name = fixedName;
    let prepared: { name: string; content: string };
    try { prepared = prepareSkill(input); } catch (e) { throw new AppError(400, (e as Error).message); }
    const home = getUserHomeDir(userId);
    const why = protectedReason(home, prepared.name);
    if (why) throw new AppError(409, `"${prepared.name}" is een ${why} en kan hier niet worden overschreven. Kies een andere naam.`);
    const existing = listOwnSkills(home);
    const exists = existing.some((s) => s.name === prepared.name);
    if (!exists && existing.length >= MAX_OWN) throw new AppError(400, `Maximaal ${MAX_OWN} eigen skills`);
    saveOwnSkill(home, prepared.name, prepared.content);
    await audit(req, userId, 'skill.save', prepared.name, { created: !exists, bytes: Buffer.byteLength(prepared.content) });
    res.status(exists ? 200 : 201).json({ ok: true, name: prepared.name, created: !exists });
  } catch (err) { next(err); }
}
skillsClaudeRouter.post('/', (req, res, next) => { void save(req, res, next); });
skillsClaudeRouter.put('/:name', (req, res, next) => { void save(req, res, next, slugify(String(req.params.name))); });

skillsClaudeRouter.delete('/:name', async (req, res, next) => {
  try {
    const userId = uid(req), name = String(req.params.name);
    const home = getUserHomeDir(userId);
    const why = isValidSkillName(name) ? protectedReason(home, name) : null;
    if (why) throw new AppError(409, `"${name}" is een ${why} en kan hier niet worden verwijderd.`);
    if (!deleteOwnSkill(home, name)) throw new AppError(404, 'Skill niet gevonden');
    await query('DELETE FROM shared_skills WHERE owner_id = $1 AND name = $2', [userId, name]);
    await audit(req, userId, 'skill.delete', name, {});
    res.json({ ok: true });
  } catch (err) { next(err); }
});
