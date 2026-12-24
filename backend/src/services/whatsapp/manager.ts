/**
 * WhatsApp as a linked device (the WhatsApp Web protocol via Baileys, no browser).
 * One session per user. Only messages the user sends to their own "Message yourself" chat
 * are handled; they go through the same bot logic as Telegram (/resume, /nieuw, ...).
 */
import fs from 'fs/promises';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  makeWASocket, useMultiFileAuthState, makeCacheableSignalKeyStore, fetchLatestBaileysVersion, fetchLatestWaWebVersion,
  DisconnectReason, Browsers, areJidsSameUser, jidNormalizedUser,
} from 'baileys';
import type { WASocket, WAMessage, proto, Contact } from 'baileys';
import { saveContacts, savePhoneForLid, phoneOfJid, contactsWithoutPhone, countContacts, clearContacts, ContactRow } from './contacts';
import { query } from '../../db';
import { parseMessage, saveMessages, clearMessages, purgeOldMessages } from './messages';
import { createBot, BotDeps, Link, TEXT } from '../telegram/bot';
import { depsFor } from '../telegram/manager';
import { toWhatsAppChunks, REPLY_PREFIX } from './format';
import * as messenger from '../messenger';
import { getNumber, judgeIncoming, type NumberRow } from './numbers';
import { logOwn, sentToday, enqueueOwn, notifyEach, generateAnswer } from './own';
import { reportError } from '../appErrors';

const DATA_DIR = process.env.WHATSAPP_DATA_DIR || '/data/whatsapp';
const logger = pino({ level: process.env.WHATSAPP_LOG_LEVEL || 'silent' });
const SELF = 'self'; // the bot only ever talks to one chat: the user's own
const MAX_AGE_MS = 10 * 60_000; // messages older than this (offline backlog) are ignored
const MAX_RETRY_MS = 60_000;
/** App-state collections; the address book (contactAction) lives in critical_unblock_low. No messages. */
const APP_STATE = ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'] as const;

export { ensureWhatsAppSchema } from './numbers';

const authDir = (dirName: string) => path.join(DATA_DIR, dirName.replace(/[^a-zA-Z0-9-]/g, ''));

async function setStatus(numberId: string, status: string, message: string | null): Promise<void> {
  await query('UPDATE whatsapp_numbers SET status = $2, status_message = $3, updated_at = now() WHERE id = $1', [numberId, status, message]);
}

let cachedVersion: [number, number, number] | undefined;
async function waVersion(): Promise<[number, number, number] | undefined> {
  if (cachedVersion) return cachedVersion;
  // WhatsApp rejects outdated client versions with 405. Ask web.whatsapp.com first;
  // the Baileys version file on GitHub is no longer maintained (404 -> stale built-in version).
  for (const fetcher of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
    try {
      const v = await fetcher({});
      if (v.isLatest) { cachedVersion = v.version as [number, number, number]; break; }
    } catch { /* try the next source */ }
  }
  return cachedVersion;
}

function toMillis(ts: unknown): number {
  if (ts == null) return 0;
  if (typeof ts === 'object' && ts !== null && 'toNumber' in ts) return (ts as { toNumber(): number }).toNumber() * 1000;
  return Number(ts) * 1000;
}

/** Text of a message, also when wrapped (disappearing messages, own other device, ...). */
function textOf(m: proto.IMessage | null | undefined, depth = 0): string | null {
  if (!m || depth > 4) return null;
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  const inner = m.ephemeralMessage?.message ?? m.deviceSentMessage?.message ?? m.viewOnceMessage?.message
    ?? m.viewOnceMessageV2?.message ?? m.documentWithCaptionMessage?.message;
  if (inner) return textOf(inner, depth + 1);
  return m.imageMessage?.caption ?? m.videoMessage?.caption ?? null;
}

class Session {
  qr: string | null = null;
  private sock: WASocket | null = null;
  private stopped = false;
  private retries = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private replyJid: string | null = null;
  private readonly sentIds = new Set<string>();
  private readonly seen = new Set<string>();
  private readonly startedAt = Date.now();
  private needWelcome: boolean;
  private readonly ctl = new AbortController();
  private readonly link: Link<string>;
  private readonly bot: ReturnType<typeof createBot<string>>;
  private contactSync: Promise<{ total: number; named: number }> | null = null;
  private autoSynced = false;

  constructor(readonly userId: string, readonly numberId: string, readonly isPrimary: boolean, private readonly dirName: string, activeConversationId: string | null, wasLinked: boolean) {
    this.link = { userId, chatId: SELF, activeConversationId };
    this.needWelcome = !wasLinked;
    this.bot = createBot<string>(this.deps(), this.ctl.signal);
  }

  private deps(): BotDeps<string> {
    const base = depsFor('', 'whatsapp'); // shared parts: conversations list and Claude runs (WhatsApp chat style)
    return {
      ...base,
      typing: undefined,
      send: (_chat, text) => this.send(text),
      formatReply: (content) => toWhatsAppChunks(content),
      createConversation: async (userId) => (await query<{ id: string }>(
        `INSERT INTO conversations (user_id, title, metadata) VALUES ($1, 'WhatsApp-gesprek', '{"whatsapp": true}'::jsonb) RETURNING id`,
        [userId])).rows[0].id,
      markTelegram: async (id) => { await query(`UPDATE conversations SET metadata = metadata || '{"whatsapp": true}'::jsonb WHERE id = $1`, [id]); },
      savePairing: async () => undefined, // pairing is the QR scan
      checkPairCode: async () => false,
      // the primary number shares its active conversation with the other channel; extra numbers keep their own
      setActive: (userId, id) => this.isPrimary ? messenger.setActive(userId, 'whatsapp', id)
        : query('UPDATE whatsapp_numbers SET active_conversation_id = $2, updated_at = now() WHERE id = $1', [this.numberId, id]).then(() => undefined),
      getActive: (userId) => this.isPrimary ? messenger.getActive(userId, 'whatsapp')
        : query<{ active_conversation_id: string | null }>('SELECT active_conversation_id FROM whatsapp_numbers WHERE id = $1', [this.numberId]).then((r) => r.rows[0]?.active_conversation_id ?? null),
      relayTo: { command: 'telegram', send: (userId, text) => messenger.relay(userId, 'whatsapp', text) },
      afterReply: (userId, convId, q, a) => messenger.mirror(userId, 'whatsapp', convId, q, a),
      statusExtra: (userId) => messenger.otherStatusLine(userId, 'whatsapp'),
    };
  }

  get connected(): boolean { return !!this.sock?.user && !this.stopped; }

  private async toRow(c: Partial<Contact>): Promise<ContactRow | null> {
    if (!c.id) return null;
    const jid = jidNormalizedUser(c.id);
    const lid = c.lid ? jidNormalizedUser(c.lid) : jid.endsWith('@lid') ? jid : null;
    let phone = phoneOfJid(c.phoneNumber ? jidNormalizedUser(c.phoneNumber) : null) ?? phoneOfJid(jid);
    if (!phone && lid) {
      try { phone = phoneOfJid(await this.sock?.signalRepository.lidMapping.getPNForLID(lid) ?? null); } catch { /* unknown yet */ }
    }
    return { jid, lid, phone, name: c.name ?? null, notify: c.notify ?? c.verifiedName ?? null };
  }

  private async onContacts(list: Array<Partial<Contact>>): Promise<void> {
    const rows = (await Promise.all(list.map((c) => this.toRow(c)))).filter((r): r is ContactRow => r !== null);
    if (rows.length) await saveContacts(this.numberId, rows);
  }

  /** Pulls the address book from the phone (app-state snapshot). Only names and numbers. */
  syncContacts(): Promise<{ total: number; named: number }> {
    if (this.contactSync) return this.contactSync;
    const run = async () => {
      const sock = this.sock;
      if (!sock?.user || this.stopped) throw new Error('WhatsApp geen verbinding');
      await sock.resyncAppState(APP_STATE, true);
      // contacts known only by LID: ask the mapping store for their numbers
      const lids = await contactsWithoutPhone(this.numberId);
      if (lids.length) {
        const maps = (await sock.signalRepository.lidMapping.getPNsForLIDs(lids).catch(() => null)) ?? [];
        for (const m of maps) {
          const phone = phoneOfJid(jidNormalizedUser(m.pn));
          if (phone) await savePhoneForLid(this.numberId, jidNormalizedUser(m.lid), phone);
        }
      }
      return countContacts(this.numberId);
    };
    this.contactSync = run().finally(() => { this.contactSync = null; });
    return this.contactSync;
  }

  /** Markdown text from outside the bot (Claude, the other channel) to the user's own chat. */
  async sendExternal(content: string): Promise<void> {
    if (!this.connected) throw new Error('WhatsApp geen verbinding');
    for (const part of toWhatsAppChunks(content)) await this.send(part);
  }

  /** Plain message to someone else (no "Claude:" prefix): it comes from the user's own account. */
  async sendToNumber(number: string, content: string): Promise<void> {
    const sock = this.sock;
    if (!sock?.user || this.stopped) throw new Error('WhatsApp geen verbinding');
    const [hit] = (await sock.onWhatsApp(number)) ?? [];
    if (!hit?.exists) throw new Error(`+${number} staat niet op WhatsApp`);
    if (this.isSelf(hit.jid)) throw new Error('Dat is je eigen nummer; stuur zonder to naar je eigen chat');
    for (const part of toWhatsAppChunks(content, 4000)) {
      const sent = await sock.sendMessage(hit.jid, { text: part });
      if (sent?.key?.id) this.sentIds.add(sent.key.id);
    }
  }

  /** Photo (image/*) or document with caption; jid null = own chat (caption then gets the "Claude:" prefix). */
  async sendFile(number: string | null, f: MediaFile): Promise<void> {
    const sock = this.sock;
    if (!sock?.user || this.stopped) throw new Error('WhatsApp geen verbinding');
    let jid: string;
    let caption = f.caption?.trim() || undefined;
    if (number) {
      const [hit] = (await sock.onWhatsApp(number)) ?? [];
      if (!hit?.exists) throw new Error(`+${number} staat niet op WhatsApp`);
      if (this.isSelf(hit.jid)) throw new Error('Dat is je eigen nummer; stuur zonder to naar je eigen chat');
      jid = hit.jid;
    } else {
      jid = this.replyJid ?? jidNormalizedUser(sock.user.id);
      caption = REPLY_PREFIX + (caption ?? '');
    }
    if (caption && caption.length > 1000) caption = caption.slice(0, 997) + '...';
    const content = f.mimetype.startsWith('image/') && f.mimetype !== 'image/svg+xml'
      ? { image: f.data, mimetype: f.mimetype, caption }
      : { document: f.data, mimetype: f.mimetype, fileName: f.fileName, caption };
    const sent = await sock.sendMessage(jid, content);
    const id = sent?.key?.id;
    if (id) {
      this.sentIds.add(id);
      if (this.sentIds.size > 1000) this.sentIds.delete(this.sentIds.values().next().value as string);
    }
  }

  private async send(text: string): Promise<void> {
    const sock = this.sock;
    if (!sock?.user || this.stopped) return;
    const jid = this.replyJid ?? jidNormalizedUser(sock.user.id);
    const sent = await sock.sendMessage(jid, { text: REPLY_PREFIX + text });
    const id = sent?.key?.id;
    if (id) {
      this.sentIds.add(id);
      if (this.sentIds.size > 1000) this.sentIds.delete(this.sentIds.values().next().value as string);
    }
  }

  private isSelf(jid: string | null | undefined): boolean {
    const me = this.sock?.user;
    if (!jid || !me) return false;
    return areJidsSameUser(jid, me.id) || (!!me.lid && areJidsSameUser(jid, me.lid));
  }

  private async onMessage(m: WAMessage): Promise<void> {
    const key = m.key;
    if (key?.id && !key.fromMe) { await this.onIncoming(m); return; }
    if (!key?.fromMe || !key.id) return;
    if (this.sentIds.has(key.id) || this.seen.has(key.id)) return;
    this.seen.add(key.id);
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value as string);
    const chatJid = this.isSelf(key.remoteJid) ? key.remoteJid! : this.isSelf(key.remoteJidAlt) ? key.remoteJidAlt! : null;
    if (!chatJid) return; // a message to someone else: never touch it
    const ts = toMillis(m.messageTimestamp);
    if (ts && ts < Math.min(this.startedAt, Date.now()) - MAX_AGE_MS) return;
    const text = textOf(m.message)?.trim();
    if (!text || text.startsWith(REPLY_PREFIX.trim())) return; // own reply sent from elsewhere
    this.replyJid = chatJid;
    await this.bot.handleUpdate(this.link, { update_id: 0, message: { chat: { id: SELF, type: 'private' }, text } });
  }

  /**
   * A message from someone else. Only "eigen nummer" mode reacts; every decision goes through judgeIncoming
   * (numbers.ts) and is logged. Nothing is generated before the verdict is allow.
   */
  private async onIncoming(m: WAMessage): Promise<void> {
    const key = m.key;
    const rawJid = key.remoteJid;
    if (!key.id || !rawJid || rawJid === 'status@broadcast' || rawJid.endsWith('@newsletter') || rawJid.endsWith('@broadcast')) return;
    if (this.seen.has(key.id)) return;
    this.seen.add(key.id);
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value as string);
    const n = await getNumber(this.numberId);
    if (!n || n.mode !== 'own' || !n.own_enabled) return;
    const ts = toMillis(m.messageTimestamp);
    if (ts && ts < Math.min(this.startedAt, Date.now()) - MAX_AGE_MS) return;
    const text = textOf(m.message)?.trim();
    if (!text) return;
    const jid = jidNormalizedUser(rawJid);
    const isGroup = jid.endsWith('@g.us');
    const me = this.sock?.user;
    const ctx = m.message?.extendedTextMessage?.contextInfo;
    const myKeys = [me?.id, me?.lid].filter(Boolean).map((x) => jidNormalizedUser(x as string));
    const mentioned = isGroup && ((ctx?.mentionedJid ?? []).some((j) => myKeys.some((k) => areJidsSameUser(j, k)))
      || myKeys.some((k) => text.includes('@' + k.split('@')[0])));
    const cRow = isGroup ? null : (await query<{ phone: string | null; name: string | null; notify: string | null }>(
      'SELECT phone, name, notify FROM whatsapp_contacts WHERE number_id = $1 AND (jid = $2 OR lid = $2) LIMIT 1', [this.numberId, jid])).rows[0];
    const who = (isGroup ? m.pushName : (cRow?.name ?? cRow?.notify ?? m.pushName)) ?? phoneOfJid(jid) ?? jid.split('@')[0];
    const chatter = await query<{ status: string; id: string }>('SELECT status, id::text FROM whatsapp_chatters WHERE number_id = $1 AND jid = $2', [this.numberId, jid]);
    const verdict = judgeIncoming(n, { jid, phone: cRow?.phone ?? phoneOfJid(jid), isGroup, mentioned, sentToday: await sentToday(n.id),
      chatterStatus: chatter.rows[0]?.status ?? null, approveNew: n.approve_new });
    if (!verdict.allow) {
      if (verdict.reason === 'Wacht op goedkeuring') {
        await query(`INSERT INTO whatsapp_chatters (number_id, jid, name) VALUES ($1,$2,$3)
                     ON CONFLICT (number_id, jid) DO UPDATE SET status = 'pending' WHERE whatsapp_chatters.status = 'seen'`, [n.id, jid, who]);
      }
      await logOwn(n.id, { jid, name: who, outcome: 'blocked', reason: verdict.reason });
      await notifyEach(n, { name: who, outcome: 'blocked', reason: verdict.reason });
      return;
    }
    enqueueOwn(n.id, (cancelled) => this.answerOwn(n.id, jid, who, text, isGroup, cancelled));
  }

  private async answerOwn(numberId: string, jid: string, who: string, text: string, isGroup: boolean, cancelled: () => boolean): Promise<void> {
    const n = await getNumber(numberId);
    if (!n || n.mode !== 'own' || !n.own_enabled) return;
    const fail = async (reason: string) => { await logOwn(n.id, { jid, name: who, outcome: 'blocked', reason }); await notifyEach(n, { name: who, outcome: 'blocked', reason }); };
    try {
      const convId = await this.contactConversation(n, jid, who);
      const ans = await generateAnswer(n, convId, who, text, isGroup);
      // everything below is the last gate: re-read the switch and the limit right before sending
      const fresh = await getNumber(numberId);
      if (cancelled() || !fresh || !fresh.own_enabled || fresh.mode !== 'own') return fail('Geannuleerd (eigen nummer uitgezet)');
      if (fresh.daily_limit > 0 && (await sentToday(numberId)) >= fresh.daily_limit) return fail(`Daglimiet bereikt (${fresh.daily_limit})`);
      const body = ans.text.trim();
      if (!body) return fail('Leeg antwoord');
      const out = body;
      const sock = this.sock;
      if (!sock?.user || this.stopped) return fail('Geen verbinding');
      for (const part of toWhatsAppChunks(out, 4000)) {
        const sent = await sock.sendMessage(jid, { text: part });
        if (sent?.key?.id) this.sentIds.add(sent.key.id);
      }
      await logOwn(n.id, { jid, name: who, outcome: 'sent', text: out });
      await notifyEach(fresh, { name: who, outcome: 'sent', text: out });
    } catch (e) {
      await fail(`Fout: ${(e as Error).message}`.slice(0, 200));
    }
  }

  /** One conversation per contact, so context stays with that person and never mixes. */
  private async contactConversation(n: NumberRow, jid: string, who: string): Promise<string> {
    const r = await query<{ conversation_id: string | null }>('SELECT conversation_id FROM whatsapp_chatters WHERE number_id = $1 AND jid = $2', [n.id, jid]);
    if (r.rows[0]?.conversation_id) {
      const ok = await query('SELECT 1 FROM conversations WHERE id = $1 AND status != \'deleted\'', [r.rows[0].conversation_id]);
      if (ok.rowCount) return r.rows[0].conversation_id;
    }
    const id = (await query<{ id: string }>(
      `INSERT INTO conversations (user_id, title, metadata) VALUES ($1, $2, '{"whatsapp": true, "whatsapp_own": true}'::jsonb) RETURNING id`,
      [n.user_id, `WhatsApp: ${who}`.slice(0, 120)])).rows[0].id;
    await query(`INSERT INTO whatsapp_chatters (number_id, jid, name, status, conversation_id) VALUES ($1,$2,$3,'seen',$4)
                 ON CONFLICT (number_id, jid) DO UPDATE SET conversation_id = $4`, [n.id, jid, who, id]);
    return id;
  }

  /** Keep text of every chat for Claude's read access; never touches read status. */
  private store(messages: WAMessage[], names?: Map<string, string>): void {
    const rows = messages.map((m) => parseMessage(m, names?.get(m.key?.remoteJid ?? '') ?? null)).filter((r): r is NonNullable<typeof r> => !!r);
    if (rows.length) saveMessages(this.numberId, rows).catch((e) => console.error('[whatsapp] store messages failed:', (e as Error).message));
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    const dir = authDir(this.dirName);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    const version = await waVersion();
    if (this.stopped) return;
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      logger,
      browser: Browsers.ubuntu('Claude Chat'),
      markOnlineOnConnect: false, // keep notifications on the phone
      // recent history is delivered after (re)linking; only text is kept (services/whatsapp/messages.ts)
      syncFullHistory: true,
      shouldSyncHistoryMessage: () => true,
      getMessage: async () => undefined,
    });
    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (u) => {
      void (async () => {
        if (this.stopped || this.sock !== sock) return;
        if (u.isNewLogin) this.needWelcome = true;
        if (u.qr) {
          this.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 });
          await setStatus(this.numberId, 'qr', null);
        }
        if (u.connection === 'open') {
          this.qr = null;
          this.retries = 0;
          const me = sock.user;
          await query(`UPDATE whatsapp_numbers SET phone_jid = $2, phone_lid = $3, push_name = $4, status = 'ok', status_message = NULL,
                       updated_at = now() WHERE id = $1`,
          [this.numberId, me ? jidNormalizedUser(me.id) : null, me?.lid ? jidNormalizedUser(me.lid) : null, me?.name ?? me?.notify ?? null]);
          if (!this.autoSynced) {
            this.autoSynced = true;
            // first connection without an address book yet: fetch it in the background
            void countContacts(this.numberId).then((c) => (c.named === 0 ? this.syncContacts() : undefined))
              .catch((e) => console.error('[whatsapp] contact sync failed:', (e as Error).message));
          }
          if (this.needWelcome) {
            this.needWelcome = false;
            await this.send(TEXT.welcome.replace('Gekoppeld!', 'WhatsApp gekoppeld!') + '\n\nStuur je berichten hier, in je chat met jezelf.')
              .catch((e) => console.error('[whatsapp] welcome failed:', e));
          }
        }
        if (u.connection === 'close') await this.onClose(u.lastDisconnect?.error, state.creds.registered || !!state.creds.me);
      })().catch((e) => console.error('[whatsapp] connection update failed:', e));
    });
    sock.ev.on('messages.upsert', ({ messages }) => {
      this.store(messages);
      for (const m of messages) this.onMessage(m).catch((e) => console.error('[whatsapp] message failed:', e));
      // the name someone set on their own WhatsApp; their message itself is not read
      const seen = messages.filter((m) => !m.key?.fromMe && m.pushName && m.key?.remoteJid && !m.key.remoteJid.endsWith('@g.us'))
        .map((m) => ({ id: m.key.remoteJid!, phoneNumber: m.key.remoteJidAlt ?? undefined, notify: m.pushName! }));
      if (seen.length) this.onContacts(seen).catch((e) => console.error('[whatsapp] push names failed:', e));
    });
    sock.ev.on('contacts.upsert', (list) => { this.onContacts(list).catch((e) => console.error('[whatsapp] contacts failed:', e)); });
    sock.ev.on('contacts.update', (list) => { this.onContacts(list).catch((e) => console.error('[whatsapp] contacts failed:', e)); });
    sock.ev.on('messaging-history.set', ({ contacts, messages, chats }) => {
      const names = new Map<string, string>();
      for (const c of chats ?? []) { const n = (c as { name?: string | null }).name; if (c.id && n) names.set(c.id, n); }
      if (messages?.length) this.store(messages, names);
      if (contacts?.length) this.onContacts(contacts).catch((e) => console.error('[whatsapp] contacts failed:', e));
    });
    sock.ev.on('lid-mapping.update', (m) => {
      const phone = phoneOfJid(jidNormalizedUser(m.pn));
      if (phone) savePhoneForLid(this.numberId, jidNormalizedUser(m.lid), phone).catch(() => undefined);
    });
  }

  private async onClose(error: unknown, registered: boolean): Promise<void> {
    this.sock = null;
    if (this.stopped) return;
    const code = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
    if (code === DisconnectReason.loggedOut) {
      this.stopped = true;
      this.qr = null;
      await fs.rm(authDir(this.dirName), { recursive: true, force: true });
      await clearContacts(this.numberId);
      await clearMessages(this.numberId);
      await query(`UPDATE whatsapp_numbers SET enabled = false, own_enabled = false, phone_jid = NULL, phone_lid = NULL, push_name = NULL,
                   status = 'loggedout', status_message = 'Uitgelogd vanaf je telefoon. Koppel opnieuw met een nieuwe QR-code.',
                   updated_at = now() WHERE id = $1`, [this.numberId]);
      if (sessions.get(this.numberId) === this) sessions.delete(this.numberId);
      return;
    }
    if (code === DisconnectReason.connectionReplaced) {
      this.stopped = true;
      await setStatus(this.numberId, 'error', 'Deze koppeling is elders geopend. Zet WhatsApp uit en weer aan.');
      return;
    }
    if (!registered && code === DisconnectReason.timedOut) {
      this.stopped = true;
      this.qr = null;
      await setStatus(this.numberId, 'qr_expired', 'QR-code verlopen. Vraag een nieuwe aan.');
      return;
    }
    if (code === 405) cachedVersion = undefined; // outdated client version: fetch it again on the next attempt
    const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(MAX_RETRY_MS, 2000 * 2 ** this.retries++);
    if (registered) await setStatus(this.numberId, 'connecting', delay ? `Verbinding verbroken (${code ?? 'onbekend'}), nieuwe poging over ${Math.round(delay / 1000)} s.` : null);
    this.retryTimer = setTimeout(() => { this.start().catch((e) => this.fail(e)); }, delay);
  }

  fail(err: unknown): void {
    console.error('[whatsapp] session failed:', err);
    void reportError('connector', err, { where: 'whatsapp.session', connector: 'whatsapp' }, { userId: this.userId });
    void setStatus(this.numberId, 'error', `WhatsApp-sessie mislukt: ${(err as Error).message}`).catch(() => undefined);
  }

  stop(): void {
    this.stopped = true;
    this.ctl.abort();
    this.qr = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const s = this.sock;
    this.sock = null;
    try { s?.end(undefined); } catch { /* already closed */ }
  }

  /** Unlink the device on the phone as well. */
  async logout(): Promise<void> {
    const s = this.sock;
    this.stopped = true;
    this.ctl.abort();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    try { await s?.logout(); } catch { /* not connected: removing the keys is enough */ }
    this.sock = null;
  }
}

const sessions = new Map<string, Session>(); // key: number id
const reloads = new Map<string, Promise<void>>();

/** The session of a number; without numberId the primary number of the user. */
function pick(userId: string, numberId?: string): Session | undefined {
  if (numberId) { const s = sessions.get(numberId); return s && s.userId === userId ? s : undefined; }
  for (const s of sessions.values()) if (s.userId === userId && s.isPrimary) return s;
  return undefined;
}

export function whatsappConnected(userId: string, numberId?: string): boolean {
  return pick(userId, numberId)?.connected ?? false;
}

export async function whatsappSendSelf(userId: string, content: string, numberId?: string): Promise<void> {
  const s = pick(userId, numberId);
  if (!s) throw new Error('WhatsApp staat uit');
  await s.sendExternal(content);
}

export async function whatsappSyncContacts(userId: string, numberId?: string): Promise<{ total: number; named: number }> {
  const s = pick(userId, numberId);
  if (!s?.connected) throw new Error('WhatsApp geen verbinding');
  return s.syncContacts();
}

export interface MediaFile { data: Buffer; mimetype: string; fileName: string; caption?: string }

/** number null = the user's own chat. Claude's own sends always use the primary number. */
export async function whatsappSendFile(userId: string, number: string | null, f: MediaFile): Promise<void> {
  const s = pick(userId);
  if (!s) throw new Error('WhatsApp staat uit');
  await s.sendFile(number, f);
}

export async function whatsappSendTo(userId: string, number: string, content: string): Promise<void> {
  const s = pick(userId);
  if (!s) throw new Error('WhatsApp staat uit');
  await s.sendToNumber(number, content);
}

export function whatsappQr(userId: string, numberId?: string): string | null {
  return pick(userId, numberId)?.qr ?? null;
}

/** Run calls per number one after another. */
function serial(key: string, fn: () => Promise<void>): Promise<void> {
  const next = (reloads.get(key) ?? Promise.resolve()).then(fn);
  const tail = next.catch(() => undefined);
  reloads.set(key, tail);
  void tail.then(() => { if (reloads.get(key) === tail) reloads.delete(key); });
  return next;
}

/** (Re)start the session of one number from the saved settings. */
export function reloadWhatsApp(userId: string, numberId?: string): Promise<void> {
  return serial(numberId ?? `primary:${userId}`, async () => {
    const n = numberId ? await getNumber(numberId, userId)
      : (await query<NumberRow>('SELECT * FROM whatsapp_numbers WHERE user_id = $1 AND is_primary', [userId])).rows[0] ?? null;
    if (!n) return;
    sessions.get(n.id)?.stop();
    sessions.delete(n.id);
    if (!n.enabled) { await setStatus(n.id, 'off', null); return; }
    if (!n.phone_jid) await setStatus(n.id, 'connecting', null); // waiting for the first QR
    const s = new Session(userId, n.id, n.is_primary, n.auth_dir || n.id, n.active_conversation_id, !!n.phone_jid);
    sessions.set(n.id, s);
    s.start().catch((e) => s.fail(e));
  });
}

/** Log out on the phone, remove the keys and switch off (own mode off as well). */
export function unlinkWhatsApp(userId: string, numberId: string): Promise<void> {
  return serial(numberId, async () => {
    const n = await getNumber(numberId, userId);
    if (!n) return;
    const s = sessions.get(n.id);
    sessions.delete(n.id);
    if (s) await s.logout();
    await fs.rm(authDir(n.auth_dir || n.id), { recursive: true, force: true });
    await clearContacts(n.id);
    await clearMessages(n.id);
    await query(`UPDATE whatsapp_numbers SET enabled = false, own_enabled = false, phone_jid = NULL, phone_lid = NULL, push_name = NULL,
                 active_conversation_id = NULL, status = 'off', status_message = NULL, updated_at = now() WHERE id = $1`, [n.id]);
  });
}

/** Stop the session and delete the number (caller checks it is not primary and own mode is off). */
export async function removeWhatsAppNumber(userId: string, numberId: string): Promise<void> {
  await unlinkWhatsApp(userId, numberId);
  await query('DELETE FROM whatsapp_numbers WHERE id = $1 AND user_id = $2 AND NOT is_primary', [numberId, userId]);
}

export async function startWhatsApp(): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
    await fs.chmod(DATA_DIR, 0o700); // the keys must not be readable for Claude Code (runs as clauderunner)
    // only linked accounts reconnect at boot; an unscanned QR session does not linger after a restart
    await query(`UPDATE whatsapp_numbers SET status = 'off', status_message = NULL WHERE enabled AND phone_jid IS NULL`);
    await query('UPDATE whatsapp_numbers SET enabled = false WHERE enabled AND phone_jid IS NULL');
    const r = await query<{ id: string; user_id: string }>('SELECT id, user_id FROM whatsapp_numbers WHERE enabled AND phone_jid IS NOT NULL');
    for (const { id, user_id } of r.rows) await reloadWhatsApp(user_id, id);
    const { startOwnTimers } = await import('./own');
    startOwnTimers();
    // retention: 90 days, purged at start and then daily
    const purge = () => purgeOldMessages().catch((e) => console.error('[whatsapp] purge failed:', (e as Error).message));
    void purge();
    setInterval(purge, 24 * 3600_000).unref();
    if (r.rows.length) console.log(`✓ WhatsApp: ${r.rows.length} sessie(s) gestart`);
  } catch (err) {
    console.error('✗ WhatsApp start failed:', err);
    void reportError('connector', err, { where: 'whatsapp.start', connector: 'whatsapp' });
  }
}
