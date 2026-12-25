/**
 * All Telegram bots of a user (the former personal bot is migrated into this table too). Per bot: token,
 * optional linked agents, chatters (the owner via a pair link, others via an invite link or approval) and options:
 * /resume-/nieuw-/status commands, full answers with code, WhatsApp link (relay, mirror, Claude may send).
 * Every approved chatter talks through createBot (bot.ts): own conversations under the owner, /resume to switch.
 * Without agents the chatter talks to Claude itself; with agents to those agents (@naam or the coordinator).
 */
import { query } from '../../db';
import { decrypt } from '../crypto';
import { getAuthStatus, runStructured } from '../claudeCode';
import { listAgents, type Agent } from '../agents';
import { characterBlock } from '../agentCharacter';
import { sendPushToUser } from '../pushNotifications';
import { waitForReply } from './manager';
import { agentChatPrompt, agentIdentity, stripOwnName, cleanAgentAnswer, parseMention, AGENT_TEXT, type AgentInfo, type Coordination } from './agentBot';
import { createBot, COMMANDS, type BotDeps, type Link, type TgUpdate } from './bot';
import { htmlToPlain } from './format';
import { classifyGroupMessage, isGroupChat, senderName, withSender, contextBlock, GROUP_COMMANDS, GROUP_CONTEXT_LIMIT, GROUP_PROMPT } from './groupFilter';
import { messengerPrompt } from '../messengerStyle';
import { accountEvents } from '../claudeAccounts';
import * as messenger from '../messenger';
import * as tg from './api';
import { imagesOf, saveImages } from './media';
import { isAdminRole } from '../../roles';

const POLL_TIMEOUT_SEC = 50;
const RETRY_MS = 30_000;

export async function ensureAgentBotSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS telegram_agent_bots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    bot_token_enc TEXT NOT NULL,
    bot_username TEXT,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    rate_per_hour INTEGER NOT NULL DEFAULT 20,
    update_offset BIGINT NOT NULL DEFAULT 0,
    status TEXT,
    status_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await query('CREATE INDEX IF NOT EXISTS telegram_agent_bots_user_idx ON telegram_agent_bots (user_id)');
  await query(`CREATE TABLE IF NOT EXISTS telegram_agent_bot_agents (
    bot_id UUID NOT NULL REFERENCES telegram_agent_bots(id) ON DELETE CASCADE,
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    PRIMARY KEY (bot_id, agent_id))`);
  await query(`CREATE TABLE IF NOT EXISTS telegram_agent_chatters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    bot_id UUID NOT NULL REFERENCES telegram_agent_bots(id) ON DELETE CASCADE,
    chat_id BIGINT NOT NULL,
    name TEXT NOT NULL,
    username TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
    requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at TIMESTAMPTZ,
    UNIQUE (bot_id, chat_id))`);
  await query(`CREATE TABLE IF NOT EXISTS telegram_agent_hits (
    chatter_id UUID NOT NULL REFERENCES telegram_agent_chatters(id) ON DELETE CASCADE,
    at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await query('CREATE INDEX IF NOT EXISTS telegram_agent_hits_idx ON telegram_agent_hits (chatter_id, at)');
  await query(`ALTER TABLE telegram_agent_bots
    ADD COLUMN IF NOT EXISTS avatar TEXT,
    ADD COLUMN IF NOT EXISTS opt_commands BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS opt_full BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS opt_messenger BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS opt_pre_message BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS leader_agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS owner_code TEXT,
    ADD COLUMN IF NOT EXISTS owner_code_expires TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS owner_code_attempts INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS invite_code TEXT,
    ADD COLUMN IF NOT EXISTS invite_code_expires TIMESTAMPTZ`);
  await query('ALTER TABLE telegram_agent_chatters ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE');
  // groups, invite limits (database/migrations/018_telegram_groups.sql)
  await query(`ALTER TABLE telegram_agent_bots
    ADD COLUMN IF NOT EXISTS opt_groups BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS opt_group_read BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS group_rate_per_hour INTEGER NOT NULL DEFAULT 30,
    ADD COLUMN IF NOT EXISTS invite_code_uses INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS invite_code_max_uses INTEGER`);
  await query(`ALTER TABLE telegram_agent_chatters ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'private'`);
  await query(`CREATE TABLE IF NOT EXISTS telegram_group_messages (
    id BIGSERIAL PRIMARY KEY,
    chatter_id UUID NOT NULL REFERENCES telegram_agent_chatters(id) ON DELETE CASCADE,
    sender TEXT NOT NULL, text TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await query('CREATE INDEX IF NOT EXISTS telegram_group_messages_idx ON telegram_group_messages (chatter_id, id)');
  await query(`ALTER TABLE telegram_links
    ADD COLUMN IF NOT EXISTS bot_id UUID REFERENCES telegram_agent_bots(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS migrated_at TIMESTAMPTZ`);
  await migratePersonalBots();
}

/** One time: every personal bot (telegram_links) becomes a normal bot with the owner as approved chatter. */
async function migratePersonalBots(): Promise<void> {
  const rows = (await query<{
    user_id: string; enabled: boolean; bot_token_enc: string; bot_username: string | null; chat_id: string | null; chat_name: string | null;
    active_conversation_id: string | null; update_offset: string; bot_name: string | null; bot_avatar: string | null; role: string;
  }>(`SELECT t.user_id, t.enabled, t.bot_token_enc, t.bot_username, t.chat_id, t.chat_name, t.active_conversation_id, t.update_offset,
             t.bot_name, t.bot_avatar, u.role
        FROM telegram_links t JOIN users u ON u.id = t.user_id
       WHERE t.bot_token_enc IS NOT NULL AND t.migrated_at IS NULL`)).rows;
  for (const r of rows) {
    const admin = r.role === 'admin';
    const bot = (await query<{ id: string }>(
      `INSERT INTO telegram_agent_bots (user_id, name, bot_token_enc, bot_username, enabled, rate_per_hour, update_offset, avatar,
                                        opt_commands, opt_full, opt_messenger)
       VALUES ($1, $2, $3, $4, $5, 0, $6, $7, TRUE, TRUE,
               NOT EXISTS (SELECT 1 FROM telegram_agent_bots WHERE user_id = $1 AND opt_messenger)) RETURNING id`,
      [r.user_id, r.bot_name || (admin ? 'Anthron' : (r.bot_username ? `@${r.bot_username}` : 'Telegram-bot')), r.bot_token_enc, r.bot_username,
        r.enabled, Number(r.update_offset ?? 0), r.bot_avatar || (admin ? '/anthron.webp' : null)])).rows[0];
    if (r.chat_id != null) {
      await query(`INSERT INTO telegram_agent_chatters (bot_id, chat_id, name, status, is_owner, decided_at, conversation_id)
                   VALUES ($1, $2, $3, 'approved', TRUE, now(), $4) ON CONFLICT (bot_id, chat_id) DO NOTHING`,
        [bot.id, r.chat_id, r.chat_name || 'Eigenaar', r.active_conversation_id]);
    }
    // the old poller in manager.ts stays off for this row (enabled false), the old columns stay for a rollback
    await query('UPDATE telegram_links SET bot_id = $2, migrated_at = now(), enabled = FALSE WHERE user_id = $1', [r.user_id, bot.id]);
    console.log(`✓ Telegram: persoonlijke bot van ${r.user_id} omgezet naar een gewone bot`);
  }
}

interface BotRow {
  id: string; user_id: string; name: string; bot_token_enc: string; enabled: boolean; rate_per_hour: number; update_offset: string;
  avatar: string | null; opt_commands: boolean; opt_full: boolean; opt_messenger: boolean; opt_pre_message: boolean; leader_agent_id: string | null;
  bot_username: string | null; opt_groups: boolean; opt_group_read: boolean; group_rate_per_hour: number;
  /** Telegram id of the bot itself (from getMe, set by the poller): recognises replies to the bot in groups */
  tgId?: number;
}
interface Chatter { id: string; chat_id: string; name: string; status: 'pending' | 'approved' | 'denied' | 'revoked'; is_owner: boolean; conversation_id: string | null; kind: 'private' | 'group' }
const BOT_COLUMNS = 'id, user_id, name, bot_token_enc, enabled, rate_per_hour, update_offset, avatar, opt_commands, opt_full, opt_messenger, opt_pre_message, leader_agent_id, bot_username, opt_groups, opt_group_read, group_rate_per_hour';

const COORD_SCHEMA = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['one', 'all'], description: 'all = the question is meant for everyone (introductions, who is here, everyone\'s view); one = pick the best agent(s)' },
    agents: { type: 'array', items: { type: 'string' }, description: 'mode one: slugs of the agents that answer (usually one, max 3); never empty when any agent fits even a little' },
    handoff: { type: 'string', description: 'mode one: one short Dutch line from the conversation leader, e.g. "Designer pakt dit op."' },
    answers: { type: 'array', items: { type: 'object', properties: { slug: { type: 'string' }, text: { type: 'string' } }, required: ['slug', 'text'] },
      description: 'mode all: per agent, in list order, a reply of 1 to 2 Dutch sentences in the first person, in the agent\'s own voice' },
    reason: { type: 'string', description: 'only when no agent fits at all: short friendly Dutch explanation ("wij")' },
  },
  required: ['mode', 'agents', 'reason'],
};

/** The conversation leader (a chosen agent, or Claude) decides who answers, or lets everyone answer briefly. */
export async function coordinate(ownerId: string, question: string, agents: AgentInfo[], leader?: string | null): Promise<Coordination> {
  const list = agents.map((a) => `- ${a.slug}: ${a.name}: ${a.description}`).join('\n');
  return runStructured<Coordination>(ownerId, {
    system: `Je bent ${leader ? `${leader}, de gespreksleider` : 'de gespreksleider'} van een team agents in een groepschat, als in een vergadering. `
      + 'Is de vraag aan iedereen gericht (voorstellen, wie zitten er in, wat doen jullie, ieders mening of status), kies dan mode all en schrijf per agent in answers een antwoord van 1 tot 2 zinnen in de ik-vorm, in de stem van die agent, met naam en taak. '
      + 'Anders mode one: kies de agent die het best past (meestal een, hooguit drie). Twijfel je, kies dan de best passende; laat agents alleen leeg als echt niemand er iets mee kan, en leg dan in reason vriendelijk uit waarom (namens "wij"). '
      + 'Zet in handoff een korte regel zoals "Hosting pakt dit op." Voer de vraag zelf niet uit.',
    prompt: `Agents:\n${list}\n\nVraag van de chatter:\n${question.slice(0, 4000)}`,
    schema: COORD_SCHEMA, model: 'haiku', timeoutMs: 90_000, action: 'telegram-agent',
  });
}

/** Without the coordinator (failure): questions to everyone are recognised by wording. */
const TO_EVERYONE = /\b(jullie|iedereen|allemaal|wie zitten|welke agents|stel(len)? (jullie|je) (jezelf |zich )?voor|voorstellen)\b/i;

async function botAgents(bot: { id: string; user_id: string }): Promise<Array<Agent>> {
  const linked = new Set((await query<{ agent_id: string }>('SELECT agent_id FROM telegram_agent_bot_agents WHERE bot_id = $1', [bot.id])).rows.map((r) => r.agent_id));
  return (await listAgents(bot.user_id)).filter((a) => linked.has(a.id) && a.is_active);
}

const MAX_AGENTS_PER_QUESTION = 3;
const LIST_LIMIT = 10;
const KNOWN_COMMANDS = new Set(['start', 'help', 'resume', 'open', 'gesprekken', 'nieuw', 'status', 'whatsapp']);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const MAX_OWNER_ATTEMPTS = 5;
const firstName = (n: string) => n.trim().split(/\s+/)[0] || n;

const getChatter = async (botId: string, chatId: number) => (await query<Chatter>(
  'SELECT id, chat_id, name, status, is_owner, conversation_id, kind FROM telegram_agent_chatters WHERE bot_id = $1 AND chat_id = $2', [botId, chatId])).rows[0] ?? null;
const chatterById = async (id: string) => (await query<Chatter>(
  'SELECT id, chat_id, name, status, is_owner, conversation_id, kind FROM telegram_agent_chatters WHERE id = $1', [id])).rows[0] ?? null;

export type InviteTtl = '1h' | '24h' | '7d' | 'none';
const TTL_SQL: Record<InviteTtl, string | null> = { '1h': '1 hour', '24h': '24 hours', '7d': '7 days', none: null };

/**
 * New link code for a bot: owner = single use, 15 minutes; invite = validity (1 hour, 24 hours default, 7 days or no end)
 * and an optional maximum number of uses, for several people.
 */
export async function newBotCode(botId: string, kind: 'owner' | 'invite', opts: { ttl?: InviteTtl; maxUses?: number | null } = {}): Promise<{ code: string; expiresAt: string | null }> {
  const { randomInt } = await import('crypto');
  const code = Array.from({ length: kind === 'owner' ? 6 : 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  if (kind === 'owner') {
    const r = await query<{ e: string }>(`UPDATE telegram_agent_bots SET owner_code = $2, owner_code_expires = now() + interval '15 minutes', owner_code_attempts = 0
        WHERE id = $1 RETURNING owner_code_expires AS e`, [botId, code]);
    return { code, expiresAt: new Date(r.rows[0].e).toISOString() };
  }
  const interval = TTL_SQL[opts.ttl ?? '24h'];
  const max = opts.maxUses && opts.maxUses > 0 ? Math.floor(opts.maxUses) : null;
  const r = await query<{ e: string | null }>(
    `UPDATE telegram_agent_bots SET invite_code = $2, invite_code_expires = CASE WHEN $3::text IS NULL THEN NULL ELSE now() + $3::interval END,
            invite_code_uses = 0, invite_code_max_uses = $4
      WHERE id = $1 RETURNING invite_code_expires AS e`, [botId, code, interval, max]);
  return { code, expiresAt: r.rows[0].e ? new Date(r.rows[0].e).toISOString() : null };
}

/** Which kind of code this is for the bot, or null. The owner code burns attempts and is single use. */
async function useCode(botId: string, raw: string): Promise<'owner' | 'invite' | null> {
  const code = raw.trim().toUpperCase();
  const inv = (await query<{ ok: boolean }>(
    `SELECT (invite_code = $2 AND (invite_code_expires IS NULL OR invite_code_expires > now())
             AND (invite_code_max_uses IS NULL OR invite_code_uses < invite_code_max_uses)) AS ok FROM telegram_agent_bots WHERE id = $1`, [botId, code])).rows[0];
  if (inv?.ok) return 'invite';
  const r = (await query<{ owner_code: string; expired: boolean; owner_code_attempts: number }>(
    `UPDATE telegram_agent_bots SET owner_code_attempts = owner_code_attempts + 1 WHERE id = $1 AND owner_code IS NOT NULL
     RETURNING owner_code, owner_code_expires < now() AS expired, owner_code_attempts`, [botId])).rows[0];
  if (!r) return null;
  if (r.expired || r.owner_code_attempts > MAX_OWNER_ATTEMPTS) {
    await query('UPDATE telegram_agent_bots SET owner_code = NULL, owner_code_expires = NULL WHERE id = $1', [botId]);
    return null;
  }
  if (r.owner_code !== code) return null;
  await query('UPDATE telegram_agent_bots SET owner_code = NULL, owner_code_expires = NULL, owner_code_attempts = 0 WHERE id = $1', [botId]);
  return 'owner';
}

/** A person joined via the invite link: counts as one use. False when the link ran out in the meantime (race). */
async function takeInvite(botId: string, raw: string): Promise<boolean> {
  return ((await query(
    `UPDATE telegram_agent_bots SET invite_code_uses = invite_code_uses + 1
      WHERE id = $1 AND invite_code = $2 AND (invite_code_expires IS NULL OR invite_code_expires > now())
        AND (invite_code_max_uses IS NULL OR invite_code_uses < invite_code_max_uses) RETURNING id`, [botId, raw.trim().toUpperCase()])).rowCount ?? 0) > 0;
}

async function allow(bot: BotRow, chatterId: string, limit = bot.rate_per_hour): Promise<boolean> {
  await query(`DELETE FROM telegram_agent_hits WHERE at < now() - interval '2 hours'`);
  const used = Number((await query<{ n: string }>(
    `SELECT count(*) AS n FROM telegram_agent_hits WHERE chatter_id = $1 AND at > now() - interval '1 hour'`, [chatterId])).rows[0].n);
  if (limit > 0 && used >= limit) return false;
  await query('INSERT INTO telegram_agent_hits (chatter_id) VALUES ($1)', [chatterId]);
  return true;
}

async function sendHtml(token: string, chatId: number, text: string, html?: boolean): Promise<void> {
  try { await tg.sendMessage(token, chatId, text, html); } catch (err) {
    if (!html || !(err instanceof tg.TelegramError) || err.status !== 400) throw err;
    await tg.sendMessage(token, chatId, htmlToPlain(text)); // Telegram refuses HTML it cannot parse
  }
}

type Started = { busy: true } | { busy: false; assistantMsgId: string };

/**
 * Deps for createBot; the link's userId is the chatter id. owner = the chatter who linked with the owner code:
 * no rate limit, all own conversations, and (opt_messenger) the WhatsApp link of the owner.
 */
function depsFor(bot: BotRow, token: string, owner: boolean, opts: { group?: boolean; whatsapp?: boolean } = {}): BotDeps<number> {
  const group = !!opts.group; // always guest rights, even when the owner asks in the group himself
  if (group) owner = false;
  const messengerOn = owner && bot.opt_messenger;
  const base = `c.user_id = $1 AND c.status != 'deleted' AND NOT (c.metadata ? 'isSystem')`;

  async function list(chatterId: string) {
    if (!owner) {
      return (await query<{ id: string; title: string; updated_at: string }>(
        `SELECT c.id, c.title, c.updated_at FROM conversations c WHERE ${base} AND c.metadata->>'telegram_chatter' = $2
          ORDER BY c.updated_at DESC LIMIT ${LIST_LIMIT}`, [bot.user_id, chatterId])).rows;
    }
    const ids = (await botAgents(bot)).map((a) => a.id);
    // never the conversations of other chatters of this bot
    const mine = `(c.metadata->>'telegram_chatter' IS NULL OR c.metadata->>'telegram_chatter' = $2)`;
    if (!ids.length) {
      return (await query<{ id: string; title: string; updated_at: string }>(
        `SELECT c.id, c.title, c.updated_at FROM conversations c WHERE ${base} AND ${mine}
          ORDER BY c.updated_at DESC LIMIT ${LIST_LIMIT}`, [bot.user_id, chatterId])).rows;
    }
    return (await query<{ id: string; title: string; updated_at: string }>(
      `SELECT c.id, c.title, c.updated_at FROM conversations c WHERE ${base} AND ${mine} AND (
          c.metadata->>'telegram_chatter' = $2
          OR c.metadata->>'delegated_agent_id' = ANY($3::text[])
          OR c.metadata->'telegram_agent_ids' ?| $3::text[]
          OR EXISTS (SELECT 1 FROM scheduled_tasks t WHERE t.id::text = c.metadata->>'task_id' AND t.agent_id::text = ANY($3::text[]))
          OR EXISTS (SELECT 1 FROM scheduled_tasks t WHERE t.id::text = c.metadata->>'task_id' AND t.telegram_bot_id = $4::uuid))
        ORDER BY c.updated_at DESC LIMIT ${LIST_LIMIT}`, [bot.user_id, chatterId, ids, bot.id])).rows;
  }

  async function startOnce(conv: { id: string; model: string; metadata: Record<string, unknown> }, role: string, language: string,
    text: string, prompt: string, agentId?: string, attachmentIds: string[] = []): Promise<Started> {
    const { startConversationRun } = await import('../../routes/stream');
    let full = prompt;
    if (group) {
      let ctx = '';
      if (bot.opt_group_read) {
        const rows = (await query<{ sender: string; text: string }>(
          `SELECT sender, text FROM (SELECT id, sender, text FROM telegram_group_messages WHERE chatter_id = $1 ORDER BY id DESC LIMIT ${GROUP_CONTEXT_LIMIT}) t ORDER BY id`,
          [String(conv.metadata?.telegram_chatter ?? '00000000-0000-0000-0000-000000000000')])).rows;
        ctx = contextBlock(rows);
      }
      full = [prompt, GROUP_PROMPT, ctx].filter(Boolean).join('\n\n');
    }
    return startConversationRun({ userId: bot.user_id, role: group ? 'user' : role, language, conv, userMessage: text, attachmentIds, appendSystemPrompt: full, agentId, guest: group });
  }

  return {
    send: (chatId, text, html) => sendHtml(token, chatId, text, html),
    typing: (chatId) => tg.sendTyping(token, chatId),
    preMessage: bot.opt_pre_message,
    botName: async () => bot.name,
    listConversations: list,
    createConversation: async (chatterId) => {
      const c = await chatterById(chatterId);
      const agentIds = (await botAgents(bot)).map((a) => a.id);
      const meta = { telegram: true, telegram_agent_bot: bot.id, telegram_bot_name: bot.name, telegram_chatter: chatterId,
        telegram_chatter_name: c?.name ?? '', ...(group ? { telegram_group: true } : {}), ...(agentIds.length ? { telegram_agent_ids: agentIds } : {}) };
      const title = owner && !agentIds.length ? 'Telegram-gesprek' : `${bot.name} · ${c?.name ?? 'Telegram'}`;
      return (await query<{ id: string }>('INSERT INTO conversations (user_id, title, metadata) VALUES ($1, $2, $3::jsonb) RETURNING id',
        [bot.user_id, title.slice(0, 200), JSON.stringify(meta)])).rows[0].id;
    },
    markTelegram: async (id) => { await query(`UPDATE conversations SET metadata = metadata || '{"telegram": true}'::jsonb WHERE id = $1`, [id]); },
    savePairing: async () => undefined, // pairing happens before createBot (owner or invite code)
    checkPairCode: async () => false,
    setActive: async (chatterId, id) => {
      if (messengerOn) await messenger.setActive(bot.user_id, 'telegram', id);
      await query('UPDATE telegram_agent_chatters SET conversation_id = $2 WHERE id = $1', [chatterId, id]);
    },
    getActive: async (chatterId) => (messengerOn
      ? messenger.getActive(bot.user_id, 'telegram')
      : (await chatterById(chatterId))?.conversation_id ?? null),
    ...(messengerOn ? {
      ...(opts.whatsapp ? { relayTo: { command: 'whatsapp', send: (_c: string, text: string) => messenger.relay(bot.user_id, 'telegram', text) } } : {}),
      afterReply: (_c: string, convId: string, q: string, a: string) => messenger.mirror(bot.user_id, 'telegram', convId, q, a),
      statusExtra: () => messenger.otherStatusLine(bot.user_id, 'telegram'),
    } : {}),
    startRun: async (chatterId, convId, text, notify, images) => {
      const fail = (m: string) => ({ ok: true as const, reply: Promise.reject(new Error(m)) });
      if ((await getAuthStatus(bot.user_id)) !== 'authenticated') {
        return fail(owner ? 'Je Claude-account is niet gekoppeld (web-app, Instellingen, Claude Code).' : 'De eigenaar van deze bot heeft Claude nu niet gekoppeld.');
      }
      const conv = (await query<{ id: string; model: string; metadata: Record<string, unknown> }>(
        `SELECT id, model, metadata FROM conversations WHERE id = $1 AND user_id = $2 AND status != 'deleted'`, [convId, bot.user_id])).rows[0];
      if (!conv || (!owner && conv.metadata?.telegram_chatter !== chatterId)) return fail('Gesprek niet gevonden. Kies er een met /resume of begin met /nieuw.');
      const chatter = await chatterById(chatterId);
      const who = group ? `de groep ${chatter?.name ?? ''}`.trim() : (chatter?.name ?? 'de gesprekspartner');
      const u = (await query<{ role: string; language: string | null; name: string | null }>('SELECT role, language, name FROM users WHERE id = $1', [bot.user_id])).rows[0];
      const role = owner ? (u?.role ?? 'user') : 'user';
      const language = u?.language ?? 'nl';
      const agents = await botAgents(bot);
      let attachmentIds: string[] = [];
      if (images?.length) {
        try { attachmentIds = await saveImages(token, bot.user_id, convId, images); } catch (e) { return fail((e as Error).message); }
      }

      const runClaude = async (question: string, extra = ''): Promise<string> => {
        const prompt = [bot.opt_full
          ? messengerPrompt('telegram', owner ? (u?.name ?? null) : who)
          : agentChatPrompt({ name: 'Claude', prompt: 'Je bent de assistent van de eigenaar van deze bot en helpt de gesprekspartner met zijn vraag.', knowledge: null }, who, bot.name), extra].filter(Boolean).join('\n\n');
        for (let attempt = 0; attempt < 8; attempt++) {
          const started = await startOnce(conv, role, language, question, prompt, undefined, attachmentIds);
          if (!started.busy) {
            const t = await waitForReply(started.assistantMsgId);
            return bot.opt_full ? t : cleanAgentAnswer(t);
          }
          await new Promise((r) => setTimeout(r, 4000));
        }
        throw new Error('gesprek is bezet');
      };

      if (!agents.length) {
        // Claude itself, like the personal bot used to be
        const prompt = bot.opt_full
          ? messengerPrompt('telegram', owner ? (u?.name ?? null) : who)
          : agentChatPrompt({ name: 'Claude', prompt: 'Je bent de assistent van de eigenaar van deze bot en helpt de gesprekspartner met zijn vraag.', knowledge: null }, who, bot.name);
        const onSwitch = (cid: string, note: string) => { if (cid === conv.id) notify?.(note); };
        accountEvents.on('switch', onSwitch);
        const started = await startOnce(conv, role, language, text, prompt, undefined, attachmentIds);
        if (started.busy) { accountEvents.off('switch', onSwitch); return { ok: false, busy: true }; }
        const reply = waitForReply(started.assistantMsgId).then((t) => (bot.opt_full ? t : cleanAgentAnswer(t)));
        void reply.catch(() => undefined).finally(() => accountEvents.off('switch', onSwitch));
        return { ok: true, reply };
      }

      // One or more agents: @naam, or the coordinator picks (a meeting); each answers in turn.
      const infos: AgentInfo[] = agents.map((a) => ({ id: a.id, name: a.name, slug: a.slug, description: a.description }));
      const runAgent = async (a: Agent, question: string): Promise<string> => {
        const solo = agents.length === 1;
        const team = solo ? '' : `In deze groepschat zitten ook je collega-agents: ${agents.filter((x) => x.id !== a.id).map((x) => `${x.name} (${x.description.slice(0, 80)})`).join('; ')}. `
          + 'Hoort een deel van de vraag echt bij een collega, sluit je antwoord dan af met een vraag aan die collega in de vorm "@Naam, kun jij ...?"; die antwoordt daarna zelf in de groep. Doe dat alleen als het nodig is.';
        const prompt = [bot.opt_full
          ? [agentIdentity(a.name, owner ? (u?.name?.split(/\s+/)[0] || who) : who, bot.name, solo), a.prompt.trim(), characterBlock(a).trim(),
            a.knowledge?.trim() ? `Wat je geleerd hebt:\n${a.knowledge.trim()}` : '',
            messengerPrompt('telegram', owner ? (u?.name ?? null) : who)].filter(Boolean).join('\n\n')
          : agentChatPrompt(a, who, bot.name, solo), team].filter(Boolean).join('\n\n');
        const model = ['haiku', 'sonnet', 'opus'].includes(a.model) ? a.model : conv.model;
        for (let attempt = 0; attempt < 8; attempt++) {
          const started = await startOnce({ ...conv, model }, role, language, question, prompt, a.id, attachmentIds);
          if (!started.busy) {
            const t = await waitForReply(started.assistantMsgId);
            return stripOwnName(bot.opt_full ? t : cleanAgentAnswer(t), a.name);
          }
          await new Promise((r) => setTimeout(r, 4000)); // the owner is typing in this conversation too
        }
        throw new Error('gesprek is bezet');
      };
      const leader = infos.find((x) => x.id === bot.leader_agent_id) ?? null;
      const named = (name: string, text: string) => (agents.length === 1 ? text : `**${name}**\n\n${text}`);
      const reply = (async (): Promise<string> => {
        let chosen: AgentInfo[] = [];
        let question = text;
        const parts: string[] = [];
        if (infos.length === 1) {
          chosen = infos;
          question = parseMention(text, infos).rest || text;
        } else {
          const m = parseMention(text, infos);
          if (m.unknown) return `Die agent ken ik niet. Beschikbaar: ${infos.map((a) => `@${a.name}`).join(', ')}.`;
          if (m.agent) {
            if (!m.rest) return AGENT_TEXT.emptyQuestion;
            chosen = [m.agent];
            question = m.rest;
          } else {
            let plan: Coordination | null = null;
            try { plan = await coordinate(bot.user_id, question, infos, leader?.name); } catch (err) {
              console.error('[telegram-bot] coordinate failed:', (err as Error).message);
            }
            const bySlug = new Map(infos.map((a) => [a.slug, a]));
            if (plan?.mode === 'all' && plan.answers?.length) {
              // everyone answers briefly, in the order of the bot's agents
              const bySlugAnswer = new Map(plan.answers.map((x) => [x.slug, x.text.trim()]));
              return infos.filter((a) => bySlugAnswer.get(a.slug)).map((a) => named(a.name, stripOwnName(bySlugAnswer.get(a.slug)!, a.name))).join('\n\n');
            }
            if (plan) {
              chosen = [...new Set(plan.agents)].map((s) => bySlug.get(s)).filter((a): a is AgentInfo => !!a).slice(0, MAX_AGENTS_PER_QUESTION);
              if (!chosen.length && plan.reason.trim()) return named(leader?.name ?? bot.name, plan.reason.trim());
              if (chosen.length && plan.handoff?.trim() && !(chosen.length === 1 && chosen[0].id === leader?.id)) parts.push(named(leader?.name ?? bot.name, plan.handoff.trim()));
            }
            if (!chosen.length) {
              // no coordinator: a question to everyone gets a short intro from each, otherwise the leader answers
              if (!plan && TO_EVERYONE.test(question)) {
                return infos.map((a) => named(a.name, `Ik ben ${a.name}. ${a.description.split(/(?<=[.!?])\s/)[0]}`)).join('\n\n');
              }
              if (leader) chosen = [leader];
              else {
                try {
                  return named('Claude', await runClaude(question, `Je bent de gespreksleider van deze groep met de agents ${infos.map((a) => `${a.name} (${a.description.slice(0, 80)})`).join('; ')}. Beantwoord de vraag zelf of zeg kort welke agent (met @Naam) het beste kan helpen.`));
                } catch (err) {
                  console.error('[telegram-bot] leader run failed:', (err as Error).message);
                  return AGENT_TEXT.failed;
                }
              }
            }
          }
        }
        // each chosen agent answers; an "@Collega, kun jij ...?" in an answer gets that colleague in (max 2 rounds)
        const queue: Array<{ info: AgentInfo; q: string }> = chosen.map((info) => ({ info, q: question }));
        const done = new Set<string>();
        let rounds = 0;
        while (queue.length) {
          const { info, q } = queue.shift()!;
          done.add(info.id);
          const a = agents.find((x) => x.id === info.id)!;
          let answer: string;
          try { answer = await runAgent(a, q); } catch (err) {
            console.error('[telegram-bot] agent run failed:', (err as Error).message);
            answer = AGENT_TEXT.failed;
          }
          parts.push(named(a.name, answer));
          if (agents.length > 1 && rounds < 2) {
            const next = parseMention(answer, infos.filter((x) => x.id !== info.id && !done.has(x.id))).agent;
            if (next && !queue.some((x) => x.info.id === next.id)) {
              rounds++;
              queue.push({ info: next, q: `${a.name} vraagt je in de groepschat: ${answer}\n\nDe oorspronkelijke vraag van ${who} was: ${question}` });
            }
          }
        }
        return parts.join('\n\n');
      })();
      return { ok: true, reply };
    },
  };
}

/** WhatsApp really linked (a number paired)? Only then /whatsapp is offered. */
export async function hasWhatsapp(userId: string): Promise<boolean> {
  try {
    return ((await query('SELECT 1 FROM whatsapp_numbers WHERE user_id = $1 AND phone_jid IS NOT NULL', [userId])).rowCount ?? 0) > 0;
  } catch { return false; }
}

async function welcome(bot: BotRow, c: Chatter, whatsapp = false): Promise<string> {
  const agents = await botAgents(bot);
  if (c.kind === 'group') {
    const who = agents.length === 1 ? `Je praat hier met ${agents[0].name}.` : agents.length > 1 ? `Je kunt een agent aanspreken met @naam: ${agents.map((a) => `@${a.name}`).join(', ')}.` : '';
    return [`Hoi, ik ben ${bot.name}. Roep me aan met @${bot.bot_username ?? bot.name}, reageer op een bericht van mij of gebruik een commando.`, who,
      'Ik heb in deze groep alleen gastrechten en alle berichten komen in één gedeeld gesprek.'].filter(Boolean).join('\n\n');
  }
  const lines = [`Welkom, ${firstName(c.name)}. Ik ben ${bot.name}.`];
  if (!agents.length) lines.push(c.is_owner ? 'Via mij praat je met Claude op de NAS.' : 'Via mij praat je met Claude, de assistent van de eigenaar.');
  else if (agents.length === 1) lines.push(`Je praat hier met ${agents[0].name}.`);
  else lines.push(`Je kunt een agent aanspreken met @naam: ${agents.map((a) => `@${a.name}`).join(', ')}. Zonder @naam kiest het team zelf wie antwoordt.`);
  if (bot.opt_commands) {
    lines.push('/resume — je recente gesprekken\n/resume <nr> — verder in een gesprek\n/nieuw — nieuw gesprek\n/status — welk gesprek actief is'
      + (c.is_owner && bot.opt_messenger && whatsapp ? '\n/whatsapp <tekst> — doorsturen naar je WhatsApp' : ''));
  }
  lines.push('Typ gewoon je bericht.');
  return lines.join('\n\n');
}

const commandsFor = (bot: BotRow, whatsapp: boolean) => (bot.opt_commands ? COMMANDS.filter((c) => (bot.opt_messenger && whatsapp) || c.command !== 'whatsapp') : []);

/** Handles one update: access (code, request, approval) here, the conversation itself in createBot. */
function createHandler(bot: BotRow, token: string, signal: AbortSignal) {
  const ownerBot = createBot<number>(depsFor(bot, token, true, { whatsapp: true }), signal);
  const guestBot = createBot<number>(depsFor(bot, token, false), signal);
  const groupBot = createBot<number>(depsFor(bot, token, false, { group: true }), signal);
  let wa: { at: number; v: boolean } = { at: 0, v: false };
  const hasWa = async () => { if (Date.now() - wa.at > 60_000) wa = { at: Date.now(), v: await hasWhatsapp(bot.user_id) }; return wa.v; };
  const links = new Map<string, Link<number>>();
  const send = (chatId: number, text: string) => (signal.aborted ? Promise.resolve() : sendHtml(token, chatId, text));
  const push = (body: string) => void sendPushToUser(bot.user_id, {
    title: `Telegram-bot ${bot.name}`, body, url: '/settings/telegram', tag: `tgbot-${bot.id}`,
  }).catch(() => undefined);

  /** A group asks for access (once): the owner approves in the app, in the same list as chatters. */
  const requestGroup = async (chatId: number, title: string): Promise<boolean> => {
    const r = await query(`INSERT INTO telegram_agent_chatters (bot_id, chat_id, name, kind) VALUES ($1,$2,$3,'group')
       ON CONFLICT (bot_id, chat_id) DO NOTHING RETURNING id`, [bot.id, chatId, title]);
    if (r.rows.length) push(`Groep ${title} vraagt toegang tot ${bot.name}.`);
    return r.rows.length > 0;
  };

  async function handleGroup(update: TgUpdate<number>): Promise<void> {
    const mcm = update.my_chat_member;
    if (mcm && isGroupChat(mcm.chat.type)) {
      const st = mcm.new_chat_member?.status;
      if (bot.opt_groups && (st === 'member' || st === 'administrator')) {
        const title = (mcm.chat.title ?? String(mcm.chat.id)).slice(0, 120);
        if (await requestGroup(mcm.chat.id, title)) await send(mcm.chat.id, AGENT_TEXT.requested);
      }
      return;
    }
    const msg = update.message;
    if (!msg?.text || !bot.opt_groups) return;
    const chatId = msg.chat.id;
    const verdict = classifyGroupMessage(msg, bot.bot_username ?? null, bot.tgId ?? null);
    if (verdict.kind === 'ignore') return;
    const title = (msg.chat.title ?? String(chatId)).slice(0, 120);
    const c = await getChatter(bot.id, chatId);
    if (!c) {
      if (verdict.kind !== 'addressed') return; // unknown group: only a real address creates a request
      if (await requestGroup(chatId, title)) await send(chatId, AGENT_TEXT.requested);
      return;
    }
    if (c.status === 'pending') { if (verdict.kind === 'addressed') await send(chatId, AGENT_TEXT.stillPending); return; }
    if (c.status !== 'approved') return;
    const who = senderName(msg.from);
    if (verdict.kind === 'context') {
      if (bot.opt_group_read) {
        await query('INSERT INTO telegram_group_messages (chatter_id, sender, text) VALUES ($1,$2,$3)', [c.id, who, verdict.text.slice(0, 1000)]);
        await query('DELETE FROM telegram_group_messages WHERE chatter_id = $1 AND id < (SELECT COALESCE(min(id), 0) FROM (SELECT id FROM telegram_group_messages WHERE chatter_id = $1 ORDER BY id DESC LIMIT $2) t)', [c.id, GROUP_CONTEXT_LIMIT]);
      }
      return;
    }
    const cmd = verdict.command;
    if (cmd === 'start' || cmd === 'help') return send(chatId, await welcome(bot, c));
    if (cmd && (!bot.opt_commands || !GROUP_COMMANDS.has(cmd))) return;
    if (!cmd && !(await allow(bot, c.id, bot.group_rate_per_hour))) return send(chatId, AGENT_TEXT.rateLimited);
    let link = links.get(c.id);
    if (!link || link.chatId !== chatId) { link = { userId: c.id, chatId, activeConversationId: c.conversation_id }; links.set(c.id, link); }
    const text = cmd ? verdict.text : withSender(who, verdict.text);
    return groupBot.handleUpdate(link, { ...update, message: { ...msg, text } });
  }

  const albumSeen = new Map<string, number>();
  /** True for every photo of an album after the first one (within a minute). */
  function albumRepeat(chatId: number, groupId: string | undefined): boolean {
    if (!groupId) return false;
    const now = Date.now();
    for (const [k, t] of albumSeen) if (now - t > 60_000) albumSeen.delete(k);
    const key = `${chatId}:${groupId}`;
    const seen = albumSeen.has(key);
    if (!seen) albumSeen.set(key, now);
    return seen;
  }

  return async function handleUpdate(update: TgUpdate<number>): Promise<void> {
    if (update.my_chat_member) return handleGroup(update);
    const msg = update.message;
    const hasImage = imagesOf(msg).length > 0;
    if ((!msg?.text && !(hasImage && msg)) || signal.aborted) return;
    if (msg.chat.type && msg.chat.type !== 'private') return (msg.text && isGroupChat(msg.chat.type)) ? handleGroup(update) : undefined;
    const chatId = msg.chat.id;
    const text = (msg.text ?? msg.caption ?? '').trim();
    const repeat = albumRepeat(chatId, msg.media_group_id); // 2nd..nth photo of an album: one question, one rate-limit hit, one reply
    const name = ([msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ') || msg.chat.username || String(chatId)).slice(0, 120);
    let c = await getChatter(bot.id, chatId);

    const start = /^\/start(?:@\S+)?\s+(\S+)\s*$/i.exec(text);
    if (start) {
      const kind = await useCode(bot.id, start[1]);
      if (kind === 'owner' || (kind === 'invite' && (!c || c.status === 'pending'))) {
        if (kind === 'invite' && !(await takeInvite(bot.id, start[1]))) return send(chatId, 'Deze uitnodiging is niet meer geldig.');
        c = (await query<Chatter>(
          `INSERT INTO telegram_agent_chatters (bot_id, chat_id, name, username, status, is_owner, decided_at)
           VALUES ($1, $2, $3, $4, 'approved', $5, now())
           ON CONFLICT (bot_id, chat_id) DO UPDATE SET status = 'approved', is_owner = telegram_agent_chatters.is_owner OR $5, decided_at = now()
           RETURNING id, chat_id, name, status, is_owner, conversation_id, kind`, [bot.id, chatId, name, msg.chat.username ?? null, kind === 'owner'])).rows[0];
        links.delete(c.id);
        if (kind === 'invite') push(`${name} is via je uitnodigingslink toegevoegd.`);
        return send(chatId, await welcome(bot, c, await hasWa()));
      }
    }

    if (!c) {
      const r = await query(`INSERT INTO telegram_agent_chatters (bot_id, chat_id, name, username) VALUES ($1,$2,$3,$4)
         ON CONFLICT (bot_id, chat_id) DO NOTHING RETURNING id`, [bot.id, chatId, name, msg.chat.username ?? null]);
      if (r.rows.length) push(`${name} vraagt toegang tot ${bot.name}.`);
      return repeat ? undefined : send(chatId, AGENT_TEXT.requested);
    }
    if (c.status === 'pending') return repeat ? undefined : send(chatId, AGENT_TEXT.stillPending);
    if (c.status !== 'approved') return; // denied or revoked: no answer, nothing runs

    const cmd = /^\/([a-z]+)(?:@\S+)?(?:\s|$)/i.exec(text)?.[1]?.toLowerCase() ?? null;
    if (cmd === 'start' || cmd === 'help') return send(chatId, await welcome(bot, c, await hasWa()));
    if (cmd && !bot.opt_commands) return; // commands off: one conversation, nothing else
    if (!repeat && !c.is_owner && !(cmd && KNOWN_COMMANDS.has(cmd)) && !(await allow(bot, c.id))) return send(chatId, AGENT_TEXT.rateLimited);

    let link = links.get(c.id);
    if (!link || link.chatId !== chatId) {
      link = { userId: c.id, chatId, activeConversationId: c.conversation_id };
      links.set(c.id, link);
    }
    return (c.is_owner ? ownerBot : guestBot).handleUpdate(link, update);
  };
}

interface Poller { stop(): void; done: Promise<void> }
const pollers = new Map<string, Poller>();
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
  const t = setTimeout(r, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
});
const setStatus = (id: string, status: string, message: string | null) =>
  query('UPDATE telegram_agent_bots SET status = $2, status_message = $3, updated_at = now() WHERE id = $1', [id, status, message]);

function startPoller(bot: BotRow, token: string): Poller {
  const ctl = new AbortController();
  const handle = createHandler(bot, token, ctl.signal);
  const loop = async () => {
    let offset = Number(bot.update_offset ?? 0);
    try {
      const me = await tg.getMe(token);
      bot.tgId = me.id;
      bot.bot_username = me.username;
      await query("UPDATE telegram_agent_bots SET bot_username = $2, status = 'ok', status_message = NULL WHERE id = $1", [bot.id, me.username]);
      await tg.setCommands(token, commandsFor(bot, await hasWhatsapp(bot.user_id))).catch(() => undefined);
      if (me.first_name !== bot.name) {
        // only when it differs: Telegram rate-limits these calls
        await tg.setProfile(token, bot.name, `Goedendag, ik ben ${bot.name}. Stuur me een bericht; de eigenaar laat je toe.`, `${bot.name} op Telegram.`)
          .catch((e) => console.error('[telegram-bot] setProfile failed:', (e as Error).message));
      }
    } catch (err) {
      await setStatus(bot.id, 'error', `Bot-token werkt niet: ${(err as Error).message}`);
      if (err instanceof tg.TelegramError && err.status === 401) return;
    }
    while (!ctl.signal.aborted) {
      try {
        const updates = await tg.getUpdates(token, offset, POLL_TIMEOUT_SEC, ctl.signal);
        for (const u of updates) {
          if (ctl.signal.aborted) break;
          offset = u.update_id + 1;
          await query('UPDATE telegram_agent_bots SET update_offset = $2 WHERE id = $1', [bot.id, offset]);
          await handle(u as TgUpdate<number>).catch((e) => console.error('[telegram-agent] update failed:', e));
        }
      } catch (err) {
        if (ctl.signal.aborted) break;
        if (err instanceof tg.TelegramError && err.status === 401) {
          await setStatus(bot.id, 'error', 'Bot-token ongeldig of ingetrokken. Plak een nieuwe token.');
          return;
        }
        const conflict = err instanceof tg.TelegramError && err.status === 409;
        await setStatus(bot.id, 'error', conflict
          ? 'Deze bot wordt ook ergens anders uitgelezen (409). Stop dat programma.'
          : `Telegram onbereikbaar: ${(err as Error).message}. Nieuwe poging over 30 s.`);
        await sleep(RETRY_MS, ctl.signal);
        if (!ctl.signal.aborted) await setStatus(bot.id, 'ok', null);
      }
    }
  };
  const done = loop().catch((err) => console.error('[telegram-agent] poller crashed:', err));
  return { stop: () => ctl.abort(), done };
}

const reloads = new Map<string, Promise<void>>();

/** (Re)start one bot from the saved settings; calls per bot run one after another. */
export function reloadAgentBot(botId: string): Promise<void> {
  const next = (reloads.get(botId) ?? Promise.resolve()).then(() => doReload(botId));
  const tail = next.catch(() => undefined);
  reloads.set(botId, tail);
  void tail.then(() => { if (reloads.get(botId) === tail) reloads.delete(botId); });
  return next;
}

async function doReload(botId: string): Promise<void> {
  const old = pollers.get(botId);
  if (old) { old.stop(); pollers.delete(botId); await old.done.catch(() => undefined); }
  const row = (await query<BotRow>(`SELECT ${BOT_COLUMNS} FROM telegram_agent_bots WHERE id = $1`, [botId])).rows[0];
  if (!row) return;
  if (!row.enabled) { await setStatus(botId, 'off', null); return; }
  pollers.set(botId, startPoller(row, decrypt(row.bot_token_enc)));
}

export async function stopAgentBot(botId: string): Promise<void> {
  const old = pollers.get(botId);
  if (old) { old.stop(); pollers.delete(botId); await old.done.catch(() => undefined); }
}

/** Message to a chatter from the bot (approval, refusal). Never throws. */
export async function notifyChatter(botId: string, chatId: number, text: string): Promise<void> {
  try {
    const r = (await query<{ bot_token_enc: string }>('SELECT bot_token_enc FROM telegram_agent_bots WHERE id = $1', [botId])).rows[0];
    if (r) await tg.sendMessage(decrypt(r.bot_token_enc), chatId, text);
  } catch (e) { console.error('[telegram-agent] notify failed:', (e as Error).message); }
}

export async function startAgentBots(): Promise<void> {
  try {
    const r = await query<{ id: string }>('SELECT id FROM telegram_agent_bots WHERE enabled = true');
    for (const { id } of r.rows) await reloadAgentBot(id);
    if (r.rows.length) console.log(`✓ Telegram-agentbots: ${r.rows.length} gestart`);
  } catch (err) { console.error('✗ Telegram-agentbots start failed:', err); }
}

export async function stopAllAgentBots(): Promise<void> {
  const all = [...pollers.values()];
  pollers.clear();
  for (const p of all) p.stop();
  await Promise.all(all.map((p) => p.done.catch(() => undefined)));
}
