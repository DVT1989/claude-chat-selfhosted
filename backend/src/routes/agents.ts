import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { query } from '../db';
import { requireAuth, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { SOUL_MAX } from '../services/agentCharacter';
import { listAgents, agentView, setAgentSharing, setAgentConnectors, setSharedAgentActive, uniqueSlug, createAgent, assistPrompt, ASSIST_SYSTEM } from '../services/agents';
import { runStructured } from '../services/claudeCode';
import { startTraining, trainingStatus, setKnowledge, revertKnowledge, forceTraining } from '../services/agentTraining';
import { userForMemoryToken } from '../services/memory';
import { createDelegation, showCardAgain, listDelegations, getDelegation, runTokenInfo, stopDelegation, resolveOpenPoints } from '../services/delegations';
import { kickResumes } from '../services/scheduler';

export const agentsRouter = Router();

// ── Claude inside this container: loopback + the per-run memory token (same as /tasks/claude) ──
const claude = Router();
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const userId = await userForMemoryToken(String(req.headers['x-memory-token'] ?? ''));
    if (!userId) throw new AppError(401, 'Token ongeldig of verlopen');
    (req as Request & { claudeUser?: string }).claudeUser = userId;
    next();
  } catch (err) { next(err); }
});
const cuid = (req: Request) => (req as Request & { claudeUser?: string }).claudeUser!;
const delegateSchema = z.object({
  agent: z.string().trim().min(1).max(60),
  task: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(10).max(40_000),
  parentConversationId: z.string().uuid().nullable().optional(),
});

/** Hand a task to an agent in its own workplace: {delegationId, conversationId}. */
claude.post('/delegate', async (req, res, next) => {
  try {
    const userId = cuid(req);
    const b = delegateSchema.parse(req.body);
    // the calling run (CC_RUN_TOKEN): the parent, and the only way to a privileged workplace
    const run = await runTokenInfo(String(req.headers['x-run-token'] ?? ''));
    const runConv = run && run.userId === userId ? run.conversationId : null;
    if (!runConv && !b.parentConversationId) throw new AppError(400, 'Geef x-run-token ($CC_RUN_TOKEN) of parentConversationId mee');
    const d = await createDelegation(userId, b, runConv);
    await auditLog(userId, 'agent.delegate', 'delegation', d.id, '', { agent: b.agent, title: d.title, parent: d.parent_conversation_id });
    res.json({ delegationId: d.id, conversationId: d.conversation_id, status: d.status });
  } catch (err) { next(err); }
});
claude.get('/delegations', async (req, res, next) => {
  try {
    const parent = typeof req.query.parent === 'string' && /^[0-9a-f-]{36}$/i.test(req.query.parent) ? req.query.parent : null;
    res.json({ delegations: await listDelegations(cuid(req), parent) });
  } catch (err) { next(err); }
});
/** Steer a running (or finished) workplace: the message goes to its queue and runs after the current step,
 *  or right away when the agent is idle (a new round, like the input in the card). */
claude.post('/delegations/:id/message', async (req, res, next) => {
  try {
    const userId = cuid(req);
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(400, 'Ongeldig id');
    const content = z.object({ content: z.string().trim().min(1).max(20_000) }).parse(req.body).content;
    const d = await getDelegation(userId, id);
    if (!d) throw new AppError(404, 'Werkplek niet gevonden');
    // from a run of the parent chat (x-run-token): the card shows again under the current answer; without a token nothing changes
    const run = await runTokenInfo(String(req.headers['x-run-token'] ?? ''));
    if (run && run.userId === userId) await showCardAgain(userId, id, run.conversationId).catch((e) => console.error('[delegations] card again failed:', e));
    const { enqueueMessage } = await import('./stream');
    await enqueueMessage(d.conversationId, userId, content);
    await auditLog(userId, 'agent.delegate.message', 'delegation', id, '', { length: content.length });
    res.json({ ok: true, delegationId: id, conversationId: d.conversationId });
  } catch (err) { next(err); }
});

// ── Own agents from a normal chat ("maak Designer vrolijker"): strictly the agents of the token's user (user_id in every query) ──
const MINE_COLS = 'id, name, description, prompt, soul, tone, emotion, is_active';
const oneLine = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\x00-\x1f\x7f]+$/, 'Geen regeleinden of stuurtekens');
// Allowlist of fields (strict: unknown fields give 400). No model, avatar, colour, account_slots, sharing or training here.
const mineFields = {
  name: oneLine(60),
  description: z.string().trim().min(5).max(1000),
  prompt: z.string().trim().min(5).max(20000),
  soul: z.string().trim().max(SOUL_MAX).nullable(),
  character: z.string().trim().max(SOUL_MAX).nullable(), // old name of soul, still accepted
  tone: oneLine(80).nullable(),
  emotion: oneLine(80).nullable(),
  connector_ids: z.array(z.string().uuid()).max(50),
};
const mineCreateSchema = z.object({ ...mineFields, soul: mineFields.soul.optional(), character: mineFields.character.optional(), tone: mineFields.tone.optional(), emotion: mineFields.emotion.optional(), connector_ids: mineFields.connector_ids.optional() }).strict();
const minePatchSchema = z.object(mineFields).partial().strict().refine((b) => Object.keys(b).length > 0, 'Geef minstens een veld mee');
const mineView = async (userId: string, id?: string) => (await query(
  `SELECT ${MINE_COLS.split(', ').map((c) => `a.${c}`).join(', ')},
          COALESCE((SELECT array_agg(ac.connector_id::text) FROM agent_connectors ac JOIN connectors c ON c.id = ac.connector_id AND c.user_id = a.user_id WHERE ac.agent_id = a.id), '{}') AS connector_ids
   FROM agents a WHERE a.user_id = $1 ${id ? 'AND a.id = $2' : ''} ORDER BY a.created_at`, id ? [userId, id] : [userId])).rows;
claude.get('/mine', async (req, res, next) => {
  try { res.json({ agents: await mineView(cuid(req)) }); } catch (err) { next(err); }
});
claude.post('/mine', async (req, res, next) => {
  try {
    const userId = cuid(req);
    const b = mineCreateSchema.parse(req.body);
    const id = await createAgent(userId, { name: b.name, description: b.description, prompt: b.prompt, soul: b.soul ?? b.character, tone: b.tone, emotion: b.emotion });
    if (b.connector_ids?.length) await setAgentConnectors(userId, id, b.connector_ids);
    await auditLog(userId, 'agent.create', 'agent', id, '', { via: 'chat', name: b.name, connectors: b.connector_ids?.length ?? 0 });
    res.status(201).json({ agent: (await mineView(userId, id))[0] });
  } catch (err) { next(err); }
});
claude.patch('/mine/:id', async (req, res, next) => {
  try {
    const userId = cuid(req), id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(404, 'Agent niet gevonden');
    const { connector_ids, character, ...b } = minePatchSchema.parse(req.body);
    if (character !== undefined && b.soul === undefined) b.soul = character;
    const before = (await mineView(userId, id))[0] as Record<string, unknown> | undefined;
    if (!before) throw new AppError(404, 'Agent niet gevonden');
    const cur = (await query<{ slug: string }>('SELECT slug FROM agents WHERE id = $1 AND user_id = $2', [id, userId])).rows[0];
    const n = { ...before, ...b } as Record<string, string | null>;
    const slug = b.name && b.name !== before.name ? await uniqueSlug(userId, b.name, id) : cur.slug;
    const empty = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    await query(
      `UPDATE agents SET name=$3, slug=$4, description=$5, prompt=$6, soul=$7, tone=$8, emotion=$9, updated_at=now()
       WHERE id = $1 AND user_id = $2`,
      [id, userId, n.name, slug, n.description, n.prompt, empty(n.soul), empty(n.tone), empty(n.emotion)]);
    if (connector_ids) await setAgentConnectors(userId, id, connector_ids);
    const agent = (await mineView(userId, id))[0] as Record<string, unknown>;
    const changed: Record<string, unknown> = {};
    for (const k of [...Object.keys(b), ...(connector_ids ? ['connector_ids'] : [])]) changed[k] = before[k];
    await auditLog(userId, 'agent.update', 'agent', id, '', { via: 'chat', fields: Object.keys(changed), before: changed });
    res.json({ agent, before: changed });
  } catch (err) { next(err); }
});
agentsRouter.use('/claude', claude);

/** Stop a workplace (also queued or waiting for a resume). Idempotent. */
async function stopHandler(userId: string, rawId: string): Promise<{ ok: true; delegationId: string; status: string; wasRunning: boolean }> {
  if (!/^[0-9a-f-]{36}$/i.test(rawId)) throw new AppError(400, 'Ongeldig id');
  const r = await stopDelegation(userId, rawId);
  if (!r) throw new AppError(404, 'Werkplek niet gevonden');
  await auditLog(userId, 'agent.delegate.stop', 'delegation', rawId, '', { wasRunning: r.wasRunning });
  return { ok: true, delegationId: rawId, status: r.status, wasRunning: r.wasRunning };
}
claude.post('/delegations/:id/stop', async (req, res, next) => {
  try { res.json(await stopHandler(cuid(req), String(req.params.id))); } catch (err) { next(err); }
});
/** Open points of a finished workplace are handled: Claude stops naming them in the parent. */
claude.post('/delegations/:id/resolve', async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id) || !(await resolveOpenPoints(cuid(req), id))) throw new AppError(404, 'Delegatie niet gevonden');
    res.json({ ok: true, delegationId: id });
  } catch (err) { next(err); }
});

agentsRouter.use(requireAuth);
agentsRouter.post('/delegations/:delegationId/stop', async (req: Request, res: Response, next: NextFunction) => {
  try { res.json(await stopHandler(req.user!.userId, String(req.params.delegationId))); } catch (err) { next(err); }
});

// ── The app: the cards in a conversation ──
agentsRouter.get('/delegations', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parent = typeof req.query.parent === 'string' && /^[0-9a-f-]{36}$/i.test(req.query.parent) ? req.query.parent : null;
    res.json({ delegations: await listDelegations(req.user!.userId, parent) });
  } catch (err) { next(err); }
});
agentsRouter.get('/delegations/:delegationId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.delegationId);
    const d = /^[0-9a-f-]{36}$/i.test(id) ? await getDelegation(req.user!.userId, id) : null;
    if (!d) throw new AppError(404, 'Delegatie niet gevonden');
    res.json({ delegation: d });
  } catch (err) { next(err); }
});
agentsRouter.param('id', (_req, _res, next, id: string) => {
  next(/^[0-9a-f-]{36}$/i.test(id) ? undefined : new AppError(404, 'Agent niet gevonden'));
});

const MODEL_RE = /^(inherit|opus|sonnet|haiku|claude-[a-z0-9.-]{3,60})$/;

const agentSchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().min(5).max(1000),
  prompt: z.string().trim().min(5).max(20000),
  model: z.string().regex(MODEL_RE).default('inherit'),
  avatar: z.string().max(2_900_000).nullable().optional()
    .refine((v) => v == null || /^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(v), 'Ongeldige afbeelding')
    .refine((v) => v == null || v.length <= 400_000 || v.startsWith('data:image/gif;'), 'Afbeelding te groot (GIF max 2 MB)'),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#6366f1'),
  is_active: z.boolean().default(true),
  account_slots: z.array(z.number().int().min(0).max(20)).max(20).nullable().optional(),
  soul: z.string().trim().max(SOUL_MAX).nullable().optional(),
  character: z.string().trim().max(SOUL_MAX).nullable().optional(), // old name of soul
  tone: z.string().trim().max(80).nullable().optional(),
  emotion: z.string().trim().max(80).nullable().optional(),
  starters: z.array(z.string().trim().min(1).max(120)).max(3).nullable().optional(),
});

agentsRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try { res.json({ agents: agentView(req.user!.userId, await listAgents(req.user!.userId)) }); } catch (err) { next(err); }
});

// Owners: who may use one of their own agents; plus the users and groups to pick from
agentsRouter.get('/share-targets', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const users = await query<{ id: string; name: string }>('SELECT id, name FROM users WHERE is_active AND id <> $1 ORDER BY name', [req.user!.userId]);
    const groups = await query<{ id: string; name: string }>('SELECT id, name FROM user_groups ORDER BY name');
    res.json({ users: users.rows, groups: groups.rows });
  } catch (err) { next(err); }
});

agentsRouter.put('/:id/share', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId, id = String(req.params.id);
    const b = z.object({
      visibility: z.enum(['private', 'selected', 'all']),
      users: z.array(z.string().uuid()).max(200).default([]),
      groups: z.array(z.string().uuid()).max(50).default([]),
      account_mode: z.enum(['user', 'owner']).optional(),
      fallback: z.boolean().optional(),
    }).parse(req.body);
    await setAgentSharing(userId, id, b);
    await auditLog(userId, 'agent.share', 'agent', id, req.ip ?? '', { visibility: b.visibility, users: b.users.length, groups: b.groups.length, account_mode: b.account_mode, fallback: b.fallback });
    res.json({ agents: agentView(userId, await listAgents(userId)) });
  } catch (err) { next(err); }
});

// The connectors an agent may use; for a shared agent they work for everyone who uses it
agentsRouter.get('/my-connectors', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const r = await query<{ id: string; name: string; type: string }>('SELECT id, name, type FROM connectors WHERE user_id = $1 AND is_active ORDER BY name', [req.user!.userId]);
    res.json({ connectors: r.rows });
  } catch (err) { next(err); }
});
agentsRouter.put('/:id/connectors', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId, id = String(req.params.id);
    const b = z.object({ connector_ids: z.array(z.string().uuid()).max(50) }).parse(req.body);
    await setAgentConnectors(userId, id, b.connector_ids);
    await auditLog(userId, 'agent.connectors', 'agent', id, req.ip ?? '', { connectors: b.connector_ids });
    res.json({ agents: agentView(userId, await listAgents(userId)) });
  } catch (err) { next(err); }
});

// A shared agent can be switched on or off for yourself only
agentsRouter.put('/:id/mine', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const b = z.object({ is_active: z.boolean() }).parse(req.body);
    await setSharedAgentActive(userId, String(req.params.id), b.is_active);
    res.json({ agents: agentView(userId, await listAgents(userId)) });
  } catch (err) { next(err); }
});

agentsRouter.post('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const b = agentSchema.parse(req.body);
    const userId = req.user!.userId;
    const id = await createAgent(userId, b);
    await auditLog(userId, 'agent.create', 'agent', id, req.ip ?? '', { name: b.name });
    res.status(201).json({ agents: agentView(userId, await listAgents(userId)) });
  } catch (err) { next(err); }
});

agentsRouter.put('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const b = agentSchema.parse(req.body);
    const userId = req.user!.userId;
    const id = String(req.params.id);
    const cur = await query<{ name: string; slug: string }>('SELECT name, slug FROM agents WHERE id = $1 AND user_id = $2', [id, userId]);
    if (!cur.rows[0]) throw new AppError(404, 'Agent niet gevonden');
    const slug = cur.rows[0].name === b.name ? cur.rows[0].slug : await uniqueSlug(userId, b.name, id);
    await query(
      `UPDATE agents SET name=$1, slug=$2, description=$3, prompt=$4, model=$5, avatar=$6, color=$7, is_active=$8, account_slots=$11, soul=$12, tone=$13, emotion=$14, starters=$15, updated_at=now()
       WHERE id = $9 AND user_id = $10`,
      [b.name, slug, b.description, b.prompt, b.model, b.avatar ?? null, b.color, b.is_active, id, userId,
       b.account_slots?.length ? [...new Set(b.account_slots)].sort((x, y) => x - y) : null,
       (b.soul ?? b.character)?.trim() || null, b.tone?.trim() || null, b.emotion?.trim() || null, b.starters?.length ? b.starters : null]);
    await auditLog(userId, 'agent.update', 'agent', id, req.ip ?? '', { name: b.name });
    kickResumes(userId, 'accounts van agent gewijzigd');
    res.json({ agents: agentView(userId, await listAgents(userId)) });
  } catch (err) { next(err); }
});

agentsRouter.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const r = await query('DELETE FROM agents WHERE id = $1 AND user_id = $2', [String(req.params.id), userId]);
    if (!r.rowCount) throw new AppError(404, 'Agent niet gevonden');
    await auditLog(userId, 'agent.delete', 'agent', String(req.params.id), req.ip ?? '', {});
    res.json({ agents: agentView(userId, await listAgents(userId)) });
  } catch (err) { next(err); }
});

// Training on earlier conversations: start, follow, edit the knowledge block, undo the last change
agentsRouter.post('/:id/train', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId, id = String(req.params.id);
    await startTraining(userId, id);
    await auditLog(userId, 'agent.train', 'agent', id, req.ip ?? '', {});
    res.status(202).json(await trainingStatus(userId, id));
  } catch (err) { next(err); }
});

// "Toch doorgaan": let a training that waits at 80% of the session continue (up to 97%)
agentsRouter.post('/:id/train/force', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId, id = String(req.params.id);
    await forceTraining(userId, id);
    await auditLog(userId, 'agent.train.force', 'agent', id, req.ip ?? '', {});
    res.json(await trainingStatus(userId, id));
  } catch (err) { next(err); }
});

agentsRouter.get('/:id/train', async (req: Request, res: Response, next: NextFunction) => {
  try { res.json(await trainingStatus(req.user!.userId, String(req.params.id))); } catch (err) { next(err); }
});

agentsRouter.patch('/:id/knowledge', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId, id = String(req.params.id);
    const b = z.object({ knowledge: z.string().max(12000) }).parse(req.body);
    await setKnowledge(userId, id, b.knowledge);
    await auditLog(userId, 'agent.knowledge', 'agent', id, req.ip ?? '', { chars: b.knowledge.length });
    res.json(await trainingStatus(userId, id));
  } catch (err) { next(err); }
});

agentsRouter.post('/:id/knowledge/revert', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId, id = String(req.params.id);
    await revertKnowledge(userId, id);
    await auditLog(userId, 'agent.knowledge.revert', 'agent', id, req.ip ?? '', {});
    res.json(await trainingStatus(userId, id));
  } catch (err) { next(err); }
});

// Wizard: idea (+ answers) → questions or a complete proposal. Nothing is saved here.
const assistBusy = new Set<string>();
agentsRouter.post('/assist', async (req: Request, res: Response, next: NextFunction) => {
  const userId = req.user!.userId;
  let mine = false;
  try {
    const b = z.object({
      idea: z.string().max(8000).default(''),
      current: z.object({ name: z.string().max(60), description: z.string().max(1000), prompt: z.string().max(20000), model: z.string().max(80) }).nullable().optional(),
      answers: z.array(z.object({ question: z.string().max(500), answer: z.string().max(2000) })).max(20).default([]),
      round: z.number().int().min(0).max(2).default(0),
    }).parse(req.body);
    if (!b.idea.trim() && !b.current) throw new AppError(400, 'Beschrijf eerst wat de agent moet doen');
    if (assistBusy.has(userId)) throw new AppError(429, 'Claude is al bezig met een voorstel');
    assistBusy.add(userId); mine = true;
    const { prompt, schema } = assistPrompt(b);
    const out = await runStructured<Record<string, unknown>>(userId, { system: ASSIST_SYSTEM, prompt, schema, model: 'sonnet' });
    res.json(out);
  } catch (err) { next(err); } finally { if (mine) assistBusy.delete(userId); }
});
