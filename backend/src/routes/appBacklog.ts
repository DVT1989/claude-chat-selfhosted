import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { userForMemoryToken } from '../services/memory';
import { scopeForProjectToken } from '../services/sharedProjects';
import { createDelegation } from '../services/delegations';
import { query } from '../db';
import { BACKLOG_STATUSES, BACKLOG_PRIORITIES, createBacklogItem, listBacklog, updateBacklogItem } from '../services/appBacklog';

/** Backlog voor wijzigingswensen: Claude (loopback + memory token) dient in, admins beheren, gebruikers zien hun eigen items. */
export const appBacklogRouter = Router();

const createSchema = z.object({
  title: z.string().min(1).max(200), description: z.string().max(4000).optional(),
  agent: z.string().max(80).nullish(), conversationId: z.string().max(60).nullish(),
}).strict();
const patchSchema = z.object({
  status: z.enum(BACKLOG_STATUSES).optional(), priority: z.enum(BACKLOG_PRIORITIES).optional(),
  dev_note: z.string().max(2000).nullish(), changelog_ref: z.string().max(300).nullish(),
  title: z.string().min(1).max(200).optional(), description: z.string().max(4000).optional(),
}).strict();
const idOk = (id: string) => { if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(400, 'Ongeldig id'); return id; };

const claude = Router();
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const tok = String(req.headers['x-memory-token'] ?? '');
    // Teamruns hebben een projecttoken: dat mag verzoeken en wensen indienen als de gebruiker van de run (niet het persoonlijke geheugen).
    const userId = (await userForMemoryToken(tok)) ?? (await scopeForProjectToken(tok))?.userId ?? null;
    if (!userId) throw new AppError(401, 'Token ongeldig of verlopen');
    (req as Request & { blUser?: string }).blUser = userId;
    next();
  } catch (err) { next(err); }
});
const who = (req: Request) => (req as Request & { blUser?: string }).blUser!;
claude.post('/', async (req, res, next) => {
  try {
    const b = createSchema.parse(req.body);
    const it = await createBacklogItem(who(req), b);
    res.status(201).json({ id: it.id, status: it.status, message: 'Op de backlog gezet; er wordt pas gebouwd als een admin dat opdraagt.' });
  } catch (e) { next(e); }
});
claude.get('/', async (req, res, next) => {
  try { res.json({ items: await listBacklog({ userId: who(req), status: String(req.query.status ?? '') }) }); } catch (e) { next(e); }
});
appBacklogRouter.use('/claude', claude);

const app = Router();
app.use(requireAuth);
app.get('/mine', async (req, res, next) => {
  try { res.json({ items: await listBacklog({ userId: req.user!.userId }) }); } catch (e) { next(e); }
});
app.get('/', requireAdmin, async (req, res, next) => {
  try {
    res.json({ items: await listBacklog({ status: String(req.query.status ?? ''), priority: String(req.query.priority ?? ''), q: String(req.query.q ?? '') }) });
  } catch (e) { next(e); }
});
app.patch('/:id', requireAdmin, async (req, res, next) => {
  try { res.json(await updateBacklogItem(idOk(String(req.params.id)), req.user!.userId, req.ip ?? '', patchSchema.parse(req.body))); } catch (e) { next(e); }
});
/** Oppakken: item op bezig en Builder bouwt het in een eigen werkplek (klaarzetten voor uitrol, niet live). */
app.post('/:id/pickup', requireAdmin, async (req, res, next) => {
  try {
    const id = idOk(String(req.params.id));
    const r = await query<{ title: string; description: string }>(
      "UPDATE app_backlog SET status='bezig', updated_at=now() WHERE id=$1 AND status IN ('nieuw','gepland') RETURNING title, description", [id]);
    const it = r.rows[0];
    if (!it) throw new AppError(409, 'Alleen items met status nieuw of gepland kunnen worden opgepakt');
    try {
      const prompt = [
        `Pak backlogitem ${id} op en bouw het: "${it.title}".`,
        `Omschrijving: ${it.description || '(geen)'}`,
        'Het item staat al op bezig. Werk in de projectmap van deze installatie (de NAS, zie je instructies; maak .bak-<datum> kopieen voor je wijzigt), bouw met selfupdate -m "korte titel" backend|frontend (alleen klaarzetten, niet uitrollen: Sam rolt zelf uit).',
        'Noteer na afloop de regel in CHANGELOG.md ("live nee (wachtrij #N)"), bij een zichtbare nieuwe functie ook RELEASE-NOTES.md, zet het backlogitem op klaar met changelog_ref, en meld in maximaal 1.200 tekens met op de eerste regel "Live: nee, uitrol nodig: ...".',
      ].join('\n');
      const d = await createDelegation(req.user!.userId, { agent: 'Builder', task: `Backlog: ${it.title}`.slice(0, 120), prompt }, null, { asAdmin: true });
      await query("UPDATE app_backlog SET dev_note = COALESCE(dev_note || E'\\n', '') || $2 WHERE id=$1", [id, `Opgepakt door Builder (delegatie ${d.id})`]);
      res.json({ ok: true, delegationId: d.id, conversationId: d.conversation_id });
    } catch (e) {
      await query("UPDATE app_backlog SET status='nieuw', updated_at=now() WHERE id=$1", [id]);
      throw e;
    }
  } catch (e) { next(e); }
});
appBacklogRouter.use('/', app);
