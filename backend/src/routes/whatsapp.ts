import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../db';
import { requireAuth, auditLog } from '../middleware/auth';
import { reloadWhatsApp, unlinkWhatsApp, removeWhatsAppNumber, whatsappQr, whatsappSyncContacts, whatsappConnected } from '../services/whatsapp/manager';
import { countContacts } from '../services/whatsapp/contacts';
import { listChats } from '../services/whatsapp/messages';
import { listNumbers, getNumber, enableBlocker, type NumberRow } from '../services/whatsapp/numbers';
import { ownOff, sentToday, recentLog, queueLength, markNotified } from '../services/whatsapp/own';
import { AppError } from '../middleware/errorHandler';

export const whatsappRouter = Router();
whatsappRouter.use(requireAuth);

type Handler = (req: Request, res: Response) => Promise<void>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

const MAX_NUMBERS = 5;

async function view(n: NumberRow) {
  return {
    id: n.id, name: n.name, primary: n.is_primary, enabled: n.enabled,
    linked: n.phone_jid != null,
    phone: n.phone_jid ? '+' + n.phone_jid.split('@')[0].split(':')[0] : null,
    pushName: n.push_name,
    status: n.status ?? 'off', statusMessage: n.status_message,
    connected: whatsappConnected(n.user_id, n.id),
    qr: whatsappQr(n.user_id, n.id),
    contacts: await countContacts(n.id),
    agentId: n.agent_id, mode: n.mode, ownEnabled: n.own_enabled, ownPrompt: n.own_prompt,
    contactMode: n.contact_mode, contactList: n.contact_list,
    groupsEnabled: n.groups_enabled, groupsAllowed: n.groups_allowed,
    dailyLimit: n.daily_limit, sentToday: n.mode === 'own' ? await sentToday(n.id) : 0, queued: queueLength(n.id),
    notifyMode: n.notify_mode, notifyChannel: n.notify_channel,
    approveNew: n.approve_new, telegramBotId: n.telegram_bot_id,
    canEnableOwn: enableBlocker(n),
  };
}

async function overview(userId: string) {
  const numbers = await Promise.all((await listNumbers(userId)).map(view));
  return { numbers, anyOwn: numbers.some((n) => n.ownEnabled), max: MAX_NUMBERS };
}

async function mine(req: Request): Promise<NumberRow> {
  const n = await getNumber(String(req.params.id), req.user!.userId);
  if (!n) throw new AppError(404, 'Nummer niet gevonden');
  return n;
}

const bad = (m: string) => new AppError(400, m);
const strList = (v: unknown, max: number): string[] => {
  if (!Array.isArray(v)) throw bad('Lijst verwacht');
  return [...new Set(v.map((x) => String(x).trim()).filter(Boolean))].slice(0, max).map((x) => x.slice(0, 80));
};

// Legacy single-number endpoints keep working on the primary number
async function primary(userId: string): Promise<NumberRow | null> {
  return (await listNumbers(userId))[0] ?? null;
}
whatsappRouter.get('/', h(async (req, res) => {
  const n = await primary(req.user!.userId);
  res.json(n ? await view(n) : { enabled: false, linked: false, phone: null, name: null, status: 'off', statusMessage: null, qr: null, contacts: { total: 0, named: 0 } });
}));

whatsappRouter.get('/numbers', h(async (req, res) => { res.json(await overview(req.user!.userId)); }));

whatsappRouter.post('/numbers', h(async (req, res) => {
  const userId = req.user!.userId;
  const name = String((req.body ?? {}).name ?? '').trim().slice(0, 40);
  if (!name) throw bad('Geef het nummer een naam');
  const have = await listNumbers(userId);
  if (have.length >= MAX_NUMBERS) throw new AppError(409, `Maximaal ${MAX_NUMBERS} nummers`);
  const first = have.length === 0;
  const id = (await query<{ id: string }>(
    `INSERT INTO whatsapp_numbers (user_id, name, is_primary, enabled, status) VALUES ($1,$2,$3,true,'connecting') RETURNING id`,
    [userId, name, first])).rows[0].id;
  await query('UPDATE whatsapp_numbers SET auth_dir = id::text WHERE id = $1', [id]);
  await reloadWhatsApp(userId, id);
  res.status(201).json(await overview(userId));
}));

const FIELDS: Record<string, (v: unknown) => unknown> = {
  name: (v) => { const s = String(v ?? '').trim().slice(0, 40); if (!s) throw bad('Naam is verplicht'); return s; },
  mode: (v) => { if (v !== 'self' && v !== 'own') throw bad('Ongeldige modus'); return v; },
  own_prompt: (v) => String(v ?? '').slice(0, 6000),
  contact_mode: (v) => { if (v !== 'only' && v !== 'except') throw bad('Ongeldige lijstsoort'); return v; },
  contact_list: (v) => strList(v, 500),
  groups_enabled: (v) => v === true,
  groups_allowed: (v) => strList(v, 100),
  daily_limit: (v) => { const x = Math.round(Number(v)); if (!Number.isFinite(x) || x < 1 || x > 500) throw bad('Daglimiet moet tussen 1 en 500 liggen'); return x; },
  notify_mode: (v) => { if (!['each', 'hourly', 'daily'].includes(String(v))) throw bad('Ongeldige meldingsvorm'); return v; },
  notify_channel: (v) => (v === null || v === '' ? null : String(v).slice(0, 80)),
  approve_new: (v) => v === true,
};

whatsappRouter.patch('/numbers/:id', h(async (req, res) => {
  const n = await mine(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sets: string[] = []; const vals: unknown[] = [n.id];
  const camel: Record<string, string> = { ownPrompt: 'own_prompt', contactMode: 'contact_mode', contactList: 'contact_list', groupsEnabled: 'groups_enabled',
    groupsAllowed: 'groups_allowed', dailyLimit: 'daily_limit', notifyMode: 'notify_mode', notifyChannel: 'notify_channel', approveNew: 'approve_new' };
  for (const [k, v] of Object.entries(body)) {
    const col = camel[k] ?? k;
    if (col === 'agentId') continue;
    if (!FIELDS[col]) continue;
    if (n.own_enabled && ['mode'].includes(col) && v !== 'own') throw new AppError(409, 'Zet eerst Eigen nummer uit');
    vals.push(FIELDS[col](v)); sets.push(`${col} = $${vals.length}`);
  }
  if ('agentId' in body) {
    const a = body.agentId;
    if (a !== null && a !== '') {
      const { listAgents } = await import('../services/agents');
      if (!(await listAgents(n.user_id)).some((x) => x.id === a && x.is_active)) throw bad('Agent niet gevonden');
    }
    vals.push(a || null); sets.push(`agent_id = $${vals.length}`);
  }
  // fewer guardrails while own mode is on are not allowed to be silently dropped: an emptied prompt switches it off
  if (sets.length) await query(`UPDATE whatsapp_numbers SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, vals);
  const after = await getNumber(n.id);
  if (after?.own_enabled && enableBlocker(after)) await ownOff(n.user_id, n.id, 'settings');
  await auditLog(n.user_id, 'whatsapp.number_update', 'whatsapp', n.id, 'app', { fields: Object.keys(body) });
  res.json(await overview(n.user_id));
}));

// on = start the session (shows a QR code when not linked yet); off = stop it
whatsappRouter.put('/numbers/:id/enabled', h(async (req, res) => {
  const n = await mine(req);
  const on = (req.body ?? {}).enabled === true;
  if (!on && n.own_enabled) throw new AppError(409, 'Zet eerst Eigen nummer uit');
  await query('UPDATE whatsapp_numbers SET enabled = $2, updated_at = now() WHERE id = $1', [n.id, on]);
  await reloadWhatsApp(n.user_id, n.id);
  res.json(await overview(n.user_id));
}));

whatsappRouter.post('/numbers/:id/contacts/sync', h(async (req, res) => {
  const n = await mine(req);
  try { await whatsappSyncContacts(n.user_id, n.id); } catch (err) { throw new AppError(409, `Synchroniseren mislukt: ${(err as Error).message}`); }
  res.json(await overview(n.user_id));
}));

// unlink: own mode switches off by itself (no 409); the queue of waiting answers is dropped
whatsappRouter.delete('/numbers/:id/link', h(async (req, res) => {
  const n = await mine(req);
  if (n.own_enabled) await ownOff(n.user_id, n.id, 'unlink');
  await unlinkWhatsApp(n.user_id, n.id);
  res.json(await overview(n.user_id));
}));

whatsappRouter.delete('/numbers/:id', h(async (req, res) => {
  const n = await mine(req);
  if (n.is_primary) throw new AppError(409, 'Het eerste nummer kun je niet verwijderen, alleen ontkoppelen');
  if (n.own_enabled) await ownOff(n.user_id, n.id, 'remove');
  await removeWhatsAppNumber(n.user_id, n.id);
  res.json(await overview(n.user_id));
}));

whatsappRouter.get('/numbers/:id/groups', h(async (req, res) => {
  const n = await mine(req);
  const chats = await listChats(n.id, 200).catch(() => []);
  res.json({ groups: (chats as Array<{ chat_jid: string; name: string | null }>).filter((c) => c.chat_jid.endsWith('@g.us')).map((c) => ({ jid: c.chat_jid, name: c.name ?? c.chat_jid })) });
}));

// Switching on takes two steps: confirm must be true, and prompt and notification channel must be filled in
whatsappRouter.post('/numbers/:id/own/enable', h(async (req, res) => {
  const n = await mine(req);
  const why = enableBlocker(n);
  if (why) throw new AppError(409, why);
  if ((req.body ?? {}).confirm !== true) throw new AppError(409, 'Bevestiging ontbreekt');
  await query('UPDATE whatsapp_numbers SET own_enabled = true, updated_at = now() WHERE id = $1', [n.id]);
  await auditLog(n.user_id, 'whatsapp.own_on', 'whatsapp', n.id, 'app', { contactMode: n.contact_mode, listed: n.contact_list.length, groups: n.groups_enabled, limit: n.daily_limit });
  res.json(await overview(n.user_id));
}));

// Off needs no confirmation
whatsappRouter.post('/numbers/:id/own/disable', h(async (req, res) => {
  const n = await mine(req);
  await ownOff(n.user_id, n.id, 'app');
  res.json(await overview(n.user_id));
}));
whatsappRouter.post('/own/off-all', h(async (req, res) => {
  await ownOff(req.user!.userId, undefined, 'app');
  res.json(await overview(req.user!.userId));
}));

whatsappRouter.get('/numbers/:id/log', h(async (req, res) => {
  const n = await mine(req);
  await markNotified(n.id).catch(() => undefined);
  res.json({ log: await recentLog(n.id, Number(req.query.limit) || 30) });
}));

whatsappRouter.get('/numbers/:id/chatters', h(async (req, res) => {
  const n = await mine(req);
  const r = await query(`SELECT id, jid, name, status, requested_at, decided_at FROM whatsapp_chatters
                          WHERE number_id = $1 AND status IN ('pending','approved','denied','revoked') ORDER BY requested_at DESC LIMIT 100`, [n.id]);
  res.json({ chatters: r.rows });
}));

whatsappRouter.post('/numbers/:id/chatters/:cid', h(async (req, res) => {
  const n = await mine(req);
  const status = ({ approve: 'approved', deny: 'denied', revoke: 'revoked' } as Record<string, string>)[String((req.body ?? {}).action)];
  if (!status) throw bad('Ongeldige actie');
  const r = await query('UPDATE whatsapp_chatters SET status = $3, decided_at = now() WHERE id = $2 AND number_id = $1', [n.id, req.params.cid, status]);
  if (!r.rowCount) throw new AppError(404, 'Contact niet gevonden');
  res.json({ ok: true });
}));

// One WhatsApp number per Telegram bot and the other way around
whatsappRouter.put('/numbers/:id/telegram-bot', h(async (req, res) => {
  const n = await mine(req);
  const botId = (req.body ?? {}).botId ? String((req.body ?? {}).botId) : null;
  if (botId) {
    const ok = await query('SELECT 1 FROM telegram_agent_bots WHERE id = $1 AND user_id = $2', [botId, n.user_id]);
    if (!ok.rowCount) throw new AppError(404, 'Bot niet gevonden');
    await query('UPDATE whatsapp_numbers SET telegram_bot_id = NULL WHERE user_id = $1 AND telegram_bot_id = $2 AND id <> $3', [n.user_id, botId, n.id]);
  }
  await query(`UPDATE whatsapp_numbers SET telegram_bot_id = $2,
      notify_channel = CASE WHEN $2::uuid IS NOT NULL AND notify_channel IS NULL THEN 'telegram:' || $2::text ELSE notify_channel END, updated_at = now() WHERE id = $1`, [n.id, botId]);
  res.json(await overview(n.user_id));
}));

whatsappRouter.get('/conversations', h(async (req, res) => {
  const r = await query(
    `SELECT c.id, c.title, c.updated_at, (w.active_conversation_id = c.id) AS active
       FROM conversations c LEFT JOIN whatsapp_numbers w ON w.user_id = c.user_id AND w.is_primary
      WHERE c.user_id = $1 AND c.status != 'deleted' AND (c.metadata->>'whatsapp')::boolean IS TRUE AND c.metadata->>'whatsapp_own' IS NULL
      ORDER BY c.updated_at DESC LIMIT 100`, [req.user!.userId]);
  res.json({ conversations: r.rows });
}));
