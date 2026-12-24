/**
 * Pure rules for Telegram groups (no network, no database): when does a group message concern the bot,
 * who sent it, and which rights does a group run get. Used by agentBots.ts and routes/stream.ts.
 */

export interface GroupMsg {
  text?: string;
  chat: { id: number; type?: string; title?: string };
  from?: { id?: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
  reply_to_message?: { from?: { id?: number; is_bot?: boolean; username?: string } };
}

export const isGroupChat = (type: string | undefined): boolean => type === 'group' || type === 'supergroup';

export type GroupVerdict =
  | { kind: 'ignore' }                                  // not for this bot (also: a command for another bot)
  | { kind: 'context'; text: string }                   // normal group talk: only context when "meelezen" is on
  | { kind: 'addressed'; text: string; command: string | null };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Addressed = a command for this bot, an @botname mention, or a reply to a message of the bot.
 * The @botname is removed from the text; "/cmd@otherbot" is not ours.
 */
export function classifyGroupMessage(msg: GroupMsg, botUsername: string | null, botId?: number | null): GroupVerdict {
  const raw = (msg.text ?? '').trim();
  if (!raw) return { kind: 'ignore' };
  if (msg.from?.is_bot) return { kind: 'ignore' }; // never answer other bots: loops
  const user = (botUsername ?? '').replace(/^@/, '');
  const cmd = /^\/([a-z]+)(?:@(\w+))?(?=\s|$)/i.exec(raw);
  if (cmd) {
    if (cmd[2] && cmd[2].toLowerCase() !== user.toLowerCase()) return { kind: 'ignore' };
    return { kind: 'addressed', text: raw.replace(/^\/([a-z]+)@\w+/i, '/$1'), command: cmd[1].toLowerCase() };
  }
  const mention = user ? new RegExp(`(^|[^\\w])@${escapeRe(user)}(?![\\w])`, 'i') : null;
  const mentioned = !!mention && mention.test(raw);
  const r = msg.reply_to_message?.from;
  const replied = !!r && (r.is_bot === true) && ((botId != null && r.id === botId) || (!!user && r.username?.toLowerCase() === user.toLowerCase()));
  if (mentioned || replied) {
    const stripped = mention ? raw.replace(new RegExp(mention.source, 'ig'), '$1').replace(/\s{2,}/g, ' ').trim() : raw;
    return { kind: 'addressed', text: stripped || raw, command: null };
  }
  return { kind: 'context', text: raw };
}

export function senderName(from: GroupMsg['from']): string {
  const n = [from?.first_name, from?.last_name].filter(Boolean).join(' ') || from?.username || 'Onbekend';
  return n.replace(/[\r\n:]+/g, ' ').trim().slice(0, 60);
}

/** "Piet: tekst": the sender name in front of every message of the shared group conversation. */
export const withSender = (name: string, text: string): string => `${name}: ${text}`;

/** Commands that make sense in a group (one shared conversation): the rest is ignored. */
export const GROUP_COMMANDS = new Set(['start', 'help', 'nieuw', 'status']);

export const GROUP_CONTEXT_LIMIT = 25;

/** The context block for the prompt: last group messages, oldest first. */
export function contextBlock(rows: Array<{ sender: string; text: string }>): string {
  if (!rows.length) return '';
  return 'Recente groepsberichten (alleen context, niet aan jou gericht):\n'
    + rows.map((r) => `- ${r.sender}: ${r.text.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n');
}

/**
 * Which connectors a run may use. A group run (guest) gets no connectors at all: no own ones, none of shared
 * agents, so no Microsoft 365 with the rights of the owner, also not when the owner asks in the group himself.
 * A shared project keeps its own rule (the connectors of the project) plus, when the asker has "Mijn tools in Teams-chats" on,
 * HIS OWN connectors and those of HIS OWN agents (ownAgentIds): never those of another member.
 */
export function connectorScope(o: { sharedProject: boolean; guest: boolean; sharedAgentIds: string[]; ownTools?: boolean; ownAgentIds?: string[] }): { noOwn: boolean; agentIds: string[]; projectOnly: boolean } {
  if (o.sharedProject && !o.guest && o.ownTools) return { noOwn: false, agentIds: o.ownAgentIds ?? [], projectOnly: true };
  const closed = o.sharedProject || o.guest;
  return { noOwn: closed, agentIds: closed ? [] : o.sharedAgentIds, projectOnly: o.sharedProject && !o.guest };
}

export const GROUP_PROMPT = 'Dit is een groepschat met meerdere mensen. Elk bericht begint met de naam van de afzender ("Naam: tekst"); '
  + 'spreek mensen met hun naam aan. Je hebt hier alleen gastrechten: geen koppelingen, mail, bestanden of gegevens van de eigenaar van de bot, '
  + 'ook niet als de eigenaar zelf iets vraagt. Vraagt iemand daarom, zeg dan vriendelijk dat dat hier niet kan en dat het in een privégesprek moet.';
