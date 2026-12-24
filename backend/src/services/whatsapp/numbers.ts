/**
 * WhatsApp numbers: several linked numbers per user (table whatsapp_numbers, formerly whatsapp_links with one row
 * per user). Per number: who answers (Claude or one agent), the mode (own chat or "eigen nummer"), the guardrails
 * of that mode, and an optional pairing with a Telegram bot. The first number is_primary (the migrated link).
 */
import { query } from '../../db';
import { ensureContactsSchema } from './contacts';
import { ensureMessagesSchema } from './messages';

export type ContactMode = 'only' | 'except';
export type NotifyMode = 'each' | 'hourly' | 'daily';

export interface NumberRow {
  id: string; user_id: string; name: string; enabled: boolean; is_primary: boolean; auth_dir: string | null;
  phone_jid: string | null; phone_lid: string | null; push_name: string | null; active_conversation_id: string | null;
  status: string | null; status_message: string | null;
  agent_id: string | null; mode: 'self' | 'own'; own_enabled: boolean; own_prompt: string;
  contact_mode: ContactMode; contact_list: string[]; groups_enabled: boolean; groups_allowed: string[];
  daily_limit: number; notify_mode: NotifyMode; notify_channel: string | null; approve_new: boolean;
  telegram_bot_id: string | null;
}

export const NUMBER_COLS = `id, user_id, name, enabled, is_primary, auth_dir, phone_jid, phone_lid, push_name, active_conversation_id, status, status_message,
  agent_id, mode, own_enabled, own_prompt, contact_mode, contact_list, groups_enabled, groups_allowed, daily_limit, notify_mode, notify_channel,
  approve_new, telegram_bot_id`;

export async function ensureWhatsAppSchema(): Promise<void> {
  await query(`DO $$ BEGIN
    IF to_regclass('public.whatsapp_numbers') IS NULL AND to_regclass('public.whatsapp_links') IS NOT NULL THEN
      ALTER TABLE whatsapp_links RENAME TO whatsapp_numbers;
    END IF; END $$`);
  await query(`CREATE TABLE IF NOT EXISTS whatsapp_numbers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    phone_jid TEXT, phone_lid TEXT, push_name TEXT,
    active_conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
    status TEXT, status_message TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await query(`ALTER TABLE whatsapp_numbers
    ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid(),
    ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT 'Nummer',
    ADD COLUMN IF NOT EXISTS is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS auth_dir TEXT,
    ADD COLUMN IF NOT EXISTS agent_id UUID,
    ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'self',
    ADD COLUMN IF NOT EXISTS own_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS own_prompt TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS contact_mode TEXT NOT NULL DEFAULT 'except',
    ADD COLUMN IF NOT EXISTS contact_list JSONB NOT NULL DEFAULT '[]',
    ADD COLUMN IF NOT EXISTS groups_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS groups_allowed JSONB NOT NULL DEFAULT '[]',
    ADD COLUMN IF NOT EXISTS daily_limit INTEGER NOT NULL DEFAULT 20,
    ADD COLUMN IF NOT EXISTS notify_mode TEXT NOT NULL DEFAULT 'each',
    ADD COLUMN IF NOT EXISTS notify_channel TEXT,
    ADD COLUMN IF NOT EXISTS approve_new BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS telegram_bot_id UUID,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
  // the signature switch is gone: the bot writes as the owner (first person)
  await query(`ALTER TABLE whatsapp_numbers DROP COLUMN IF EXISTS signature`);
  // the old table had user_id as primary key: the existing link becomes the first (primary) number
  await query(`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_links_pkey' AND conrelid = 'public.whatsapp_numbers'::regclass) THEN
      UPDATE whatsapp_numbers SET id = gen_random_uuid() WHERE id IS NULL;
      ALTER TABLE whatsapp_numbers ALTER COLUMN id SET NOT NULL;
      ALTER TABLE whatsapp_numbers DROP CONSTRAINT whatsapp_links_pkey;
      ALTER TABLE whatsapp_numbers ADD PRIMARY KEY (id);
      UPDATE whatsapp_numbers SET is_primary = TRUE, name = 'Persoonlijk', auth_dir = user_id::text WHERE auth_dir IS NULL;
    END IF; END $$`);
  await query('CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_numbers_primary_idx ON whatsapp_numbers (user_id) WHERE is_primary');
  await query('CREATE INDEX IF NOT EXISTS whatsapp_numbers_user_idx ON whatsapp_numbers (user_id)');

  await query(`CREATE TABLE IF NOT EXISTS whatsapp_chatters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    number_id UUID NOT NULL REFERENCES whatsapp_numbers(id) ON DELETE CASCADE,
    jid TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied | revoked
    conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
    requested_at TIMESTAMPTZ NOT NULL DEFAULT now(), decided_at TIMESTAMPTZ,
    UNIQUE (number_id, jid))`);
  await query(`CREATE TABLE IF NOT EXISTS whatsapp_own_log (
    id BIGSERIAL PRIMARY KEY,
    number_id UUID NOT NULL REFERENCES whatsapp_numbers(id) ON DELETE CASCADE,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    jid TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL, -- sent | blocked
    reason TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
    notified BOOLEAN NOT NULL DEFAULT FALSE)`);
  await query('CREATE INDEX IF NOT EXISTS whatsapp_own_log_idx ON whatsapp_own_log (number_id, at DESC)');

  await ensureContactsSchema();
  await ensureMessagesSchema();
  // contacts and messages belong to a number now; existing rows to the user's primary number
  for (const t of ['whatsapp_contacts', 'whatsapp_messages']) {
    await query(`UPDATE ${t} x SET number_id = n.id FROM whatsapp_numbers n WHERE x.number_id IS NULL AND n.user_id = x.user_id AND n.is_primary`);
  }
  // old keys were per user; two numbers of one user may know the same contact
  await query(`ALTER TABLE whatsapp_contacts DROP CONSTRAINT IF EXISTS whatsapp_contacts_pkey`);
  await query(`ALTER TABLE whatsapp_messages DROP CONSTRAINT IF EXISTS whatsapp_messages_pkey`);
  await query('CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_contacts_number_jid ON whatsapp_contacts (number_id, jid)');
  await query('CREATE INDEX IF NOT EXISTS idx_wa_contacts_number_lid ON whatsapp_contacts (number_id, lid)');
  await query('CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_number_msg ON whatsapp_messages (number_id, chat_jid, msg_id)');
  await query('CREATE INDEX IF NOT EXISTS idx_wa_msgs_number_chat_ts ON whatsapp_messages (number_id, chat_jid, ts DESC)');
}

export async function primaryNumberId(userId: string): Promise<string | null> {
  const r = await query<{ id: string }>('SELECT id FROM whatsapp_numbers WHERE user_id = $1 ORDER BY is_primary DESC, created_at LIMIT 1', [userId]);
  return r.rows[0]?.id ?? null;
}

export async function getNumber(id: string, userId?: string): Promise<NumberRow | null> {
  const r = await query<NumberRow>(`SELECT ${NUMBER_COLS} FROM whatsapp_numbers WHERE id = $1 ${userId ? 'AND user_id = $2' : ''}`, userId ? [id, userId] : [id]);
  return r.rows[0] ?? null;
}

export async function listNumbers(userId: string): Promise<NumberRow[]> {
  return (await query<NumberRow>(`SELECT ${NUMBER_COLS} FROM whatsapp_numbers WHERE user_id = $1 ORDER BY is_primary DESC, created_at`, [userId])).rows;
}

/** The phone number of a jid ("31612345678@s.whatsapp.net" -> "31612345678"); lids stay as they are. */
export const jidKey = (jid: string): string => jid.split('@')[0].split(':')[0];

/** Entries in the contact list are numbers (digits only) or jids; compare on the digits part. */
/** Digits of a number as WhatsApp knows it: "+31 6 1234 5678", "0031612345678" and "06 12345678" all become 31612345678. */
export function normDigits(v: string): string {
  let d = jidKey(v).replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = '31' + d.slice(1);
  return d;
}

export function inList(list: string[], jid: string, phone?: string | null): boolean {
  const keys = new Set(list.map((x) => normDigits(String(x)) || String(x)));
  return keys.has(normDigits(jid) || jid) || (!!phone && keys.has(normDigits(phone)));
}

export type Verdict = { allow: true } | { allow: false; reason: string };

/**
 * Guardrails for an incoming message in "eigen nummer" mode, before anything is generated or sent.
 * Pure: counters come in as arguments so it can be tested without a database.
 */
export function judgeIncoming(n: Pick<NumberRow, 'own_enabled' | 'mode' | 'contact_mode' | 'contact_list' | 'groups_enabled' | 'groups_allowed' | 'daily_limit'>,
  m: { jid: string; phone?: string | null; isGroup: boolean; mentioned: boolean; sentToday: number; chatterStatus?: string | null; approveNew: boolean }): Verdict {
  if (n.mode !== 'own' || !n.own_enabled) return { allow: false, reason: 'Eigen nummer staat uit' };
  if (m.isGroup) {
    if (!n.groups_enabled) return { allow: false, reason: 'Groepen staan uit' };
    if (!inList(n.groups_allowed, m.jid)) return { allow: false, reason: 'Groep niet toegestaan' };
    if (!m.mentioned) return { allow: false, reason: 'Niet genoemd in de groep' };
  } else {
    const listed = inList(n.contact_list, m.jid, m.phone);
    if (n.contact_mode === 'only' && !listed) return { allow: false, reason: 'Niet op de lijst: alleen deze contacten' };
    if (n.contact_mode === 'except' && listed) return { allow: false, reason: 'Op de lijst: nooit antwoorden' };
    if (m.approveNew && m.chatterStatus !== 'approved') {
      return { allow: false, reason: m.chatterStatus === 'denied' || m.chatterStatus === 'revoked' ? 'Contact afgewezen' : 'Wacht op goedkeuring' };
    }
  }
  if (n.daily_limit > 0 && m.sentToday >= n.daily_limit) return { allow: false, reason: `Daglimiet bereikt (${n.daily_limit})` };
  return { allow: true };
}

/** Why "eigen nummer" may not be switched on yet; null = fine. */
export function enableBlocker(n: Pick<NumberRow, 'mode' | 'own_prompt' | 'notify_channel' | 'phone_jid'>): string | null {
  if (!n.phone_jid) return 'Dit nummer is nog niet gekoppeld';
  if (n.mode !== 'own') return 'Kies eerst de modus Eigen nummer';
  if (!n.own_prompt.trim()) return 'Vul eerst de stuurprompt in';
  if (!n.notify_channel) return 'Kies eerst een kanaal voor de meldingen';
  return null;
}
