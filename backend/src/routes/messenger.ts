import fs from 'fs/promises';
import path from 'path';
import { config } from '../config';
import { query } from '../db';
import express, { Router, Request, Response, NextFunction } from 'express';
import { requireAuth, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { loadSendFile as loadSendFileShared } from '../services/sendFiles';
import { CHANNELS, Channel, channelState, claudeSend, claudeSendContact, claudeSendFile, getSettings, saveSettings, userForToken, botForToken, historyForToken, taskConvForToken, focusTaskConversation, telegramBots, MAX_SEND_FILE } from '../services/messenger';
import { primaryNumberId } from '../services/whatsapp/numbers';
const loadSendFile = (u: string, p: string, a: string, n: string) => loadSendFileShared(u, p, a, n, MAX_SEND_FILE);

/** Settings page: /messenger (logged-in user). */
export const messengerRouter = Router();

/**
 * Claude Code inside this container: /messenger/agent/* with the per-run token from .messenger.token.
 * Only from loopback, so the token is useless from outside even if it leaked.
 */
messengerRouter.use('/agent', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const userId = await userForToken(String(req.headers['x-messenger-token'] ?? ''));
    if (!userId) throw new AppError(401, 'Token ongeldig of verlopen; start een nieuwe beurt');
    res.locals.userId = userId;
    next();
  } catch (err) { next(err); }
});


messengerRouter.get('/agent/channels', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = res.locals.userId as string;
    const s = await getSettings(userId);
    const bot = await botForToken(String(_req.headers['x-messenger-token'] ?? ''));
    const states = await Promise.all(CHANNELS.map((c) => channelState(userId, c, bot)));
    res.json({
      telegramBots: await telegramBots(userId),
      channels: states.map((st) => ({
        ...st,
        allowed: st.channel === 'telegram' ? s.claudeTelegram : s.claudeWhatsapp,
      })),
      whatsappContacts: s.claudeWhatsapp && s.contactsWhatsapp,
    });
  } catch (err) { next(err); }
});

// POST /agent/send/whatsapp with a text/plain body, or POST /agent/send with JSON {channel, text}
// Address book lookup for "stuur Jan een WhatsApp"; only when sending to others is switched on
messengerRouter.get('/agent/whatsapp/contacts', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = res.locals.userId as string;
    const s = await getSettings(userId);
    if (!s.claudeWhatsapp || !s.contactsWhatsapp) throw new AppError(409, 'Versturen naar andere contacten staat uit (Instellingen, WhatsApp)');
    const q = String(req.query.q ?? '').trim();
    if (!q) throw new AppError(400, 'q (naam of deel van een nummer) ontbreekt');
    const { searchContacts, countContacts } = await import('../services/whatsapp/contacts');
    const nid = await primaryNumberId(userId);
    if (!nid) throw new AppError(409, 'Geen WhatsApp-nummer gekoppeld');
    const [contacts, count] = await Promise.all([searchContacts(nid, q), countContacts(nid)]);
    res.json({ contacts, addressBookSize: count.total });
  } catch (err) { next(err); }
});

// Read access to WhatsApp history (text only, last 90 days): only main chats of the user, not agents or tasks
async function waHistoryGuard(req: Request, res: Response): Promise<string> {
  const userId = res.locals.userId as string;
  if (!(await historyForToken(String(req.headers['x-messenger-token'] ?? '')))) throw new AppError(403, 'Gesprekken uitlezen is hier niet toegestaan (alleen in de eigen chat van de gebruiker)');
  const s = await getSettings(userId);
  if (!s.claudeWhatsapp) throw new AppError(409, 'WhatsApp staat uit voor Claude (Instellingen, WhatsApp)');
  return userId;
}
async function primaryOrThrow(userId: string): Promise<string> {
  const id = await primaryNumberId(userId);
  if (!id) throw new AppError(409, 'Geen WhatsApp-nummer gekoppeld');
  return id;
}
const qs = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

messengerRouter.get('/agent/whatsapp/chats', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = await waHistoryGuard(req, res);
    const { listChats } = await import('../services/whatsapp/messages');
    res.json({ chats: await listChats(await primaryOrThrow(userId), req.query.limit, qs(req.query.q) || undefined) });
  } catch (err) { next(err); }
});

messengerRouter.get('/agent/whatsapp/messages', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = await waHistoryGuard(req, res);
    const chat = qs(req.query.chat);
    if (!chat) throw new AppError(400, 'chat (jid uit /chats) ontbreekt');
    const { listMessages } = await import('../services/whatsapp/messages');
    res.json({ messages: await listMessages(await primaryOrThrow(userId), chat, { limit: req.query.limit, since: req.query.since, before: req.query.before }) });
  } catch (err) { next(err); }
});

messengerRouter.get('/agent/whatsapp/search', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = await waHistoryGuard(req, res);
    const text = qs(req.query.text);
    if (!text) throw new AppError(400, 'text ontbreekt');
    const { searchMessages } = await import('../services/whatsapp/messages');
    res.json({ messages: await searchMessages(await primaryOrThrow(userId), text, qs(req.query.chat) || null, req.query.limit) });
  } catch (err) { next(err); }
});


// Link a Telegram bot to a WhatsApp number (1:1); used by Claude after the user chose in the chat
messengerRouter.get('/agent/links', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = res.locals.userId as string;
    const nums = (await query<{ id: string; name: string; phone_jid: string | null; telegram_bot_id: string | null }>(
      'SELECT id, name, phone_jid, telegram_bot_id FROM whatsapp_numbers WHERE user_id = $1 AND phone_jid IS NOT NULL ORDER BY is_primary DESC, created_at', [userId])).rows;
    const bots = (await query<{ id: string; name: string }>('SELECT id, name FROM telegram_agent_bots WHERE user_id = $1 ORDER BY created_at', [userId])).rows;
    res.json({
      numbers: nums.map((n) => ({ id: n.id, name: n.name, phone: '+' + String(n.phone_jid).split('@')[0].split(':')[0], telegramBotId: n.telegram_bot_id })),
      bots: bots.map((b) => ({ ...b, whatsappNumberId: nums.find((n) => n.telegram_bot_id === b.id)?.id ?? null })),
    });
  } catch (err) { next(err); }
});

messengerRouter.post('/agent/link', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = res.locals.userId as string;
    const body = (req.body ?? {}) as { numberId?: unknown; botId?: unknown };
    const num = (await query<{ id: string }>('SELECT id FROM whatsapp_numbers WHERE id::text = $1 AND user_id = $2', [String(body.numberId ?? ''), userId])).rows[0];
    if (!num) throw new AppError(404, 'WhatsApp-nummer niet gevonden');
    const botId = body.botId ? String(body.botId) : null;
    if (botId) {
      if (!(await query('SELECT 1 FROM telegram_agent_bots WHERE id::text = $1 AND user_id = $2', [botId, userId])).rowCount) throw new AppError(404, 'Telegram-bot niet gevonden');
      await query('UPDATE whatsapp_numbers SET telegram_bot_id = NULL WHERE user_id = $1 AND telegram_bot_id::text = $2 AND id <> $3', [userId, botId, num.id]);
    }
    await query(`UPDATE whatsapp_numbers SET telegram_bot_id = $2::uuid,
      notify_channel = CASE WHEN $2::uuid IS NOT NULL AND notify_channel IS NULL THEN 'telegram:' || $2::text ELSE notify_channel END, updated_at = now() WHERE id = $1`, [num.id, botId]);
    await auditLog(userId, 'whatsapp.link_bot', 'whatsapp', num.id, 'claude', { botId });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

messengerRouter.post(['/agent/send', '/agent/send/:channel'], express.text({ type: 'text/*', limit: '100kb' }), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = res.locals.userId as string;
    const body = (typeof req.body === 'string' ? { text: req.body } : req.body ?? {}) as { channel?: unknown; text?: unknown; to?: unknown; bot?: unknown };
    const bot = String(req.query.bot ?? body.bot ?? '').trim() || (await botForToken(String(req.headers['x-messenger-token'] ?? ''))) || null;
    const to = String(req.query.to ?? body.to ?? '').trim();
    const channel = String(req.params.channel ?? body.channel ?? '').toLowerCase() as Channel;
    if (!CHANNELS.includes(channel)) throw new AppError(400, 'channel moet telegram of whatsapp zijn');
    const fb = body as { path?: unknown; attachmentId?: unknown; caption?: unknown; fileName?: unknown };
    if (fb.path || fb.attachmentId) {
      if (channel !== 'whatsapp') throw new AppError(400, 'Bestanden versturen kan alleen via whatsapp');
      const caption = String(fb.caption ?? body.text ?? '').trim();
      const file = await loadSendFile(userId, String(fb.path ?? ''), String(fb.attachmentId ?? ''), String(fb.fileName ?? ''));
      try {
        const number = await claudeSendFile(userId, to, { ...file, caption });
        return void res.json({ ok: true, channel, ...(number ? { to: number } : {}), file: file.fileName, bytes: file.data.length });
      } catch (err) { throw new AppError(409, (err as Error).message); }
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw new AppError(400, 'text is leeg');
    if (text.length > 20000) throw new AppError(400, 'text is te lang (max 20000 tekens)');
    if (to && channel !== 'whatsapp') throw new AppError(400, 'to (ander nummer) kan alleen bij whatsapp');
    try {
      if (to) return void res.json({ ok: true, channel, to: await claudeSendContact(userId, to, text) });
      await claudeSend(userId, channel, text, channel === 'telegram' ? bot : null);
      if (channel === 'telegram') {
        const taskConv = await taskConvForToken(String(req.headers['x-messenger-token'] ?? ''));
        if (taskConv) await focusTaskConversation(userId, bot, taskConv);
      }
    } catch (err) {
      throw new AppError(409, (err as Error).message);
    }
    res.json({ ok: true, channel });
  } catch (err) { next(err); }
});

messengerRouter.get('/', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    res.json({ settings: await getSettings(userId), channels: await Promise.all(CHANNELS.map((c) => channelState(userId, c))) });
  } catch (err) { next(err); }
});

messengerRouter.put('/', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    let settings;
    try {
      settings = await saveSettings(userId, (req.body ?? {}) as Record<string, unknown>);
    } catch (err) {
      if (err instanceof RangeError) throw new AppError(400, err.message);
      throw err;
    }
    res.json({ settings, channels: await Promise.all(CHANNELS.map((c) => channelState(userId, c))) });
  } catch (err) { next(err); }
});
