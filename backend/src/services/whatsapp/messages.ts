/**
 * WhatsApp message history for Claude (read only): text, captions and attachment names. No media.
 * Retention 90 days; everything of a user is removed on unlink. Strictly per user_id.
 */
import type { proto, WAMessage } from 'baileys';
import { query } from '../../db';

export const RETENTION_DAYS = 90;

export interface StoredMessage {
  chatJid: string; msgId: string; fromMe: boolean; senderJid: string | null; senderName: string | null;
  chatName: string | null; ts: Date; text: string; attachmentNames: string[]; isGroup: boolean;
}

export async function ensureMessagesSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS whatsapp_messages (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_jid TEXT NOT NULL, msg_id TEXT NOT NULL, from_me BOOLEAN NOT NULL DEFAULT false,
    sender_jid TEXT, sender_name TEXT, chat_name TEXT, ts TIMESTAMPTZ NOT NULL,
    text TEXT NOT NULL DEFAULT '', attachment_names TEXT[] NOT NULL DEFAULT '{}', is_group BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (user_id, chat_jid, msg_id))`);
  await query('ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS number_id UUID');
  await query('CREATE INDEX IF NOT EXISTS idx_wa_msgs_ts ON whatsapp_messages (ts)');
  await query("CREATE INDEX IF NOT EXISTS idx_wa_msgs_fts ON whatsapp_messages USING gin (to_tsvector('simple', text))");
}

function toDate(t: unknown): Date | null {
  if (t == null) return null;
  const n = typeof t === 'object' && 'toNumber' in (t as object) ? (t as { toNumber(): number }).toNumber() : Number(t);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : null;
}

function unwrap(m: proto.IMessage | null | undefined, depth = 0): proto.IMessage | null {
  if (!m || depth > 4) return null;
  const inner = m.ephemeralMessage?.message ?? m.deviceSentMessage?.message ?? m.viewOnceMessage?.message
    ?? m.viewOnceMessageV2?.message ?? m.documentWithCaptionMessage?.message ?? m.editedMessage?.message;
  return inner ? unwrap(inner, depth + 1) : m;
}

/** Text/caption plus attachment names of a message; media itself is never read. */
export function contentOf(msg: proto.IMessage | null | undefined): { text: string; attachments: string[] } | null {
  const m = unwrap(msg);
  if (!m) return null;
  const attachments: string[] = [];
  let text = m.conversation ?? m.extendedTextMessage?.text ?? '';
  if (m.imageMessage) { text = text || m.imageMessage.caption || ''; attachments.push('afbeelding'); }
  if (m.videoMessage) { text = text || m.videoMessage.caption || ''; attachments.push('video'); }
  if (m.documentMessage) { text = text || m.documentMessage.caption || ''; attachments.push(m.documentMessage.fileName || 'document'); }
  if (m.audioMessage) attachments.push(m.audioMessage.ptt ? 'spraakbericht' : 'audio');
  if (m.stickerMessage) attachments.push('sticker');
  text = text.trim();
  if (!text && !attachments.length) return null;
  return { text, attachments };
}

/** Parse a Baileys message; null for statuses, broadcasts, protocol/reaction messages and empty ones. */
export function parseMessage(m: WAMessage, chatName?: string | null): StoredMessage | null {
  const key = m.key;
  if (!key?.id || !key.remoteJid) return null;
  let chat = key.remoteJid;
  if (chat === 'status@broadcast' || chat.endsWith('@broadcast') || chat.endsWith('@newsletter')) return null;
  if (chat.endsWith('@lid') && key.remoteJidAlt?.endsWith('@s.whatsapp.net')) chat = key.remoteJidAlt;
  const c = contentOf(m.message);
  const ts = toDate(m.messageTimestamp);
  if (!c || !ts) return null;
  const isGroup = chat.endsWith('@g.us');
  const fromMe = !!key.fromMe;
  const sender = fromMe ? null : (key.participantAlt ?? key.participant ?? (isGroup ? null : chat));
  return {
    chatJid: chat, msgId: key.id, fromMe, senderJid: sender, senderName: fromMe ? null : (m.pushName || null),
    chatName: chatName ?? null, ts, text: c.text, attachmentNames: c.attachments, isGroup,
  };
}

export async function saveMessages(numberId: string, rows: StoredMessage[]): Promise<number> {
  const cutoff = Date.now() - RETENTION_DAYS * 86400_000;
  let n = 0;
  for (const r of rows) {
    if (r.ts.getTime() < cutoff) continue;
    await query(
      `INSERT INTO whatsapp_messages (number_id, user_id, chat_jid, msg_id, from_me, sender_jid, sender_name, chat_name, ts, text, attachment_names, is_group)
       SELECT $1,user_id,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11 FROM whatsapp_numbers WHERE id = $1
       ON CONFLICT (number_id, chat_jid, msg_id) DO UPDATE SET text = EXCLUDED.text, attachment_names = EXCLUDED.attachment_names,
         chat_name = COALESCE(EXCLUDED.chat_name, whatsapp_messages.chat_name), sender_name = COALESCE(EXCLUDED.sender_name, whatsapp_messages.sender_name)`,
      [numberId, r.chatJid, r.msgId, r.fromMe, r.senderJid, r.senderName, r.chatName, r.ts, r.text, r.attachmentNames, r.isGroup]);
    n++;
  }
  return n;
}

export async function clearMessages(numberId: string): Promise<void> {
  await query('DELETE FROM whatsapp_messages WHERE number_id = $1', [numberId]);
}

export async function purgeOldMessages(): Promise<number> {
  const r = await query(`DELETE FROM whatsapp_messages WHERE ts < now() - ($1 || ' days')::interval`, [String(RETENTION_DAYS)]);
  return r.rowCount ?? 0;
}

const clampLimit = (v: unknown, def: number, max: number) => Math.min(Math.max(Math.trunc(Number(v)) || def, 1), max);
const asDate = (v: unknown): Date | null => { if (!v) return null; const d = new Date(String(v)); return Number.isNaN(d.getTime()) ? null : d; };

const SEL = `chat_jid, msg_id, from_me, sender_jid, sender_name, ts, text, attachment_names, is_group`;

/** Chats with last message, name and count; resolves a chat by jid, number or (part of) name. */
export async function listChats(numberId: string, limit: unknown, q?: string) {
  const r = await query(
    `WITH g AS (
       SELECT chat_jid, is_group, count(*)::int AS messages, max(ts) AS last_ts,
              (array_agg(chat_name ORDER BY ts DESC) FILTER (WHERE chat_name IS NOT NULL))[1] AS chat_name,
              (array_agg(sender_name ORDER BY ts DESC) FILTER (WHERE sender_name IS NOT NULL AND NOT from_me))[1] AS sender_name
         FROM whatsapp_messages WHERE number_id = $1 GROUP BY chat_jid, is_group)
     SELECT g.chat_jid, g.is_group, g.messages, g.last_ts,
            COALESCE(g.chat_name, c.name, c.notify, g.sender_name, split_part(g.chat_jid, '@', 1)) AS name,
            l.text AS last_text, l.from_me AS last_from_me
       FROM g
       LEFT JOIN whatsapp_contacts c ON c.number_id = $1 AND (c.jid = g.chat_jid OR c.lid = g.chat_jid)
       JOIN LATERAL (SELECT text, from_me FROM whatsapp_messages m WHERE m.number_id = $1 AND m.chat_jid = g.chat_jid ORDER BY ts DESC LIMIT 1) l ON true
      WHERE $2::text IS NULL OR g.chat_jid ILIKE $2 OR COALESCE(g.chat_name, c.name, c.notify, g.sender_name, '') ILIKE $2
      ORDER BY g.last_ts DESC LIMIT $3`,
    [numberId, q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null, clampLimit(limit, 30, 200)]);
  return r.rows.map((x) => ({ chat: x.chat_jid, name: x.name, isGroup: x.is_group, messages: x.messages, lastAt: x.last_ts, lastText: String(x.last_text ?? '').slice(0, 200), lastFromMe: x.last_from_me }));
}

export async function listMessages(numberId: string, chat: string, p: { limit?: unknown; since?: unknown; before?: unknown }) {
  const r = await query(
    `SELECT ${SEL} FROM whatsapp_messages WHERE number_id = $1 AND chat_jid = $2
       AND ($3::timestamptz IS NULL OR ts >= $3) AND ($4::timestamptz IS NULL OR ts < $4)
     ORDER BY ts DESC LIMIT $5`,
    [numberId, chat, asDate(p.since), asDate(p.before), clampLimit(p.limit, 50, 500)]);
  return r.rows.reverse().map(shape);
}

export async function searchMessages(numberId: string, text: string, chat: string | null, limit: unknown) {
  const r = await query(
    `SELECT ${SEL} FROM whatsapp_messages WHERE number_id = $1 AND ($2::text IS NULL OR chat_jid = $2)
       AND (to_tsvector('simple', text) @@ plainto_tsquery('simple', $3) OR text ILIKE $4)
     ORDER BY ts DESC LIMIT $5`,
    [numberId, chat, text, `%${text.replace(/[%_\\]/g, '\\$&')}%`, clampLimit(limit, 30, 200)]);
  return r.rows.map(shape);
}

function shape(x: Record<string, unknown>) {
  return { chat: x.chat_jid, id: x.msg_id, at: x.ts, fromMe: x.from_me, sender: x.from_me ? 'ik' : (x.sender_name ?? x.sender_jid), senderJid: x.sender_jid, text: x.text, attachments: x.attachment_names, isGroup: x.is_group };
}
