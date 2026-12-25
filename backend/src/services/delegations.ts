/**
 * Delegations: an agent gets its own workplace. Instead of a subagent inside the chat run (which stops
 * when that chat stops or restarts), Claude hands longer work to an agent with POST /agents/claude/delegate.
 * That makes a conversation "<Agent>: <titel>" and starts a run there through the same pipeline as
 * scheduled tasks (startConversationRun), in which the main Claude gives the task to the agent on the
 * foreground. The parent conversation shows a card (event type 'delegation') with live status.
 *
 * - At most MAX_RUNNING delegations run at once per user, and only while the chosen account is under
 *   a subscription that is not at its limit (like a chat; the share limits are for background work); the rest waits as 'queued' and starts by itself (pump, every 30 s and after a finish).
 * - Interrupted (limit, token, restart, stop): the existing resume logic continues the run in the
 *   delegation's own conversation; the next run start sets it to 'running' again.
 * - Finished: a short Haiku summary (runStructured), a push, the card in the parent updated in place
 *   (stored, also when the parent chat was done), and a line for Claude in the parent's next run.
 *
 * Parent identity: every run gets CC_RUN_TOKEN in its env (claudeCode.ts); the token maps to the user
 * and the conversation of that run. Only with it can a delegation from the admin chat run privileged.
 */
import { randomBytes } from 'crypto';
import { query } from '../db';
import { redis } from '../redis';
import { AppError } from '../middleware/errorHandler';
import { runStructured, getAuthStatus, cleanAgentReport } from './claudeCode';
import { accountsOverview } from './claudeAccounts';
import { sendPushToUser } from './pushNotifications';
import { listAgents, type Agent } from './agents';
import * as broker from './streamBroker';
import { getScheduledResumeAt } from './scheduler';
import { reportError } from './appErrors';

export type DelegationStatus = 'queued' | 'running' | 'done' | 'failed' | 'interrupted' | 'stopped';
export const MAX_RUNNING = 3;
const PUMP_MS = 30_000;
const RUN_TOKEN_TTL_SEC = 24 * 3600;

export interface Delegation {
  id: string; user_id: string; agent_id: string | null; parent_conversation_id: string | null; conversation_id: string;
  title: string; status: DelegationStatus; result_summary: string | null; prompt: string;
  parent_message_id: string | null; privileged: boolean; error: string | null;
  created_at: string; started_at: string | null; finished_at: string | null; reported_at: string | null;
  open_points: string[]; open_resolved_at: string | null; nudges: number; status_at: string | null;
  /** latest interim report of an agent in the workplace, shown in the parent card while the workplace still runs */
  interim_summary: string | null;
  /** when the last interim report came in this round (null = none yet) */
  interim_at: string | null;
  /** when the parent was told this workplace waits too long for a report (null = not told this round) */
  wait_notified_at: string | null;
  /** round number: 1 at the start, +1 for every new round after done/failed/stopped */
  rounds: number;
}
const COLS = `id, user_id, agent_id, parent_conversation_id, conversation_id, title, status, result_summary, prompt,
  parent_message_id, privileged, error, created_at, started_at, finished_at, reported_at, open_points, open_resolved_at, nudges, status_at, interim_summary, interim_at, wait_notified_at, rounds`;
/** A workplace that stopped before its task was done is sent back this many times, then it counts as not finished. */
export const MAX_NUDGES = 2;
/** At most this many automatic wake-ups of one parent conversation per hour (no endless ping-pong). */
export const MAX_WAKES_PER_HOUR = 5;
/** A run that ended without its finish being handled (crash, lost event) is picked up after this long. */
const STALE_RUNNING_MS = 3 * 60_000;
/** An interrupted workplace without a planned resume is sent back after this long. */
const STALE_INTERRUPTED_MS = 15 * 60_000;
/** Open points of a workplace stay in front of Claude in the parent this long, unless resolved. */
const OPEN_POINTS_DAYS = 14;
const BOOT_AT = Date.now();
/** No interim or final report after this many minutes: the parent gets one notice (DELEGATION_WAIT_MIN, 0 = off). */
export function waitMinutes(raw: string | undefined = process.env.DELEGATION_WAIT_MIN): number {
  const n = raw === undefined || raw.trim() === '' ? 20 : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 24 * 60) : 20;
}

export async function ensureDelegationsSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS agent_delegations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
      parent_conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
      conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'interrupted', 'stopped')),
      result_summary TEXT,
      prompt TEXT NOT NULL,
      parent_message_id UUID,
      privileged BOOLEAN NOT NULL DEFAULT FALSE,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ,
      reported_at TIMESTAMPTZ
    )`);
  await query('CREATE INDEX IF NOT EXISTS agent_delegations_parent_idx ON agent_delegations (parent_conversation_id, created_at)');
  await query('CREATE INDEX IF NOT EXISTS agent_delegations_conv_idx ON agent_delegations (conversation_id)');
  await query("CREATE INDEX IF NOT EXISTS agent_delegations_open_idx ON agent_delegations (user_id) WHERE status IN ('queued', 'running')");
  // 'stopped' (user pressed Stop): widen the CHECK of older tables, idempotent
  const ck = await query<{ def: string }>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'agent_delegations'::regclass AND contype = 'c' AND conname = 'agent_delegations_status_check'`);
  if (ck.rows[0] && !ck.rows[0].def.includes("'stopped'")) {
    await query('ALTER TABLE agent_delegations DROP CONSTRAINT agent_delegations_status_check');
    await query("ALTER TABLE agent_delegations ADD CONSTRAINT agent_delegations_status_check CHECK (status IN ('queued', 'running', 'done', 'failed', 'interrupted', 'stopped'))");
  }
  // open points of the report, how often a stopped workplace was sent back, and when the status last changed
  await query(`ALTER TABLE agent_delegations ADD COLUMN IF NOT EXISTS open_points JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await query('ALTER TABLE agent_delegations ADD COLUMN IF NOT EXISTS open_resolved_at TIMESTAMPTZ');
  await query('ALTER TABLE agent_delegations ADD COLUMN IF NOT EXISTS nudges INT NOT NULL DEFAULT 0');
  await query('ALTER TABLE agent_delegations ADD COLUMN IF NOT EXISTS status_at TIMESTAMPTZ');
  await query('ALTER TABLE agent_delegations ADD COLUMN IF NOT EXISTS interim_summary TEXT');
  await query('ALTER TABLE agent_delegations ADD COLUMN IF NOT EXISTS interim_at TIMESTAMPTZ');
  await query('ALTER TABLE agent_delegations ADD COLUMN IF NOT EXISTS wait_notified_at TIMESTAMPTZ');
  await query('ALTER TABLE agent_delegations ADD COLUMN IF NOT EXISTS rounds INT NOT NULL DEFAULT 1');
  // Claude runs are children of the backend: a run still 'running' at boot died with the previous process.
  // resumeInterrupted continues it in its own conversation; that run start sets it to 'running' again.
  await query(`UPDATE agent_delegations SET status = 'interrupted', error = 'Onderbroken door een herstart', status_at = now() WHERE status = 'running'`);
}

// ── Run tokens: which run (user + conversation) calls the API ──
const runKey = (t: string) => `ccrun:${t}`;

export async function issueRunToken(userId: string, conversationId: string): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await redis.set(runKey(token), JSON.stringify({ userId, conversationId }), 'EX', RUN_TOKEN_TTL_SEC);
  return token;
}

export async function runTokenInfo(token: string): Promise<{ userId: string; conversationId: string } | null> {
  if (!token || token.length > 100) return null;
  const raw = await redis.get(runKey(token)).catch(() => null);
  if (!raw) return null;
  try { return JSON.parse(raw) as { userId: string; conversationId: string }; } catch { return null; }
}

// ── Live runs: the stream pipeline registers the running answer per conversation ──
// (so a card can go into the answer that is being written, and be updated there)
export interface LiveRun { assistantMsgId: string; inject: (ev: Record<string, unknown>) => void }
const liveRuns = new Map<string, LiveRun>();
export function registerLiveRun(conversationId: string, run: LiveRun): () => void {
  liveRuns.set(conversationId, run);
  return () => { if (liveRuns.get(conversationId) === run) liveRuns.delete(conversationId); };
}

/** The card event as stored in the parent's answer. */
function cardEvent(d: Delegation, agent: Pick<Agent, 'id' | 'name'> | null): Record<string, unknown> {
  return {
    type: 'delegation', delegationId: d.id, conversationId: d.conversation_id, title: d.title,
    agentId: agent?.id ?? d.agent_id, agentName: agent?.name ?? 'Agent', status: d.status,
    ...(d.result_summary ? { summary: d.result_summary } : {}),
    ...(d.interim_summary && (d.status === 'running' || d.status === 'interrupted') ? { interim: d.interim_summary } : {}), at: new Date(d.created_at).toISOString(),
    ...(d.finished_at ? { finishedAt: new Date(d.finished_at).toISOString() } : {}),
  };
}

/** Put the card in the parent: into the answer being written, or as its own stored message. */
async function placeCard(d: Delegation, agent: Agent): Promise<string | null> {
  if (!d.parent_conversation_id) return null;
  const live = liveRuns.get(d.parent_conversation_id);
  if (live) {
    live.inject(cardEvent(d, agent));
    return live.assistantMsgId;
  }
  const r = await query<{ id: string }>(
    `INSERT INTO messages (conversation_id, role, content, metadata) VALUES ($1, 'assistant', $2, $3::jsonb) RETURNING id`,
    [d.parent_conversation_id, JSON.stringify([cardEvent(d, agent)]), JSON.stringify({ delegation_id: d.id })]);
  broker.publish(d.parent_conversation_id, 'delegation', cardEvent(d, agent));
  return r.rows[0].id;
}

/** Update the stored card (status, summary) in place. Waits while that answer is still being finalised. */
async function updateCard(d: Delegation): Promise<void> {
  if (!d.parent_conversation_id) return;
  const agent = d.agent_id ? (await listAgents(d.user_id)).find((a) => a.id === d.agent_id) ?? null : null;
  const ev = cardEvent(d, agent);
  const live = liveRuns.get(d.parent_conversation_id);
  if (live && live.assistantMsgId === d.parent_message_id) { live.inject(ev); return; } // inject publishes too
  if (!d.parent_message_id) { broker.publish(d.parent_conversation_id, 'delegation', ev); return; }
  for (let i = 0; i < 20; i++) {
    const m = (await query<{ content: string; streaming: boolean }>(
      "SELECT content, COALESCE(metadata->>'streaming', 'false') = 'true' AS streaming FROM messages WHERE id = $1", [d.parent_message_id])).rows[0];
    if (!m) return;
    if (m.streaming) {
      // the run is finishing (its final write would overwrite ours) or it registers again: try once more shortly
      const again = liveRuns.get(d.parent_conversation_id);
      if (again && again.assistantMsgId === d.parent_message_id) { again.inject(ev); return; }
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    let events: Array<Record<string, unknown>>;
    try { events = JSON.parse(m.content); if (!Array.isArray(events)) return; } catch { return; }
    const i2 = events.findIndex((e) => e.type === 'delegation' && e.delegationId === d.id);
    if (i2 >= 0) events[i2] = { ...events[i2], ...ev }; else events.push(ev);
    await query('UPDATE messages SET content = $1 WHERE id = $2', [JSON.stringify(events), d.parent_message_id]);
    broker.publish(d.parent_conversation_id, 'delegation', ev); // open windows of the parent refresh the card
    return;
  }
}

// ── Create ──────────────────────────────────────────────────
export interface DelegateInput { agent: string; task: string; prompt: string; parentConversationId?: string | null }

async function findAgent(userId: string, name: string): Promise<Agent> {
  const n = name.trim().toLowerCase().replace(/^@/, '');
  const a = (await listAgents(userId)).find((x) => x.is_active && (x.slug === n || x.slug === `agent-${n}` || x.name.toLowerCase() === n));
  if (!a) throw new AppError(400, `Agent "${name}" niet gevonden of niet actief`);
  return a;
}

/**
 * Hand a task to an agent in its own conversation. `runConv` is the conversation of the calling run
 * (from its run token); without a token the parent must be named and belong to the user.
 */
export async function createDelegation(userId: string, b: DelegateInput, runConv: string | null, opts: { asAdmin?: boolean } = {}): Promise<Delegation> {
  const agent = await findAgent(userId, b.agent);
  const parentId = runConv ?? b.parentConversationId ?? null;
  if (b.parentConversationId && runConv && b.parentConversationId !== runConv) throw new AppError(400, 'parentConversationId hoort niet bij deze run');
  let parent: { id: string; model: string; metadata: Record<string, unknown>; title: string | null } | null = null;
  if (parentId) {
    parent = (await query<{ id: string; model: string; metadata: Record<string, unknown>; title: string | null }>(
      "SELECT id, model, metadata, title FROM conversations WHERE id = $1 AND user_id = $2 AND status != 'deleted'", [parentId, userId])).rows[0] ?? null;
    if (!parent) throw new AppError(404, 'Oudergesprek niet gevonden');
  }
  // no delegations from a workplace: collaboration there goes inline (Vraag aan / Overdracht aan)
  if (parent?.metadata?.delegation_id) throw new AppError(409, 'Dit gesprek is al een werkplek van een agent; werk hier inline samen met de Agent-tool');
  const open = (await query<{ n: string }>("SELECT count(*) AS n FROM agent_delegations WHERE user_id = $1 AND status IN ('queued', 'running')", [userId])).rows[0];
  if (Number(open?.n ?? 0) >= 20) throw new AppError(429, 'Er staan al 20 delegaties open');
  const role = (await query<{ role: string }>('SELECT role FROM users WHERE id = $1', [userId])).rows[0]?.role;
  // a delegation from the admin chat works in the admin workspace too (only with the run token of that chat)
  // asAdmin: set by trusted server code only (Coach build proposals), never from a request body. Without it the workplace of
  // an admin has the normal SAFETY_RULES: no project dir, no selfupdate ("Wijzigingen aan deze container kunnen alleen via de Admin Console").
  const privileged = role === 'admin' && ((!!runConv && parent?.metadata?.isSystem === true) || opts.asAdmin === true);
  const title = b.task.trim().replace(/\s+/g, ' ').slice(0, 80);
  const u = (await query<{ default_model: string | null }>('SELECT default_model FROM users WHERE id = $1', [userId])).rows[0];
  const id = (await query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0].id;
  const conv = (await query<{ id: string }>(
    `INSERT INTO conversations (user_id, title, model, metadata) VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
    [userId, `${agent.name}: ${title}`, parent?.model ?? u?.default_model ?? 'sonnet', JSON.stringify({
      delegation_id: id, delegated_agent_id: agent.id, parent_conversation_id: parent?.id ?? null, ...(privileged ? { delegated_privileged: true } : {}),
    })])).rows[0];
  const d = (await query<Delegation>(
    `INSERT INTO agent_delegations (id, user_id, agent_id, parent_conversation_id, conversation_id, title, prompt, privileged)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLS}`,
    [id, userId, agent.id, parent?.id ?? null, conv.id, title, b.prompt.trim(), privileged])).rows[0];
  const msgId = await placeCard(d, agent).catch((e) => { console.error('[delegations] card failed:', e); return null; });
  if (msgId) await query('UPDATE agent_delegations SET parent_message_id = $2 WHERE id = $1', [d.id, msgId]);
  void pump(userId);
  return { ...d, parent_message_id: msgId };
}

/**
 * A follow-up from the run of the parent chat: show the live card again at the bottom of the answer being written,
 * so it is visible that the agent is busy again (the first card is far up). Never twice in the same answer.
 * The card then follows the status in place (parent_message_id); the older card keeps polling by itself.
 */
export async function showCardAgain(userId: string, id: string, runConv: string): Promise<'added' | 'same' | 'none'> {
  const d = (await query<Delegation>(`SELECT ${COLS} FROM agent_delegations WHERE id = $1 AND user_id = $2`, [id, userId])).rows[0];
  if (!d || !d.parent_conversation_id || d.parent_conversation_id !== runConv) return 'none';
  const live = liveRuns.get(runConv);
  if (live && live.assistantMsgId === d.parent_message_id) return 'same'; // the card is already in this answer
  const agent = d.agent_id ? (await listAgents(userId)).find((a) => a.id === d.agent_id) ?? null : null;
  if (!agent) return 'none';
  const msgId = await placeCard(d, agent);
  if (msgId) await query('UPDATE agent_delegations SET parent_message_id = $2 WHERE id = $1', [d.id, msgId]);
  return msgId ? 'added' : 'none';
}


// ── Starting (queue) ────────────────────────────────────────
function prefixFor(d: Delegation, agent: Agent, parentTitle: string | null): string {
  return [
    `[Werkplek van ${agent.name}: deze opdracht is gedelegeerd${parentTitle ? ` vanuit het gesprek "${parentTitle}"` : ''}. De gebruiker kijkt niet live mee; vraag dus niets tussendoor, maar maak de taak zo goed mogelijk af. Is er voor iets ingrijpends een akkoord nodig, doe dat dan niet en zet het onder "Open punten" aan het eind.]`,
    `Regel: git push (ook via gh of een andere git-remote) en committen doe je alleen na een uitdrukkelijke opdracht van de Eigenaar in dit gesprek. Zonder die opdracht wordt een push geweigerd en gelogd (risico hoog); commit en push dan niet, maar zet het onder "Open punten".`,
    `Geef deze taak met de Agent-tool aan ${agent.name} (subagent_type "${agent.slug}"), op de voorgrond: gebruik geen run_in_background, wacht op het antwoord. Samenwerken met collega's (Vraag aan / Overdracht aan) handel je hier af zoals gewoonlijk, met de Agent-tool en SendMessage. Delegeer niet opnieuw via /agents/claude/delegate.`,
    `Is er een stopmoment, einddatum of afgesproken eindpunt bereikt, sluit dan meteen af met je eindverslag; geen extra rondes of nieuwe stappen.`,
    `Sluit je beurt pas af als het eindverslag van ${agent.name} binnen is; een beurt die eindigt terwijl ${agent.name} nog werkt, telt als niet afgerond en komt terug.`,
    `Vat het antwoord van ${agent.name} daarna niet opnieuw samen; sluit af met een kopje "Open punten" (wat nog een akkoord, keuze of uitrol vraagt), of "Open punten: geen".`,
  ].join('\n');
}

const starting = new Set<string>();

/** Start one queued delegation now (the caller checked the limits). */
async function startOne(d: Delegation): Promise<boolean> {
  if (starting.has(d.id)) return false;
  starting.add(d.id);
  try {
    const agent = d.agent_id ? (await listAgents(d.user_id)).find((a) => a.id === d.agent_id && a.is_active) ?? null : null;
    if (!agent) {
      await finish(d.id, 'failed', 'De agent bestaat niet meer of staat uit.', 'Agent niet gevonden');
      return false;
    }
    if (await getAuthStatus(d.user_id) !== 'authenticated') return false;
    const u = (await query<{ role: string; language: string | null }>('SELECT role, language FROM users WHERE id = $1 AND is_active = true', [d.user_id])).rows[0];
    const conv = (await query<{ id: string; model: string; metadata: Record<string, unknown> }>(
      "SELECT id, model, metadata FROM conversations WHERE id = $1 AND status != 'deleted'", [d.conversation_id])).rows[0];
    if (!u || !conv) { await finish(d.id, 'failed', 'Het gesprek van de werkplek is verwijderd.', 'Gesprek niet gevonden'); return false; }
    const parentTitle = d.parent_conversation_id
      ? (await query<{ title: string | null }>('SELECT title FROM conversations WHERE id = $1', [d.parent_conversation_id])).rows[0]?.title ?? null : null;
    // claim it first, so a second pump does not start it too
    const claimed = await query("UPDATE agent_delegations SET status = 'running', started_at = COALESCE(started_at, now()), status_at = now() WHERE id = $1 AND status = 'queued'", [d.id]);
    if (!claimed.rowCount) return false;
    const { startConversationRun } = await import('../routes/stream');
    const started = await startConversationRun({
      userId: d.user_id, role: u.role, language: u.language ?? 'nl', conv, attachmentIds: [], push: false,
      userMessage: d.prompt, promptPrefix: prefixFor(d, agent, parentTitle), auto: 'delegation',
    });
    if (started.busy) {
      await query("UPDATE agent_delegations SET status = 'queued' WHERE id = $1 AND status = 'running'", [d.id]);
      return false;
    }
    console.log(`[delegations] ${d.id.slice(0, 8)} gestart: ${agent.name}: ${d.title}`);
    return true;
  } catch (e) {
    console.error(`[delegations] start ${d.id} failed:`, (e as Error).message);
    void reportError('agent', e, { where: 'delegations.start', delegationId: d.id });
    await finish(d.id, 'failed', `Mislukt bij het starten: ${shortText((e as Error).message, 140)}`, (e as Error).message.slice(0, 500)).catch(() => {});
    return false;
  } finally {
    starting.delete(d.id);
  }
}

/** Pure (tested): how many queued delegations may start now. */
export function freeSlots(running: number, hasRoom: boolean, max = MAX_RUNNING): number {
  return hasRoom ? Math.max(0, max - running) : 0;
}

const pumping = new Set<string>();
/** Start queued delegations while there is room: under MAX_RUNNING running and the account under 80%. */
export async function pump(onlyUser?: string): Promise<void> {
  const users = onlyUser ? [onlyUser]
    : (await query<{ user_id: string }>("SELECT DISTINCT user_id FROM agent_delegations WHERE status = 'queued'")).rows.map((r) => r.user_id);
  for (const userId of users) {
    if (pumping.has(userId)) continue;
    pumping.add(userId);
    try {
      const queued = (await query<Delegation>(`SELECT ${COLS} FROM agent_delegations WHERE user_id = $1 AND status = 'queued' ORDER BY created_at LIMIT 10`, [userId])).rows;
      if (!queued.length) continue;
      const running = Number((await query<{ n: string }>("SELECT count(*) AS n FROM agent_delegations WHERE user_id = $1 AND status = 'running'", [userId])).rows[0]?.n ?? 0);
      // a delegation is work the user asked for in a chat: it runs like that chat would, so only when
      // every linked subscription is at its limit does it wait (the share limits are for background work)
      let free = freeSlots(running, (await accountsOverview(userId)).some((a) => !a.limited));
      for (const d of queued) {
        if (free <= 0) break;
        if (await startOne(d)) free--;
      }
    } catch (e) {
      console.error('[delegations] pump failed:', (e as Error).message);
    } finally {
      pumping.delete(userId);
    }
  }
}

// ── Hooks from the stream pipeline ──────────────────────────
/** A run starts in a workplace (also a resume after a limit or restart): it is running again. */
export async function onRunStarted(conversationId: string, metadata: Record<string, unknown>): Promise<void> {
  if (!metadata?.delegation_id) return;
  // also after done/failed: a steering message from the card starts a new round, the card shows it live again
  // a new round after done/failed/stopped: report again to the parent, recount the open points, restart the wait clock
  const d = (await query<Delegation>(`UPDATE agent_delegations SET status = 'running', error = NULL, finished_at = NULL, reported_at = NULL,
      started_at = COALESCE(started_at, now()), status_at = now(), interim_at = NULL, wait_notified_at = NULL,
      rounds = rounds + CASE WHEN status IN ('done', 'failed', 'stopped') THEN 1 ELSE 0 END,
      open_resolved_at = CASE WHEN status IN ('done', 'failed', 'stopped') THEN NULL ELSE open_resolved_at END
    WHERE id = $1 AND status IN ('queued', 'interrupted', 'done', 'failed', 'stopped') RETURNING ${COLS}`, [metadata.delegation_id]).catch(() => null))?.rows[0];
  // the card in the parent shows the new round live again instead of "Klaar"
  // not awaited: updateCard may wait for a streaming parent, the run must not wait for that
  if (d) void updateCard(d).catch((e) => console.error('[delegations] card update failed:', e));
}

const SUMMARY_SYSTEM = `Je vat het resultaat samen van werk dat een agent in een eigen werkplek deed, voor een kaartje en een pushmelding.
Schrijf in het Nederlands, in de ik-vorm namens de agent, zonder opmaak, emoji of aanhef.
summary: maximaal twee korte zinnen (samen hooguit 200 tekens) met de kern: wat er gedaan of gevonden is, met de belangrijkste getallen, en of er iets open staat.
finished: false als de taak niet af is: de agent werkt nog (ook op de achtergrond), het verslag van de agent ontbreekt of wordt nog verwacht ("ze werkt nog", "nog geen verslag ontvangen", "ik wacht op"), of het antwoord breekt halverwege af. true als er een eindverslag is, ook als er open punten zijn of iets mislukte en dat netjes gemeld is.
open_points: wat nog open staat en een actie, akkoord, keuze of uitrol vraagt, elk punt kort en op zichzelf leesbaar (hooguit 120 tekens), hooguit 5. Leeg als er niets open staat.`;
const SUMMARY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'finished', 'open_points'],
  properties: { summary: { type: 'string' }, finished: { type: 'boolean' }, open_points: { type: 'array', items: { type: 'string' } } },
};

/** Pure (tested): the report itself says the work is not done (agent still busy, report missing). Fallback when the summary model fails. */
export function looksUnfinished(text: string): boolean {
  const t = text.replace(/\s+/g, ' ');
  if (!t.trim()) return true;
  return /\b(ze|hij|het|de agent|\w+) (werkt|is) (nog|nog steeds) (bezig|door|aan het werk)\b|\b(werkt|draait) nog\b(?! niet)|\bnog geen (inhoudelijk |eind)?verslag\b|\bverslag (ontbreekt|komt nog|volgt nog)\b|\bik wacht (nog )?op (het|haar|zijn) (verslag|antwoord|resultaat)\b|\bop de achtergrond (bezig|gestart|verder)\b/i.test(t);
}

/** Pure (tested): open points as short clean lines (max 5, max 120 chars, no duplicates). */
export function cleanOpenPoints(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const x of list) {
    let p = String(x ?? '').replace(/[*_`]+/g, '').replace(/\s+/g, ' ').replace(/^(?:[-•]|\d+[.)])\s+/, '').trim();
    if (p.length > 120) p = p.slice(0, 119).trimEnd() + '…';
    if (p && !/^(geen|niets|n\.?v\.?t\.?)\.?$/i.test(p) && !out.some((o) => o.toLowerCase() === p.toLowerCase())) out.push(p);
    if (out.length >= 5) break;
  }
  return out;
}

function answerText(content: string): string {
  if (!content.startsWith('[')) return content;
  try {
    const ev = JSON.parse(content) as Array<{ type: string; text?: string; content?: string }>;
    return ev.map((e) => (e.type === 'text' ? e.text : e.type === 'agent_result' ? e.content : '') ?? '').filter(Boolean).join('\n\n');
  } catch { return content; }
}
function shortText(t: string, max = 200): string {
  const plain = t.replace(/```[\s\S]*?```/g, ' ').replace(/[#*_`>|]+/g, '').replace(/\s+/g, ' ').trim();
  return plain.length > max ? plain.slice(0, max - 1).trimEnd() + '…' : plain;
}

/**
 * An agent in a workplace delivered its report while the workplace run goes on (the coordinator sends it back, or
 * collaborates further): show that report in the parent card right away instead of at the very end.
 * Skips errors and the placeholder results. Never throws.
 */
export async function reportInterim(convId: string, content: string, isError: boolean): Promise<void> {
  try {
    if (isError) return;
    const text = shortText(cleanAgentReport(content ?? ''), 220);
    if (text.length < 20 || /^Klaar\. Het verslag staat/i.test(text) || /^Bericht doorgegeven/i.test(text)) return;
    const d = (await query<Delegation>(
      `UPDATE agent_delegations SET interim_summary = $2, interim_at = now(), wait_notified_at = NULL WHERE conversation_id = $1 AND status = 'running' RETURNING ${COLS}`, [convId, text])).rows[0];
    if (d) await updateCard(d);
  } catch (e) { console.error('[delegations] interim report failed:', (e as Error).message); }
}

/** Pure (tested): an agent in this answer stopped without a result (limit, token, restart): it resumes later. */
export function hasCutOffAgent(content: string): boolean {
  if (!content.startsWith('[')) return false;
  try {
    const ev = JSON.parse(content) as Array<Record<string, unknown>>;
    const starts = ev.filter((e) => e.type === 'agent_start');
    if (!starts.length) return false;
    const last = new Map<string, Record<string, unknown>>();
    for (const s of starts) last.set(String(s.ccAgentId ?? s.agentId ?? s.toolUseId), s);
    return [...last.values()].some((s) => {
      const r = ev.find((e) => e.type === 'agent_result' && e.toolUseId === s.toolUseId);
      return !r || (r.isError === true && /^onderbroken$/i.test(String(r.content ?? '').trim()));
    });
  } catch { return false; }
}

async function finish(id: string, status: DelegationStatus, summary: string | null, error: string | null): Promise<Delegation | null> {
  const d = (await query<Delegation>(
    `UPDATE agent_delegations SET status = $2, result_summary = COALESCE($3, result_summary), error = $4, status_at = now(),
       finished_at = CASE WHEN $2 IN ('done', 'failed', 'stopped') THEN now() ELSE finished_at END
     WHERE id = $1 RETURNING ${COLS}`, [id, status, summary, error])).rows[0] ?? null;
  if (d) await updateCard(d).catch((e) => console.error('[delegations] card update failed:', e));
  return d;
}

/** Stop a workplace: abort the run, leave the queue, cancel planned resumes, end status 'stopped'. Null when not found. */
export async function stopDelegation(userId: string, id: string): Promise<{ status: DelegationStatus; wasRunning: boolean } | null> {
  const d = (await query<Delegation>(`SELECT ${COLS} FROM agent_delegations WHERE id = $1 AND user_id = $2`, [id, userId])).rows[0];
  if (!d) return null;
  if (d.status === 'done' || d.status === 'failed' || d.status === 'stopped') return { status: d.status, wasRunning: false };
  // status first: onRunFinished then ignores the aborted run, and the pump no longer sees it as queued
  const upd = await query("UPDATE agent_delegations SET status = 'stopped' WHERE id = $1 AND status IN ('queued', 'running', 'interrupted')", [id]);
  if (!upd.rowCount) return { status: d.status, wasRunning: false };
  // queue first: the abort ends the run, and drainQueue must not start a waiting message after it
  await query('DELETE FROM message_queue WHERE conversation_id = $1', [d.conversation_id]).catch(() => {});
  const { stopConversation } = await import('../routes/stream');
  const wasRunning = await stopConversation(d.conversation_id).catch(() => false);
  const done = await finish(d.id, 'stopped', 'Gestopt door gebruiker.', 'Gestopt door gebruiker');
  void pump().catch(() => {}); // a slot came free
  return { status: done?.status ?? 'stopped', wasRunning };
}

export interface FinishedRun { convId: string; userId: string; assistantMsgId: string; failed: boolean; limitHit: boolean; aborted: boolean; error: string }

/** Called after every run; only acts in a workplace with a delegation that is running. Never throws. */
/** A newer round already started or waits in the queue of this workplace: an older run must not close the delegation. */
async function newerRoundPending(convId: string, assistantMsgId: string): Promise<boolean> {
  const r = await query<{ n: string }>(
    `SELECT (SELECT count(*) FROM messages WHERE conversation_id = $1 AND role = 'assistant' AND id <> $2
               AND created_at > COALESCE((SELECT created_at FROM messages WHERE id = $2), '-infinity'))
          + (SELECT count(*) FROM message_queue WHERE conversation_id = $1) AS n`, [convId, assistantMsgId]).catch(() => null);
  return Number(r?.rows[0]?.n ?? 0) > 0;
}

/**
 * Did a build assignment deliver? Builder's report starts with "Live: ja", or "Live: nee, uitrol nodig: wachtrij #N" / "klaargezet voor uitrol (wachtrij #N)".
 * A refusal ("kunnen alleen via de Admin Console"), "niet in de wachtrij" or a report without either is not a delivery.
 */
export function deliveredSomething(text: string): boolean {
  if (!text.trim()) return false;
  if (/kunnen alleen via de Admin Console|niet in de wachtrij/i.test(text)) return false;
  return /Live:\s*ja\b/i.test(text) || /wachtrij\s*#\s*\d+/i.test(text);
}

export async function onRunFinished(f: FinishedRun): Promise<void> {
  try {
    const d = (await query<Delegation>(`SELECT ${COLS} FROM agent_delegations WHERE conversation_id = $1 AND status IN ('running', 'interrupted')`, [f.convId])).rows[0];
    if (!d) return;
    // a revision or steering round is already on its way: that run closes the delegation, not this one
    if (await newerRoundPending(f.convId, f.assistantMsgId)) return;
    const msg = (await query<{ content: string }>('SELECT content FROM messages WHERE id = $1', [f.assistantMsgId])).rows[0];
    const content = msg?.content ?? '';
    if (f.limitHit || f.aborted || hasCutOffAgent(content)) {
      // the limit resume, the agent resume or "Verder" in the workplace continue it
      await finish(d.id, 'interrupted', null, f.limitHit ? 'Gebruikslimiet' : f.aborted ? 'Gestopt' : 'Agent onderbroken');
    } else if (f.failed) {
      const done = await finish(d.id, 'failed', `Mislukt: ${shortText(f.error || 'onbekende fout', 160)}`, f.error.slice(0, 500));
      if (done) { await notify(done, true); await wakeParent(done, 'mislukt'); }
    } else {
      const text = answerText(content).trim();
      let summary = text ? shortText(text) : 'Gestopt zonder antwoord.';
      let finished = !looksUnfinished(text);
      let openPoints: string[] = [];
      if (text) {
        try {
          const agent = d.agent_id ? (await listAgents(d.user_id)).find((a) => a.id === d.agent_id) : undefined;
          const out = await runStructured<{ summary: string; finished: boolean; open_points: string[] }>(d.user_id, {
            system: SUMMARY_SYSTEM, schema: SUMMARY_SCHEMA, model: 'haiku', timeoutMs: 90_000, action: 'delegation_summary',
            prompt: `Agent: ${agent?.name ?? 'agent'}\nTaak: ${d.title}\n\nAntwoord:\n${text.slice(-12_000)}`,
          });
          if (out.summary?.trim()) summary = shortText(out.summary);
          if (typeof out.finished === 'boolean') finished = out.finished;
          openPoints = cleanOpenPoints(out.open_points);
        } catch (e) { console.error('[delegations] summary failed:', (e as Error).message); }
      }
      // the summary takes seconds: a new round may have started meanwhile
      if (await newerRoundPending(f.convId, f.assistantMsgId)) return;
      if (!finished) {
        // stopped while the agent was still busy or without its report: send the workplace back, a few times
        if (d.nudges < MAX_NUDGES) { await nudgeWorkplace(d, summary); return; }
        const failed = await finish(d.id, 'failed', `Niet afgerond: ${shortText(summary, 170)}`, 'Niet afgerond na ' + d.nudges + ' keer terugsturen');
        if (failed) {
          await saveOpenPoints(failed.id, openPoints.length ? openPoints : [`${shortText(d.title, 80)}: niet afgerond, kijk in de werkplek wat er nog moet`]);
          await notify(failed, true);
          await wakeParent({ ...failed, open_points: openPoints }, 'niet afgerond');
        }
        return;
      }
      const done = await finish(d.id, 'done', summary, null);
      if (done) { await saveOpenPoints(done.id, openPoints); done.open_points = openPoints; }
      // a Coach proposal of kind 'other' that was handed to this delegation is now carried out
      // only when the report shows something was delivered: not on a refusal, nor on "Live: nee" without a queue number
      if (done) {
        if (deliveredSomething(text)) await query(`UPDATE agent_proposals SET status = 'applied', applied_at = now() WHERE delegation_id = $1 AND status IN ('open', 'reverted')`, [d.id]).catch(() => {});
        else console.log(`[delegations] ${d.id}: pit proposal stays open (report shows no delivery)`);
      }
      if (done) { await notify(done, false); await wakeParent(done, 'klaar'); }
    }
  } catch (e) {
    console.error('[delegations] finish failed:', e);
  } finally {
    // a slot came free (or the account was the limit): try the queue
    void pump(f.userId).catch(() => {});
  }
}

async function saveOpenPoints(id: string, points: string[]): Promise<void> {
  await query('UPDATE agent_delegations SET open_points = $2::jsonb, open_resolved_at = NULL WHERE id = $1', [id, JSON.stringify(points)]).catch(() => {});
}

async function agentName(d: Pick<Delegation, 'user_id' | 'agent_id'>): Promise<string> {
  return (d.agent_id ? (await listAgents(d.user_id)).find((a) => a.id === d.agent_id)?.name : undefined) ?? 'De agent';
}

/** Pure (tested): the auto message that wakes the parent when a workplace finished. Its first line is parsed by the chat (MessageBubble). */
export function parentWakeText(o: { agent: string; title: string; outcome: 'klaar' | 'niet afgerond' | 'mislukt'; summary: string; openPoints: string[]; conversationId: string; round?: number }): string {
  return [
    `[Automatisch bericht van de app] De werkplek van ${o.agent} is ${o.outcome}: ${o.title}${o.round && o.round > 1 ? ` (ronde ${o.round})` : ''}`,
    `Samenvatting: ${o.summary || '(geen)'}`,
    o.openPoints.length ? `Open punten:\n${o.openPoints.map((p) => `- ${p}`).join('\n')}` : 'Open punten: geen',
    `Het volledige verslag staat in gesprek ${o.conversationId} (GET /history/claude/conversation/<id>); haal het alleen op als je het nodig hebt.`,
    '',
    'Dit bericht komt niet van de gebruiker: het gesprek gaat vanzelf verder. Pak de draad op waar je in dit gesprek gebleven was:',
    '- doe zelf de vervolgstap die binnen je akkoordniveau valt (controleren, klaarzetten, de volgende stap van het plan);',
    '- leg wat een keuze of akkoord van de gebruiker vraagt kort voor (keuzeblok bij een echte keuze);',
    o.outcome === 'klaar' ? '- herhaal het verslag niet; meld kort het resultaat en wat er open staat.' : `- zoek uit waarom het ${o.outcome} is en stel de volgende stap voor (opnieuw, anders aanpakken, of zelf afmaken).`,
  ].join('\n');
}

/**
 * The workplace finished, failed or stopped unfinished: wake its parent so the conversation goes on by itself
 * (also with the app closed). Skipped when the parent was just stopped by the user or woke too often this hour;
 * then reportForParent tells it at the next turn. Never throws.
 */
async function wakeParent(d: Delegation, outcome: 'klaar' | 'niet afgerond' | 'mislukt'): Promise<void> {
  try {
    if (!d.parent_conversation_id || d.reported_at) return;
    const p = (await query<{ id: string; model: string; metadata: Record<string, unknown>; wakes: string }>(
      `SELECT c.id, c.model, c.metadata,
              (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user' AND m.metadata->>'auto' = 'report'
                 AND m.created_at > now() - interval '1 hour') AS wakes
         FROM conversations c WHERE c.id = $1 AND c.user_id = $2 AND c.status != 'deleted'`, [d.parent_conversation_id, d.user_id])).rows[0];
    if (!p) return;
    if (Number(p.wakes) >= MAX_WAKES_PER_HOUR) { console.log(`[delegations] ${d.id.slice(0, 8)}: parent woke ${p.wakes}x this hour, report waits for the next turn`); return; }
    const text = parentWakeText({ agent: await agentName(d), title: d.title, outcome, summary: d.result_summary ?? '', openPoints: d.open_points ?? [], conversationId: d.conversation_id, round: d.rounds });
    // claim the report first, so the next user turn does not tell it a second time
    const claimed = await query('UPDATE agent_delegations SET reported_at = now() WHERE id = $1 AND reported_at IS NULL', [d.id]);
    if (!claimed.rowCount) return;
    const { wakeConversation } = await import('../routes/stream');
    const woke = await wakeConversation(p.id, d.user_id, text, 'report');
    if (!woke) await query('UPDATE agent_delegations SET reported_at = NULL WHERE id = $1', [d.id]).catch(() => {});
    else console.log(`[delegations] ${d.id.slice(0, 8)}: parent ${p.id.slice(0, 8)} woken (${outcome})`);
  } catch (e) { console.error('[delegations] wake parent failed:', (e as Error).message); }
}

/** Pure (tested): has this round waited long enough for a report, and was the parent not told yet? */
export function isWaitingTooLong(o: { status: string; interimAt: Date | null; statusAt: Date | null; notifiedAt: Date | null; now: Date; minutes: number }): boolean {
  if (o.minutes <= 0 || o.status !== 'running' || o.notifiedAt) return false;
  const since = o.interimAt ?? o.statusAt;
  return !!since && o.now.getTime() - since.getTime() >= o.minutes * 60_000;
}

/** Pure (tested): the auto message that tells the parent a workplace has not reported for a while. */
export function waitNoticeText(o: { agent: string; title: string; minutes: number; status: string; conversationId: string; delegationId: string; interim?: string | null }): string {
  return [
    `[Automatisch bericht van de app] De werkplek van ${o.agent} wacht al ${o.minutes} min op een verslag: ${o.title}`,
    `Status: ${o.status}, nog geen ${o.interim ? 'nieuw tussen- of eind' : 'tussen- of eind'}verslag.${o.interim ? ` Laatste tussenverslag: ${o.interim}` : ''}`,
    `De werkplek staat in gesprek ${o.conversationId} (GET /history/claude/conversation/<id>). Dit is de enige melding voor deze ronde.`,
    '',
    'Dit bericht komt niet van de gebruiker. Kijk kort hoe het ervoor staat en kies:',
    `- laat het doorlopen als het werk nog bezig is (de agent blijft werken);`,
    `- stuur bij: POST /agents/claude/delegations/${o.delegationId}/message;`,
    `- stop het: POST /agents/claude/delegations/${o.delegationId}/stop, en meld de gebruiker kort wat je deed.`,
  ].join('\n');
}

/** Tell the parent once per round about a workplace without any report. Never throws. */
export async function watchWaiting(): Promise<void> {
  const minutes = waitMinutes();
  if (minutes <= 0) return;
  const rows = (await query<Delegation>(`SELECT ${COLS} FROM agent_delegations
     WHERE status = 'running' AND wait_notified_at IS NULL AND parent_conversation_id IS NOT NULL
       AND COALESCE(interim_at, status_at, started_at) < now() - make_interval(mins => $1) ORDER BY created_at LIMIT 10`, [minutes])).rows;
  for (const d of rows) {
    try {
      if (!isWaitingTooLong({ status: d.status, interimAt: d.interim_at ? new Date(d.interim_at) : null, statusAt: new Date(d.status_at ?? d.started_at ?? d.created_at), notifiedAt: null, now: new Date(), minutes })) continue;
      const p = (await query<{ id: string; wakes: string }>(
        `SELECT c.id, (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user' AND m.metadata->>'auto' = 'report'
                         AND m.created_at > now() - interval '1 hour') AS wakes
           FROM conversations c WHERE c.id = $1 AND c.user_id = $2 AND c.status != 'deleted'`, [d.parent_conversation_id, d.user_id])).rows[0];
      if (!p || Number(p.wakes) >= MAX_WAKES_PER_HOUR) continue; // no parent: nothing to tell; cap: try again later
      // claim first: one notice per round, even when pumps overlap
      const claimed = await query(`UPDATE agent_delegations SET wait_notified_at = now() WHERE id = $1 AND status = 'running' AND wait_notified_at IS NULL`, [d.id]);
      if (!claimed.rowCount) continue;
      const text = waitNoticeText({ agent: await agentName(d), title: d.title, minutes, status: 'bezig', conversationId: d.conversation_id, delegationId: d.id, interim: d.interim_summary });
      const { wakeConversation } = await import('../routes/stream');
      const woke = await wakeConversation(p.id, d.user_id, text, 'report');
      if (!woke) await query('UPDATE agent_delegations SET wait_notified_at = NULL WHERE id = $1', [d.id]).catch(() => {});
      else console.log(`[delegations] ${d.id.slice(0, 8)}: parent told, no report for ${minutes} min`);
    } catch (e) { console.error(`[delegations] wait notice ${d.id} failed:`, (e as Error).message); }
  }
}

/** Pure (tested): the auto message that sends a workplace back to finish its task. */
export function nudgeText(agent: string, round: number, max: number, why: string): string {
  return [
    `[Automatisch bericht van de app] Je beurt eindigde, maar de taak is nog niet af (terugsturen ${round} van ${max}). ${why ? `Wat ik zag: ${why}` : ''}`.trim(),
    `Maak de taak nu af. Werkt ${agent} nog of ontbreekt het verslag: vraag het met SendMessage op of geef de taak opnieuw met de Agent-tool, op de voorgrond (geen run_in_background), en sluit je beurt pas af als het eindverslag binnen is.`,
    'Kan het echt niet verder (akkoord nodig, iets kapot, geen toegang), schrijf dan een eindverslag met precies wat er ontbreekt onder "Open punten".',
  ].join('\n');
}

/** Send a workplace that stopped before its task was done back to work (auto 'nudge'). */
async function nudgeWorkplace(d: Delegation, why: string): Promise<void> {
  const r = await query<Delegation>(`UPDATE agent_delegations SET status = 'interrupted', error = 'Niet afgerond, gaat verder', nudges = nudges + 1, status_at = now()
    WHERE id = $1 AND status IN ('running', 'interrupted') RETURNING ${COLS}`, [d.id]);
  const n = r.rows[0];
  if (!n) return;
  await updateCard(n).catch(() => {});
  const { wakeConversation } = await import('../routes/stream');
  await wakeConversation(n.conversation_id, n.user_id, nudgeText(await agentName(n), n.nudges, MAX_NUDGES, shortText(why, 200)), 'nudge');
  console.log(`[delegations] ${d.id.slice(0, 8)}: not finished, sent back (${n.nudges}/${MAX_NUDGES})`);
}

/**
 * Watchdog (every pump): a workplace that hangs is noticed instead of staying "bezig" forever.
 * - 'running' while no run is active and nothing waits in its queue: the run ended without its finish being
 *   handled (crash, lost event). Judge the last answer like a normal finish (done, sent back or not finished).
 * - 'interrupted' by a cut-off agent or a restart, with no run, no queue and no planned resume for a while: send it back.
 * Limits and a user stop are left alone (the limit resume and the user decide).
 */
export async function watchStuck(): Promise<void> {
  if (Date.now() - BOOT_AT < 5 * 60_000) return; // after a boot the restart resume goes first
  const rows = (await query<Delegation>(`SELECT ${COLS} FROM agent_delegations
     WHERE (status = 'running' AND COALESCE(status_at, started_at) < now() - make_interval(secs => $1))
        OR (status = 'interrupted' AND COALESCE(error, '') NOT IN ('Gebruikslimiet', 'Gestopt') AND COALESCE(status_at, started_at) < now() - make_interval(secs => $2))
     ORDER BY created_at LIMIT 20`, [STALE_RUNNING_MS / 1000, STALE_INTERRUPTED_MS / 1000])).rows;
  for (const d of rows) {
    try {
      if (starting.has(d.id) || broker.getActiveTask(d.conversation_id)) continue;
      const queued = Number((await query<{ n: string }>('SELECT count(*) AS n FROM message_queue WHERE conversation_id = $1', [d.conversation_id])).rows[0]?.n ?? 0);
      if (queued) continue;
      if (await getScheduledResumeAt(d.conversation_id).catch(() => null)) continue;
      const last = (await query<{ id: string }>(`SELECT id FROM messages WHERE conversation_id = $1 AND role = 'assistant' ORDER BY created_at DESC LIMIT 1`, [d.conversation_id])).rows[0];
      if (d.status === 'running' && last) {
        console.log(`[delegations] ${d.id.slice(0, 8)}: running without a run, judging the last answer`);
        await onRunFinished({ convId: d.conversation_id, userId: d.user_id, assistantMsgId: last.id, failed: false, limitHit: false, aborted: false, error: '' });
      } else if (d.nudges < MAX_NUDGES) {
        await nudgeWorkplace(d, d.error ?? 'onderbroken');
      } else {
        const failed = await finish(d.id, 'failed', `Niet afgerond: bleef hangen (${d.error ?? 'onderbroken'})`, 'Bleef hangen na ' + d.nudges + ' keer terugsturen');
        if (failed) {
          await saveOpenPoints(failed.id, [`${shortText(d.title, 80)}: bleef hangen, kijk in de werkplek wat er nog moet`]);
          failed.open_points = [`${shortText(d.title, 80)}: bleef hangen, kijk in de werkplek wat er nog moet`];
          await notify(failed, true);
          await wakeParent(failed, 'niet afgerond');
        }
      }
    } catch (e) { console.error(`[delegations] watchdog ${d.id} failed:`, (e as Error).message); }
  }
}

/**
 * Open points of finished workplaces of this conversation that are not resolved yet (last 14 days),
 * for every turn of Claude in the parent, so they keep being named until they are handled.
 */
export async function openPointsBlock(conversationId: string): Promise<string | null> {
  const rows = (await query<{ id: string; title: string; open_points: string[]; agent_name: string | null; finished_at: string }>(
    `SELECT d.id, d.title, d.open_points, d.finished_at, (SELECT name FROM agents a WHERE a.id = d.agent_id) AS agent_name
       FROM agent_delegations d
      WHERE d.parent_conversation_id = $1 AND d.status IN ('done', 'failed') AND d.open_resolved_at IS NULL
        AND jsonb_array_length(d.open_points) > 0 AND d.finished_at > now() - make_interval(days => $2)
      ORDER BY d.finished_at LIMIT 8`, [conversationId, OPEN_POINTS_DAYS])).rows;
  if (!rows.length) return null;
  return [
    '[Open punten uit werkplekken van dit gesprek (nog niet afgehandeld):',
    ...rows.map((r) => `- ${r.agent_name ?? 'Agent'}: ${r.title} (delegatie ${r.id}):\n${r.open_points.map((p) => `    - ${p}`).join('\n')}`),
    'Houd ze actief in beeld: pak op wat je zelf kunt doen, en noem wat nog een keuze, akkoord of uitrol van de gebruiker vraagt kort aan het eind van je antwoord (één regel per punt; niet als je ze in je vorige antwoord al noemde en er niets veranderde).',
    'Is een delegatie helemaal afgehandeld (gedaan, of de gebruiker zegt dat het niet hoeft), sluit hem dan af: curl -s -X POST -H "x-memory-token: $(cat ~/.memory.token 2>/dev/null || cat .memory.token)" http://127.0.0.1:4000/agents/claude/delegations/<id>/resolve]',
  ].join('\n');
}

/** Mark the open points of a delegation as handled; null when not found. */
export async function resolveOpenPoints(userId: string, id: string): Promise<boolean> {
  const r = await query('UPDATE agent_delegations SET open_resolved_at = now() WHERE id = $1 AND user_id = $2', [id, userId]);
  return (r.rowCount ?? 0) > 0;
}

/** Where a push for a delegation opens: the parent conversation with the card open (?delegation=<id>), not the workplace. */
async function cardUrl(d: Delegation): Promise<string> {
  if (!d.parent_conversation_id) return `/chat/${d.conversation_id}`;
  const p = (await query<{ sys: boolean | null }>("SELECT (metadata->>'isSystem')::boolean AS sys FROM conversations WHERE id = $1", [d.parent_conversation_id])).rows[0];
  const q = `?delegation=${encodeURIComponent(d.id)}`;
  return p?.sys ? `/settings/adminprompt${q}` : `/chat/${d.parent_conversation_id}${q}`;
}

async function notify(d: Delegation, failed: boolean): Promise<void> {
  // The bell of the parent conversation decides (metadata.push_on, off by default), like a normal answer.
  if (d.parent_conversation_id) {
    const p = (await query<{ on: boolean | null }>("SELECT (metadata->>'push_on')::boolean AS on FROM conversations WHERE id = $1", [d.parent_conversation_id])).rows[0];
    if (!p?.on) return;
  }
  const agent = d.agent_id ? (await listAgents(d.user_id)).find((a) => a.id === d.agent_id) : undefined;
  await sendPushToUser(d.user_id, {
    title: `${agent?.name ?? 'Agent'} ${failed ? 'liep vast' : 'is klaar'}: ${d.title}`,
    body: d.result_summary ?? '',
    url: await cardUrl(d),
    conversationId: d.parent_conversation_id ?? d.conversation_id ?? undefined,
    tag: `delegation-${d.id}`,
  }).catch(() => {});
}

/**
 * Lines for Claude in the parent's next run: delegations that finished since it last heard, once.
 * (Claude's own session does not see the card; this way "en, is Builder klaar?" just works.)
 */
export async function reportForParent(conversationId: string): Promise<string | null> {
  const rows = (await query<Delegation & { agent_name: string | null }>(
    `UPDATE agent_delegations d SET reported_at = now() FROM (SELECT id FROM agent_delegations
        WHERE parent_conversation_id = $1 AND status IN ('done', 'failed') AND reported_at IS NULL ORDER BY finished_at LIMIT 10) x
     WHERE d.id = x.id
     RETURNING d.id, d.title, d.status, d.result_summary, d.conversation_id, (SELECT name FROM agents a WHERE a.id = d.agent_id) AS agent_name`,
    [conversationId])).rows;
  const open = await openPointsBlock(conversationId).catch(() => null);
  if (!rows.length) return open;
  return [['[Afgeronde delegaties sinds je vorige antwoord (de gebruiker ziet ze als kaart in dit gesprek):',
    ...rows.map((r) => `- ${r.agent_name ?? 'Agent'}: ${r.title} (${r.status === 'done' ? 'klaar' : 'mislukt'}, gesprek ${r.conversation_id}): ${r.result_summary ?? ''}`),
    'Het volledige verslag staat in dat gesprek; haal het op met GET /history/claude/conversation/<id> als je het nodig hebt.]'].join('\n'), open].filter(Boolean).join('\n\n');
}

// ── Reading ─────────────────────────────────────────────────
export interface DelegationView {
  id: string; title: string; status: DelegationStatus; summary: string | null; error: string | null;
  /** latest agent report while the workplace is still going (running or interrupted) */
  interim?: string;
  conversationId: string; parentConversationId: string | null;
  agent: { id: string | null; name: string; slug: string | null; color: string | null };
  createdAt: string; startedAt: string | null; finishedAt: string | null;
  /** live: the current step in the workplace (agent or main run), its number of steps and when the run started */
  live: { step: { tool: string; detail: string; at: number } | null; steps: number; runStartedAt: number;
    /** the agent at work right now (its turn started and has no result yet); null while the main run works */
    active?: CrewMember | null } | null;
  /** interrupted: why, and when the planned resume runs (limit reset); absent when nothing is planned */
  wait?: { reason: 'limit' | 'restart' | 'other'; resumeAt?: string };
  /** queued: place in the queue (1 = next) */
  position?: number;
  /** the agents that worked in the workplace, in order of their first turn (the card shows "Builder + Designer") */
  crew?: CrewMember[];
}
export interface CrewMember { id: string | null; name: string }

function toolDetail(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const v = i.description ?? i.file_path ?? i.pattern ?? i.url ?? i.query ?? i.command ?? i.prompt ?? '';
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s.length > 90 ? s.slice(0, 89) + '…' : s;
}

/** Pure (tested): the current step from the broker history of the workplace. */
export function liveStep(history: Array<{ event: string; data: unknown }>): { step: { tool: string; detail: string; at: number } | null; steps: number } {
  let step: { tool: string; detail: string; at: number } | null = null;
  let steps = 0;
  for (const h of history) {
    const d = (h.data ?? {}) as Record<string, unknown>;
    if (h.event === 'agent_activity') {
      if (d.toolName !== 'text' && d.toolName !== 'background') steps++;
      step = { tool: String(d.toolName ?? ''), detail: String(d.detail ?? ''), at: Number(d.at) || Date.now() };
    } else if (h.event === 'tool_use' && d.toolName !== 'Agent' && d.toolName !== 'Task') {
      steps++;
      step = { tool: String(d.toolName ?? ''), detail: toolDetail(String(d.toolName ?? ''), d.toolInput), at: 0 };
    } else if (h.event === 'agent_start') {
      step = { tool: 'start', detail: '', at: 0 };
    }
  }
  return { step, steps };
}

/**
 * Pure (tested): who took part, from agent_start/agent_result events (broker history `{event, data}` or
 * stored `{type, ...}`), and who is at work now: the latest turn without a result.
 */
export function crewOf(events: Array<Record<string, unknown>>): { crew: CrewMember[]; active: CrewMember | null } {
  const crew: CrewMember[] = [];
  const open = new Map<string, CrewMember>();
  for (const e of events) {
    const type = typeof e.event === 'string' ? e.event : e.type;
    const d = (typeof e.event === 'string' ? e.data ?? {} : e) as Record<string, unknown>;
    if (type === 'agent_start') {
      const m: CrewMember = { id: typeof d.agentId === 'string' ? d.agentId : null, name: String(d.agentName ?? '').trim() };
      if (!m.name) continue;
      if (!crew.some((c) => c.name.toLowerCase() === m.name.toLowerCase())) crew.push(m);
      open.delete(String(d.toolUseId)); open.set(String(d.toolUseId), m);
    } else if (type === 'agent_result' || type === 'agent_interrupted') open.delete(String(d.toolUseId));
  }
  return { crew, active: [...open.values()].pop() ?? null };
}

/** Crew from the stored answers of a workplace (a cut-off turn there is no longer "active"); cached briefly. */
const crewCache = new Map<string, { at: number; crew: CrewMember[] }>();
async function storedCrew(conversationId: string): Promise<CrewMember[]> {
  const hit = crewCache.get(conversationId);
  if (hit && Date.now() - hit.at < 20_000) return hit.crew;
  const rows = (await query<{ content: string }>(
    `SELECT content FROM messages WHERE conversation_id = $1 AND role = 'assistant' AND content LIKE '%"agent_start"%' ORDER BY created_at`, [conversationId])).rows;
  const events: Array<Record<string, unknown>> = [];
  for (const r of rows) { try { const ev = JSON.parse(r.content); if (Array.isArray(ev)) events.push(...ev.filter((e) => e?.type === 'agent_start')); } catch { /* not JSON */ } }
  const crew = crewOf(events).crew;
  crewCache.set(conversationId, { at: Date.now(), crew });
  if (crewCache.size > 500) crewCache.delete(crewCache.keys().next().value as string);
  return crew;
}

function mergeCrew(a: CrewMember[], b: CrewMember[]): CrewMember[] {
  const out = [...a];
  for (const m of b) if (!out.some((c) => c.name.toLowerCase() === m.name.toLowerCase())) out.push(m);
  return out;
}

const stepAt = new Map<string, { key: string; at: number }>();
function view(d: Delegation, agents: Agent[], queuePos?: number, stored?: CrewMember[], resumeAtMs?: number | null): DelegationView {
  const a = agents.find((x) => x.id === d.agent_id);
  let live: DelegationView['live'] = null;
  let crew: CrewMember[] = stored ?? [];
  const task = d.status === 'running' ? broker.getActiveTask(d.conversation_id) : null;
  if (task) {
    const s = liveStep(task.history);
    // tool_use and agent_start carry no time (at 0): keep the moment this step was first seen
    if (s.step && !s.step.at) {
      const key = `${s.steps}:${s.step.tool}:${s.step.detail}`;
      const prev = stepAt.get(d.id);
      if (prev?.key !== key) stepAt.set(d.id, { key, at: Date.now() });
      s.step.at = stepAt.get(d.id)!.at;
    }
    const c = crewOf(task.history as unknown as Array<Record<string, unknown>>);
    crew = mergeCrew(crew, c.crew);
    live = { ...s, runStartedAt: task.startedAt, active: c.active };
  } else stepAt.delete(d.id);
  // the delegated agent first, then whoever it asked
  const own = crew.findIndex((c) => (d.agent_id && c.id === d.agent_id) || (a && c.name.toLowerCase() === a.name.toLowerCase()));
  if (own > 0) crew = [crew[own], ...crew.slice(0, own), ...crew.slice(own + 1)];
  return {
    id: d.id, title: d.title, status: d.status, summary: d.result_summary, error: d.error,
    ...(d.interim_summary && (d.status === 'running' || d.status === 'interrupted') ? { interim: d.interim_summary } : {}),
    conversationId: d.conversation_id, parentConversationId: d.parent_conversation_id,
    agent: { id: d.agent_id, name: a?.name ?? 'Agent', slug: a?.slug ?? null, color: a?.color ?? null },
    createdAt: new Date(d.created_at).toISOString(), startedAt: d.started_at ? new Date(d.started_at).toISOString() : null,
    finishedAt: d.finished_at ? new Date(d.finished_at).toISOString() : null, live,
    ...(d.status === 'interrupted' ? { wait: {
      reason: d.error === 'Gebruikslimiet' ? 'limit' as const : /herstart/i.test(d.error ?? '') ? 'restart' as const : 'other' as const,
      ...(resumeAtMs ? { resumeAt: new Date(resumeAtMs).toISOString() } : {}) } } : {}),
    ...(queuePos ? { position: queuePos } : {}),
    ...(crew.length ? { crew } : {}),
  };
}

async function queuePositions(userId: string): Promise<Map<string, number>> {
  const q = (await query<{ id: string }>("SELECT id FROM agent_delegations WHERE user_id = $1 AND status = 'queued' ORDER BY created_at", [userId])).rows;
  return new Map(q.map((r, i) => [r.id, i + 1]));
}

export async function listDelegations(userId: string, parent: string | null, limit = 30): Promise<DelegationView[]> {
  const rows = (await query<Delegation>(
    `SELECT ${COLS} FROM agent_delegations WHERE user_id = $1 AND ($2::uuid IS NULL OR parent_conversation_id = $2)
     ORDER BY created_at DESC LIMIT $3`, [userId, parent, limit])).rows;
  const agents = await listAgents(userId);
  const pos = rows.some((r) => r.status === 'queued') ? await queuePositions(userId) : new Map<string, number>();
  const at = new Map<string, number | null>();
  await Promise.all(rows.filter((r) => r.status === 'interrupted').map(async (r) => { at.set(r.id, await getScheduledResumeAt(r.conversation_id).catch(() => null)); }));
  return rows.map((r) => view(r, agents, pos.get(r.id), undefined, at.get(r.id)));
}

export async function getDelegation(userId: string, id: string): Promise<DelegationView | null> {
  const d = (await query<Delegation>(`SELECT ${COLS} FROM agent_delegations WHERE id = $1 AND user_id = $2`, [id, userId])).rows[0];
  if (!d) return null;
  const pos = d.status === 'queued' ? await queuePositions(userId) : new Map<string, number>();
  const stored = d.status === 'queued' ? [] : await storedCrew(d.conversation_id).catch(() => [] as CrewMember[]);
  const resumeAt = d.status === 'interrupted' ? await getScheduledResumeAt(d.conversation_id).catch(() => null) : null;
  return view(d, await listAgents(userId), pos.get(d.id), stored, resumeAt);
}

export function startDelegations(): void {
  setTimeout(() => void pump().catch(() => {}), 15_000).unref();
  setInterval(() => { void pump().catch(() => {}); void watchStuck().catch((e) => console.error('[delegations] watchdog failed:', e)); void watchWaiting().catch((e) => console.error('[delegations] wait watch failed:', e)); }, PUMP_MS).unref();
  console.log('✓ Delegaties gestart (30s)');
}
