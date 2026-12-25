import { isVideoFile, waitProcessed, describeVideo } from '../services/largeFiles';
import { userFilesBlock, styleBlock } from '../services/userFiles';
import { resumePlan, resumeMessage, type LastMessage } from '../services/resumePlan';
import { titleMomentDue, isTitleLocked, buildRetitlePrompt, parseRetitleAnswer } from '../services/convTitle';
import { mainCharacterBlock } from '../services/userCharacter';
import { Router, Request, Response } from 'express';
import { recomputeCost } from '../services/pricing';
import { query } from '../db';
import { accountEvents, earliestRoom, hasRoomElsewhere, listAccounts } from '../services/claudeAccounts';
import { requireAuth, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { runTask, isRateLimitText, getAuthStatus, ConnectorConfig, AttachmentInfo, getUserWorkspace, getUserHomeDir, getValidAccessToken, ensureAdminProjectWorkspace } from '../services/claudeCode';
import { readFileSync } from 'fs';
import { broadcastSse } from '../services/sseEvents';
import { join } from 'path';
import { decrypt } from '../services/crypto';
import * as broker from '../services/streamBroker';
import { markActivity, resetActivity, clearActivity } from '../services/taskWatchdog';
import { graphAccessToken, m365RunMode } from '../services/m365';
import { scrubIfSecret } from '../services/agentTraining';
import { sendPushToUser } from '../services/pushNotifications';
import * as queue from '../services/messageQueue';
import { convAccess, projectAccess, projectMembers, notifyMembers } from '../services/sharedProjects';
import { projectRunInfo } from './projects';
import { fixSharedProjectPerms } from '../services/claudeCode';
import { ownerPushOrder } from '../services/gitPushPolicy';
import { isAdminRole } from '../roles';
import { agentAutoResumeOn, scheduleResume as scheduleAgentResume, type AgentResume } from '../services/scheduler';

// Stop pressed: the queue waits until the user sends again. "Send now" aborts but keeps the queue going.
const stoppedByUser = new Set<string>();
const drainAfterAbort = new Set<string>();

/** Stop the run of a conversation (also its inline agents: the whole process group) and cancel planned resumes. */
export async function stopConversation(convId: string): Promise<boolean> {
  const active = broker.getActiveTask(convId);
  if (active) { stoppedByUser.add(convId); active.abort(); }
  // limit resume and agent resumes: after Stop nothing continues by itself
  await import('../services/scheduler').then((m) => m.cancelScheduledResume(convId)).catch(() => { /* nothing planned */ });
  return !!active;
}

async function publishQueue(convId: string): Promise<void> {
  broker.publish(convId, 'queue', { items: await queue.listQueue(convId) });
}

/** Starts the next queued message when the conversation is idle. Never throws. */
async function drainQueue(convId: string): Promise<void> {
  try {
    if (broker.getActiveTask(convId)) return;
    const item = await queue.popFirst(convId);
    if (!item) return;
    const conv = await getConversation(convId, item.user_id);
    const u = (await query<{ role: string; language: string | null }>(
      'SELECT role, language FROM users WHERE id = $1 AND is_active = true', [item.user_id])).rows[0];
    if (!conv || !u) { await publishQueue(convId); return; }
    const started = await startConversationRun({
      userId: item.user_id, role: u.role, language: u.language ?? 'nl', conv,
      userMessage: item.content, attachmentIds: item.attachment_ids ?? [], push: true,
      ...(item.auto ? { auto: item.auto as AutoKind } : {}),
    });
    if (started.busy) {
      // Lost a race with another start: put it back in front, the next finish drains it
      await query(
        `INSERT INTO message_queue (conversation_id, user_id, content, attachment_ids, auto, sort)
         VALUES ($1, $2, $3, $4::jsonb, $5, (SELECT COALESCE(MIN(sort), 0) - 1 FROM message_queue WHERE conversation_id = $1))`,
        [convId, item.user_id, item.content, JSON.stringify(item.attachment_ids ?? []), item.auto ?? null]);
    }
    await publishQueue(convId);
  } catch (e) { console.error('[queue] drain failed:', e); }
}

/** Queue a message from the app itself (scheduled tasks): shown in the queue, runs after the current answer. */
export async function enqueueMessage(convId: string, userId: string, content: string): Promise<void> {
  await queue.enqueue(convId, userId, content, []);
  stoppedByUser.delete(convId);
  await publishQueue(convId);
  await drainQueue(convId); // the answer may have finished in the meantime
}

/**
 * Wake a conversation by itself (a workplace finished, a login succeeded, a workplace must go on): the
 * message runs as an auto message (small notice, no user bubble), now when idle or right after the
 * current answer. Works with the app closed and survives a restart (message_queue).
 * Does not wake a conversation the user just stopped; returns false then (the next turn hears it).
 */
export async function wakeConversation(convId: string, userId: string, content: string, auto: AutoKind): Promise<boolean> {
  if (stoppedByUser.has(convId)) return false;
  await queue.enqueue(convId, userId, content, [], auto);
  await drainQueue(convId);
  return true;
}

/** After a restart: continue every conversation that still has waiting messages. */
export async function resumeQueues(): Promise<void> {
  try {
    for (const id of await queue.conversationsWithQueue()) await drainQueue(id);
  } catch (e) { console.error('[queue] resume failed:', e); }
}

/**
 * After a restart: own agents that were cut off (last 6 hours, conversation not streaming, nothing said since)
 * get a follow-up so they finish their task. Their bubbles are marked (agent_interrupted, reason restart).
 * Conversations that resume anyway (resumeInterrupted) carry the agent lines in that same message; the
 * others get one planned follow-up each. Off with AGENT_AUTO_RESUME=0. Never throws.
 */
export async function resumeAfterRestart(convIds: string[], deployConv: string | null = null): Promise<void> {
  if (deployConv) convIds = [...convIds, deployConv];
  const agentLines = new Map<string, string[]>();
  const pending = new Map<string, { userId: string; list: AgentResume[]; at: Date }>();
  if (agentAutoResumeOn()) {
    try {
      const { agentResumeLine } = await import('../services/scheduler');
      const r = await query<{ id: string; conversation_id: string; content: string; user_id: string }>(
        `SELECT DISTINCT ON (m.conversation_id) m.id, m.conversation_id, m.content, c.user_id
           FROM messages m JOIN conversations c ON c.id = m.conversation_id AND c.status != 'deleted'
          WHERE m.role = 'assistant' AND m.created_at > now() - interval '6 hours' AND m.content LIKE '%"ccAgentId"%'
            AND COALESCE(m.metadata->>'stopped', '') <> 'true'
          ORDER BY m.conversation_id, m.created_at DESC`);
      for (const row of r.rows) {
        try {
          if (broker.getActiveTask(row.conversation_id)) continue;
          const last = (await query<{ id: string }>('SELECT id FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1', [row.conversation_id])).rows[0];
          if (last?.id !== row.id) continue; // the conversation went on after this answer
          const tries = (await query<{ n: string }>(
            `SELECT count(*) AS n FROM messages WHERE conversation_id = $1 AND role = 'user' AND metadata->>'auto' = 'agent' AND created_at > now() - interval '6 hours'`,
            [row.conversation_id])).rows[0];
          if (Number(tries?.n ?? 0) >= 3) { console.log(`[stream] ${row.conversation_id}: agents al 3 keer hervat, niet opnieuw`); continue; }
          const events = JSON.parse(row.content) as Array<Record<string, unknown>>;
          const cut = interruptedAgents(events);
          if (!cut.length) continue;
          const now = new Date();
          const resumeAt = new Date(now.getTime() + 20_000);
          for (const a of cut) events.push({ type: 'agent_interrupted', toolUseId: a.toolUseId, agentId: a.agentId, agentName: a.agentName, ccAgentId: a.ccAgentId, reason: 'restart', at: now.toISOString(), resumeAt: resumeAt.toISOString() });
          await query('UPDATE messages SET content = $1 WHERE id = $2', [JSON.stringify(events), row.id]);
          const list: AgentResume[] = cut.map((a) => ({ name: a.agentName, ccAgentId: a.ccAgentId, reason: 'restart', since: now.getTime() }));
          if (convIds.includes(row.conversation_id)) {
            agentLines.set(row.conversation_id, list.map(agentResumeLine));
            pending.set(row.conversation_id, { userId: row.user_id, list, at: resumeAt });
          } else {
            await scheduleAgentResume({ userId: row.user_id, conversationId: row.conversation_id, message: '', agents: list }, resumeAt);
          }
          console.log(`[stream] ${row.conversation_id}: ${list.map((a) => a.name).join(', ')} gaat verder na de herstart`);
        } catch (e) { console.error('[stream] agent resume after restart failed:', e); }
      }
    } catch (e) { console.error('[stream] agent scan after restart failed:', e); }
  }
  const started = await resumeInterrupted(convIds, agentLines, deployConv);
  // the conversation itself did not resume after all: the agents still get their own follow-up
  for (const [convId, p] of pending) {
    if (started.has(convId)) continue;
    await scheduleAgentResume({ userId: p.userId, conversationId: convId, message: '', agents: p.list }, p.at).catch((e) => console.error('[stream] agent resume schedule failed:', e));
  }
}

/** Bubbles of own agents in a stored answer that never finished (no result, or "Onderbroken"), latest per agent. */
export function interruptedAgents(events: Array<Record<string, unknown>>): Array<{ toolUseId: string; agentId: string; agentName: string; ccAgentId: string }> {
  const latest = new Map<string, Record<string, unknown>>();
  for (const e of events) if (e.type === 'agent_start' && typeof e.ccAgentId === 'string') latest.set(e.ccAgentId, e);
  const out: Array<{ toolUseId: string; agentId: string; agentName: string; ccAgentId: string }> = [];
  for (const [cc, st] of latest) {
    const id = st.toolUseId;
    if (events.some((e) => e.type === 'agent_interrupted' && e.toolUseId === id)) continue; // limit: already planned
    const res = events.find((e) => e.type === 'agent_result' && e.toolUseId === id);
    const cutOff = !res || (res.isError === true && /^onderbroken$/i.test(String(res.content ?? '').trim()));
    if (cutOff) out.push({ toolUseId: String(id), agentId: String(st.agentId), agentName: String(st.agentName), ccAgentId: cc });
  }
  return out;
}

/**
 * After a restart: let Claude continue conversations whose answer was cut off (selfupdate, crash), and
 * the conversation that started the selfupdate (it checks the rollout). See resumePlan. Never throws.
 */
export async function resumeInterrupted(convIds: string[], agentLines: Map<string, string[]> = new Map(), deployConv: string | null = null): Promise<Set<string>> {
  const started = new Set<string>();
  for (const convId of [...new Set(convIds)]) {
    try {
      if (broker.getActiveTask(convId)) continue;
      const owner = (await query<{ user_id: string }>("SELECT user_id FROM conversations WHERE id = $1 AND status != 'deleted'", [convId])).rows[0];
      if (!owner) continue;
      // Only when the cut-off answer is the last message and no user message came after it
      const last = (await query<LastMessage>(
        'SELECT role, metadata, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1', [convId])).rows[0];
      const recent = (await query<{ n: string }>(
        `SELECT count(*) AS n FROM messages WHERE conversation_id = $1 AND role = 'user' AND metadata->>'auto' = 'resume' AND created_at > now() - interval '1 hour'`,
        [convId])).rows[0];
      const deploy = convId === deployConv;
      const kind = resumePlan(last, { deploy, recentResumes: Number(recent?.n ?? 0) });
      if (!kind) {
        if (deploy || last?.metadata?.interrupted) console.log(`[stream] ${convId}: niet hervat (laatste bericht ${last?.role ?? 'geen'}, ${recent?.n ?? 0} keer hervat dit uur)`);
        continue;
      }
      const conv = await getConversation(convId, owner.user_id);
      const u = (await query<{ role: string; language: string | null }>('SELECT role, language FROM users WHERE id = $1 AND is_active = true', [owner.user_id])).rows[0];
      if (!conv || !u) continue;
      await startConversationRun({
        userId: owner.user_id, role: u.role, language: u.language ?? 'nl', conv, attachmentIds: [], push: true, auto: 'resume',
        userMessage: [resumeMessage(kind, deploy), ...(agentLines.get(convId) ?? [])].join('\n\n'),
      });
      started.add(convId);
      console.log(kind === 'interrupted' ? `[stream] onderbroken gesprek ${convId} hervat` : `[stream] ${convId}: gaat vanzelf verder na zijn selfupdate (uitrol controleren)`);
    } catch (e) { console.error('[stream] resume interrupted failed:', e); }
  }
  return started;
}

/** The user's own question behind this answer (not an automatic resume), short, without the device context. */
async function lastQuestion(convId: string): Promise<string> {
  const r = await query<{ content: string }>(
    `SELECT content FROM messages WHERE conversation_id = $1 AND role = 'user' AND (metadata->>'auto') IS NULL
       AND content NOT LIKE 'De backend is herstart%' AND content NOT LIKE 'Je werd net onderbroken%'
     ORDER BY created_at DESC LIMIT 1`, [convId]).catch(() => ({ rows: [] as Array<{ content: string }> }));
  let q = r.rows[0]?.content ?? '';
  if (q.startsWith('Op apparaat ')) q = q.includes('\n\n') ? q.slice(q.lastIndexOf('\n\n') + 2) : q.replace(/^Op apparaat [^:]*\):\s*/, '');
  q = q.replace(/\s+/g, ' ').trim();
  return q.length > 70 ? q.slice(0, 69).trimEnd() + '…' : q;
}

/** Start of the answer as plain text: whole sentences up to ~200 chars. */
function firstSentence(text: string): string {
  const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[#*_`>|]+/g, '').replace(/\s+/g, ' ').trim();
  if (plain.length <= 200) return plain;
  const cut = plain.slice(0, 200);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end >= 40 ? cut.slice(0, end + 1) : cut.slice(0, 199).trimEnd() + '…';
}

/** Push for a finished answer: the start of the answer itself (fallback "Ik ben klaar met: <question>"). Never throws. */
async function notifyAnswerReady(userId: string, convId: string, isSystemConv: boolean, text: string, failed = false, messageId?: string): Promise<void> {
  try {
    const r = await query<{ title: string | null; on: boolean | null }>("SELECT title, (metadata->>'push_on')::boolean AS on FROM conversations WHERE id = $1", [convId]);
    if (!r.rows[0]?.on) return; // only conversations where the bell is switched on
    const q = await lastQuestion(convId);
    const lead = failed ? `Gestopt met een fout${q ? ` bij: ${q}` : ''}` : q ? `Ik ben klaar met: ${q}` : 'Ik ben klaar.';
    const first = firstSentence(text);
    await sendPushToUser(userId, {
      title: isSystemConv ? 'Admin-chat' : (r.rows[0]?.title || 'Claude'),
      body: failed ? (first ? `${lead}\n${first}` : lead) : (first || lead),
      url: `${isSystemConv ? '/settings/adminprompt' : `/chat/${convId}`}${messageId ? `?m=${encodeURIComponent(messageId)}` : ''}`,
      conversationId: convId,
      tag: `conv-${convId}`,
    }, { onlyAway: true });
  } catch (e) { console.error('[push] answer notification failed:', e); }
}

/** What the others said in this chat since this user's last turn (his own session has the rest) */
async function sharedChatContext(convId: string, userId: string, name: string, hasSession: boolean): Promise<string> {
  const last = hasSession
    ? (await query<{ t: string }>(`SELECT max(created_at) AS t FROM messages WHERE conversation_id = $1 AND role = 'assistant' AND metadata->'asked_by'->>'id' = $2`, [convId, userId])).rows[0]?.t
    : null;
  const r = await query<{ role: string; content: string; uname: string | null; asked: string | null }>(
    `SELECT m.role, m.content, u.name AS uname, m.metadata->'asked_by'->>'name' AS asked FROM messages m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.conversation_id = $1 AND m.role IN ('user','assistant') AND COALESCE(m.metadata->>'streaming','') <> 'true'
       AND ($2::timestamptz IS NULL OR m.created_at > $2) ORDER BY m.created_at DESC LIMIT 30`, [convId, last]);
  const flat = (c: string): string => {
    let t = c;
    if (t.trimStart().startsWith('[')) {
      try { t = (JSON.parse(t) as Array<{ type?: string; text?: string }>).filter((e) => e.type === 'text').map((e) => e.text ?? '').join('\n'); } catch { /* plain */ }
    }
    return t.length > 1500 ? t.slice(0, 1500) + '…' : t;
  };
  let lines = r.rows.reverse().map((m) => m.role === 'user' ? `${m.uname ?? 'Iemand'}: ${flat(m.content)}` : `Claude (voor ${m.asked ?? 'iemand'}): ${flat(m.content)}`);
  let text = lines.join('\n\n');
  if (text.length > 12000) text = '…' + text.slice(-12000);
  void lines; lines = [];
  return `Dit is een gedeelde chat van een project: meerdere mensen schrijven erin. De volgende vraag komt van ${name}.` +
    (text ? `\n\nWat er in deze chat is gezegd ${hasSession ? 'sinds jouw vorige beurt' : 'tot nu toe'}:\n${text}` : '');
}

/** Push to the other members (only to devices where the app is not open) */
async function pushToOthers(projectId: string, projectName: string, convId: string, fromId: string, fromName: string, message: string, skip: Set<string> = new Set()): Promise<void> {
  try {
    const members = await projectMembers(projectId);
    const t = (await query<{ title: string | null }>('SELECT title FROM conversations WHERE id = $1', [convId])).rows[0]?.title;
    const body = message.replace(/\s+/g, ' ').trim().slice(0, 140);
    await Promise.all(members.filter((m) => m.id !== fromId && !skip.has(m.id)).map((m) => sendPushToUser(m.id, {
      title: `${fromName} in ${projectName}`, body: t ? `${t}: ${body}` : body, url: `/teams/${projectId}/${convId}`, conversationId: convId, tag: `shared-${convId}`,
    }, { onlyAway: true })));
  } catch (e) { console.error('[push] shared notification failed:', e); }
}

// Track active SSE clients per user — used to suppress push when app already open
const activeStreams = new Map<string, number>();
export function isUserActive(userId: string): boolean { return (activeStreams.get(userId) ?? 0) > 0; }
function addActive(userId: string) { activeStreams.set(userId, (activeStreams.get(userId) ?? 0) + 1); }
function removeActive(userId: string) {
  const n = (activeStreams.get(userId) ?? 1) - 1;
  if (n <= 0) activeStreams.delete(userId); else activeStreams.set(userId, n);
}

export const streamRouter = Router();
streamRouter.use(requireAuth);

const MAX_MESSAGE_LENGTH = 50_000;
const FLUSH_DEBOUNCE_MS = 1_000;

async function getConversation(convId: string, userId: string) {
  // own chat, or a chat of a project the user is a member of (services/sharedProjects.ts)
  if (!/^[0-9a-f-]{36}$/i.test(convId) || !await convAccess(convId, userId)) return null;
  const result = await query<{
    id: string; model: string; metadata: Record<string, unknown>;
  }>(
    'SELECT id, model, metadata FROM conversations WHERE id = $1 AND status != $2',
    [convId, 'deleted'],
  );
  return result.rows[0] ?? null;
}

// Set up SSE response headers + a periodic keep-alive ping. Returns the timer
// so the caller can clear it on close. The keep-alive forces buffering proxies
// (Synology Application Portal, CDN, etc.) to flush response body to the client.
function startSse(res: Response): NodeJS.Timeout {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
    else clearInterval(keepAlive);
  }, 5000);
  return keepAlive;
}

// ────────────────────────────────────────────────────────────────────────────
// Shared start-or-join helper used by both GET and POST handlers.
//
// Preconditions (caller's responsibility):
//   - `userMessage` is non-empty and length-validated
//   - conversation has been fetched and ownership-checked
//   - auth status has been verified ('authenticated')
//
// Behaviour:
//   - If a task is already running for this conversation → SSE-subscribe only
//     (no INSERTs, no spawn). Closing the request unsubscribes but never
//     aborts the running task.
//   - Otherwise → INSERT user message, pre-create assistant placeholder,
//     load attachments, spawn `runConversationTask` in the background, and
//     SSE-subscribe.
// ────────────────────────────────────────────────────────────────────────────
async function startOrJoinStream(
  req: Request,
  res: Response,
  conv: { id: string; model: string; metadata: Record<string, unknown> },
  userMessage: string,
  attachmentIds: string[],
  /** Instructions for Claude in front of this message (device sessions), never stored as the user's text */
  promptPrefix?: string,
  replyTo?: ReplyQuote,
  choice?: boolean,
): Promise<void> {
  // ── Join an in-flight task if one exists for this conversation ──
  const existing = broker.getActiveTask(conv.id);
  if (existing) {
    // shared chat: a question of another member waits in the queue instead of being lost ("na <naam>")
    const running = askerOf.get(conv.id);
    if (userMessage.trim() && running && running !== req.user!.userId && (await convAccess(conv.id, req.user!.userId))?.shared) {
      await queue.enqueue(conv.id, req.user!.userId, userMessage, attachmentIds);
      stoppedByUser.delete(conv.id);
      await publishQueue(conv.id);
    }
    addActive(req.user!.userId);
    const userActiveCleanup = () => removeActive(req.user!.userId);

    const keepAlive = startSse(res);
    const unsubscribe = broker.subscribe(conv.id, res, /* replayHistory */ true);

    let closed = false;
    req.on('close', () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      unsubscribe();
      userActiveCleanup();
      // NB: deliberately no abort — the task keeps running.
    });
    return;
  }

  // ── Fresh start: wire this requester first, so it receives every event of the run ──
  addActive(req.user!.userId);
  const userActiveCleanup = () => removeActive(req.user!.userId);

  const keepAlive = startSse(res);
  const unsubscribe = broker.subscribe(conv.id, res, /* replayHistory */ false);

  let closed = false;
  req.on('close', () => {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
    unsubscribe();
    userActiveCleanup();
    // Deliberately NOT aborting the task — it keeps running so other tabs
    // (and a future reconnect) still receive its output.
  });

  await startConversationRun({
    userId: req.user!.userId,
    role: req.user!.role,
    language: req.user!.language ?? 'nl',
    conv,
    userMessage,
    attachmentIds,
    push: true,
    promptPrefix,
    replyTo,
    choice,
  });
}

export interface ReplyQuote { id: string; role: string; name: string; text: string }

/** Quote of an earlier message in this conversation (max 200 chars, plain text), or null when it is not in it */
async function buildReplyQuote(convId: string, messageId: string, userName: string): Promise<ReplyQuote | null> {
  if (!/^[0-9a-f-]{36}$/i.test(messageId)) return null;
  const r = await query<{ id: string; role: string; content: string }>(
    'SELECT id, role, content FROM messages WHERE id = $1 AND conversation_id = $2', [messageId, convId]);
  const m = r.rows[0];
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
  let text = m.content;
  if (m.role === 'assistant' && text.trimStart().startsWith('[')) {
    try {
      const ev = JSON.parse(text) as Array<{ type?: string; text?: string; content?: string }>;
      text = ev.filter((e) => e.type === 'text').map((e) => e.text ?? e.content ?? '').join('\n');
    } catch { /* plain text */ }
  }
  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[#>\s*+-]+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (text.length > 200) text = text.slice(0, 199).trimEnd() + '…';
  return { id: m.id, role: m.role, name: m.role === 'assistant' ? 'Claude' : userName, text };
}

export interface StartRunOptions {
  userId: string;
  role: string;
  language: string;
  conv: { id: string; model: string; metadata: Record<string, unknown> };
  userMessage: string;
  attachmentIds: string[];
  /** Extra system prompt for this run (Telegram/WhatsApp chat style) */
  appendSystemPrompt?: string;
  /** Web runs: push when the answer is ready and no app window is on screen */
  push?: boolean;
  /** Instructions for Claude in front of the user's message; the stored message stays the user's own text */
  promptPrefix?: string;
  /** Sent by the app itself (e.g. continue after a restart): shown as a small notice, not as the user's bubble */
  auto?: AutoKind;
  /** The user replies to an earlier message: quote goes to Claude and is stored in metadata.reply_to */
  replyTo?: ReplyQuote;
  /** Answer from a keuze card: stored with metadata.choice, the chat shows no bubble for it */
  choice?: boolean;
  /** The agent that answers this turn as the main thread (Telegram agent bot): connector and M365 rights follow this agent, not every agent of the bot */
  agentId?: string;
  /** Group run (Telegram group): guest rights, no connectors of the owner at all */
  guest?: boolean;
  /** This run only is privileged (admin rights, admin home and workspace), for an admin owner: set by services/tasks.ts for a task with run_as_admin. Never stored in the conversation. */
  asAdmin?: boolean;
}

/**
 * Start a Claude run for a conversation without any HTTP involved (web stream handlers and the
 * Telegram bot). Persists the user message and an assistant placeholder, then runs in the background.
 * Returns busy when a run is already active for this conversation.
 */
/** report: a workplace of this chat finished; login: a login card succeeded; nudge: a workplace stopped before its task was done */
export type AutoKind = 'resume' | 'limit' | 'task' | 'agent' | 'delegation' | 'report' | 'login' | 'nudge';

const askerOf = new Map<string, string>(); // conversation -> user whose run is active (shared projects: queue "na <naam>")

export async function startConversationRun(o: StartRunOptions): Promise<{ busy: true } | { busy: false; assistantMsgId: string }> {
  // Take the conversation's task slot synchronously, before any await: otherwise a web and a
  // Telegram start in the same moment both pass the check and the loser breaks the winner's stream.
  const abort = new AbortController();
  let cleanup: () => void;
  try {
    cleanup = broker.registerActiveTask(o.conv.id, () => abort.abort());
  } catch {
    return { busy: true };
  }
  askerOf.set(o.conv.id, o.userId);
  const rawCleanup = cleanup;
  cleanup = () => { askerOf.delete(o.conv.id); rawCleanup(); };
  try {
    return await prepareAndRun(o, { abort, cleanup });
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Run an approved admin_run request: the saved follow-up question runs privileged in its own task conversation (services/adminRequests.ts). */
export async function startApprovedAdminRun(convId: string, ownerId: string, userMessage: string, promptPrefix: string): Promise<{ busy: true } | { busy: false; assistantMsgId: string }> {
  const conv = await getConversation(convId, ownerId);
  const u = (await query<{ role: string; language: string | null }>('SELECT role, language FROM users WHERE id = $1 AND is_active = true', [ownerId])).rows[0];
  if (!conv || !u) throw new AppError(404, 'Gesprek of eigenaar niet gevonden');
  if (u.role !== 'admin') throw new AppError(403, 'De eigenaar van de taak is geen beheerder of eigenaar meer');
  return startConversationRun({ userId: ownerId, role: u.role, language: u.language ?? 'nl', conv, attachmentIds: [], push: true, userMessage, promptPrefix, auto: 'task', asAdmin: true });
}

async function prepareAndRun(
  o: StartRunOptions,
  reserved: { abort: AbortController; cleanup: () => void },
): Promise<{ busy: false; assistantMsgId: string }> {
  const conv = o.conv;
  // the conversation goes on now: a resume planned after a usage limit is no longer needed
  if (o.auto !== 'limit') {
    try { const { cancelScheduledResume } = await import('../services/scheduler'); await cancelScheduledResume(conv.id); } catch { /* ignore */ }
  }
  const userMessage = o.userMessage;
  const attachmentIds = o.attachmentIds;
  // a finished workplace or a succeeded login continues the user's own chat: treat it like the user's turn
  const userTurn = !o.auto || o.auto === 'report' || o.auto === 'login';
  const meta = conv.metadata as { claude_session_id?: string; claude_session_id_admin?: string; isSystem?: boolean; delegated_privileged?: boolean; delegation_id?: string };
  const metaShared = conv.metadata as { claude_sessions?: Record<string, string> };

  // Chat in a project: runs in the project dir with its instructions. In a shared project every question runs as the asker.
  let project: Awaited<ReturnType<typeof projectRunInfo>> | null = null;
  let projectOwnerId: string | null = null;
  // Follow-up in the chat of a run_as_admin task: an admin owner runs privileged right away (own admin session);
  // a non-admin gets the instruction to file an admin_run request (services/adminRequests.ts). Never for automatic messages.
  let followUpPrefix = '';
  if (userTurn && !o.asAdmin && meta.isSystem !== true) {
    try {
      const ar = await import('../services/adminRequests');
      const t = await ar.adminTaskOfConversation(conv.id);
      if (t && o.role === 'admin' && o.userId === t.ownerId) {
        o.asAdmin = true;
        followUpPrefix = 'Deze run heeft admin-rechten voor deze opdracht (dezelfde als de admin-chat). Gebruik ze alleen voor wat de gebruiker vraagt.';
        await auditLog(o.userId, 'task.run_as_admin', 'task', t.taskId, '', { source: 'follow-up', conversation_id: conv.id }).catch(() => {});
      } else if (t && o.role !== 'admin') followUpPrefix = ar.adminRunRequestNote();
    } catch (e) { console.error('[stream] follow-up admin check failed:', (e as Error).message); }
  }
  const adminRun = o.asAdmin === true && o.role === 'admin';
  const isSystemConv0 = meta.isSystem === true || meta.delegated_privileged === true || adminRun;
  if (!isSystemConv0) {
    try {
      const prow = (await query<{ project_id: string | null; team_project_id: string | null }>('SELECT project_id, team_project_id FROM conversations WHERE id = $1', [conv.id])).rows[0];
      const pid = prow?.project_id;
      const pa = pid ? await projectAccess(pid, o.userId) : null;
      if (pa) { project = await projectRunInfo(pa, prow?.team_project_id ?? null); projectOwnerId = pa.ownerId; }
    } catch (e) { console.error('[stream] project lookup failed:', (e as Error).message); }
  }
  const sharedProject = !!project?.shared;
  let askerName = '';
  if (sharedProject) askerName = (await query<{ n: string }>('SELECT COALESCE(name, email) AS n FROM users WHERE id = $1', [o.userId])).rows[0]?.n ?? '';
  // a session file lives in the home of whoever ran it: in a shared project each member has his own session
  let sessionId = sharedProject
    ? (metaShared.claude_sessions?.[o.userId] ?? (!metaShared.claude_sessions && o.userId === projectOwnerId ? meta.claude_session_id ?? null : null))
    : (adminRun ? (meta.claude_session_id_admin ?? null) : (meta.claude_session_id ?? null));
  // token saver A (per user, off by default): after >1 h silence and >60k context start a new session with a digest
  let coldDigest: string | null = null;
  if (sessionId && !o.auto && !sharedProject && !meta.delegation_id) {
    try {
      const { coldRestart } = await import('../services/tokenSaver');
      const cold = await coldRestart(o.userId, conv.id, sessionId);
      if (cold) {
        console.log(`[tokensaver] cold restart conv=${conv.id} idle=${cold.idleMin}min context=${Math.round(cold.tokens / 1000)}k`);
        coldDigest = cold.digest;
        sessionId = null;
      }
    } catch (e) { console.error('[tokensaver] cold restart failed:', (e as Error).message); }
  }

  // Admin system conversations run privileged (see runTask's privileged option), and so does the
  // workplace of a delegation that came from the admin chat (services/delegations.ts)
  const isSystemConv = (meta.isSystem === true || meta.delegated_privileged === true || adminRun) && o.role === 'admin';

  // a workplace of a delegation: running (again), also after a limit or a restart
  if (meta.delegation_id) {
    try { const { onRunStarted } = await import('../services/delegations'); await onRunStarted(conv.id, conv.metadata); } catch { /* ignore */ }
  }
  // the user goes on in a conversation that delegated work: tell Claude what finished meanwhile
  let promptPrefix = [o.promptPrefix, followUpPrefix].filter(Boolean).join('\n\n') || undefined;
  if (userTurn) {
    try {
      const { reportForParent } = await import('../services/delegations');
      const report = await reportForParent(conv.id);
      if (report) promptPrefix = [report, promptPrefix].filter(Boolean).join('\n\n');
    } catch (e) { console.error('[stream] delegation report failed:', e); }
  }

  // first run after a session reset: new session, so point Claude at the memory it filled before the reset
  if (!sessionId && (conv.metadata as { fresh_after_reset?: boolean }).fresh_after_reset && o.auto !== 'resume') {
    const { RESET_NOTE } = await import('../services/sessionReset');
    promptPrefix = [RESET_NOTE, promptPrefix].filter(Boolean).join('\n\n');
    await query("UPDATE conversations SET metadata = metadata - 'fresh_after_reset' WHERE id = $1", [conv.id]).catch(() => {});
  }

  if (coldDigest) promptPrefix = [coldDigest, promptPrefix].filter(Boolean).join('\n\n');

  if (sharedProject && project) {
    try {
      promptPrefix = [await sharedChatContext(conv.id, o.userId, askerName, !!sessionId), promptPrefix].filter(Boolean).join('\n\n');
    } catch (e) { console.error('[stream] shared context failed:', e); }
  }

  if (o.replyTo) {
    promptPrefix = [promptPrefix, `De gebruiker reageert op dit eerdere bericht van ${o.replyTo.role === 'assistant' ? 'Claude' : 'de gebruiker'}: "${o.replyTo.text}"`].filter(Boolean).join('\n\n');
  }

  // Load ALL active connectors for this user (not just conversation-linked)
  // Plus the connectors that agents shared with this user may use (the owner's, chosen per agent)
  let sharedAgentIds: string[] = [];
  try {
    const { listAgents } = await import('../services/agents');
    sharedAgentIds = (await listAgents(o.userId)).filter((a) => a.is_active && a.owner_id !== o.userId).map((a) => a.id);
  } catch (err) { console.error('[stream] shared agents failed:', err); }
  // Teams chats: "Mijn tools in Teams-chats" (default on) = the asker's OWN active agents and connectors next to the project's
  const teamTools = await import('../services/teamTools');
  const ownTools = sharedProject && !o.guest && !o.agentId && await teamTools.ownToolsEnabled(o.userId);
  const scope = (await import('../services/telegram/groupFilter')).connectorScope({
    sharedProject: !!sharedProject, guest: !!o.guest, sharedAgentIds, ownTools, ownAgentIds: ownTools ? await teamTools.ownAgentIds(o.userId) : [],
  });
  const connResult = await query<{
    id: string; name: string; type: string; config: Record<string, unknown>; credentials_enc: string | null; owner_id: string; agent_name: string | null; agent_id: string | null;
  }>(
    `SELECT id, name, type, config, credentials_enc, user_id AS owner_id, NULL::text AS agent_name, NULL::text AS agent_id
     FROM connectors
     WHERE user_id = $1 AND is_active = true AND NOT $4::boolean
     UNION ALL
     SELECT c.id, c.name || ' (' || a.name || ')', c.type, c.config, c.credentials_enc, c.user_id, a.name, a.id::text
     FROM agent_connectors ac
     JOIN agents a ON a.id = ac.agent_id JOIN connectors c ON c.id = ac.connector_id AND c.user_id = a.user_id
     WHERE ac.agent_id = ANY($2::uuid[]) AND c.is_active = true AND NOT $4::boolean
     UNION ALL
     -- connectors that members share with the project (their own, see routes/projects.ts)
     SELECT c.id, c.name || ' (' || p.name || ')', c.type, c.config, c.credentials_enc, c.user_id, NULL::text, NULL::text
     FROM projects p
     JOIN connectors c ON TRUE
     WHERE p.id = $3::uuid AND c.is_active = true
       -- Teams v3: in a team project the team connectors minus the ones switched off, plus the own ones added to the project
       AND ((EXISTS (SELECT 1 FROM project_connectors pc WHERE pc.project_id = p.id AND pc.connector_id = c.id)
             AND NOT EXISTS (SELECT 1 FROM team_project_links l WHERE l.tp_id = $5::uuid AND l.kind = 'connector' AND l.ref_id = c.id AND l.state = 'off'))
         OR EXISTS (SELECT 1 FROM team_project_links l WHERE l.tp_id = $5::uuid AND l.kind = 'connector' AND l.ref_id = c.id AND l.state = 'on'))
     ORDER BY agent_name NULLS FIRST, name, id`,
    // shared project: only the connectors the project shares (no own connectors of the asker or the owner outside it)
    [o.userId, scope.agentIds, scope.projectOnly ? project!.id : null, scope.noOwn, sharedProject ? project!.tpId ?? null : null],
  );

  // shared project: an own connector can also be a project connector: use every row once
  if (sharedProject) {
    const seen = new Set<string>();
    connResult.rows = connResult.rows.filter((c) => { const k = `${c.id}|${c.agent_id ?? ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
  }

  // connectors limited to chosen agents (config.agent_ids): only for the owner's main Claude and those agents
  let runAgents: string[] = [];
  let directAgentBlock = '';
  const m365Denied: Array<{ name: string; config: Record<string, unknown> }> = [];
  {
    const { runAgentIds, connectorAllowed } = await import('../services/ninjaone');
    runAgents = o.agentId ? [o.agentId] : await runAgentIds(meta as Record<string, unknown>);
    // direct chat with one agent (metadata.agent_id): the whole conversation is that agent
    const directId = (meta as { agent_id?: unknown }).agent_id;
    if (typeof directId === 'string' && !o.agentId) {
      try {
        const { listAgents } = await import('../services/agents');
        const { agentDirectBlock } = await import('../services/agentCharacter');
        const ag = (await listAgents(o.userId)).find((x) => x.id === directId && x.is_active);
        if (ag) { directAgentBlock = agentDirectBlock(ag); runAgents = [ag.id]; }
      } catch (err) { console.error('[stream] direct agent failed:', err); }
    }
    connResult.rows = connResult.rows.filter(c => connectorAllowed(c.config ?? {}, runAgents));
    // GDAP helpdesk: only the owner's own connector, in the main Claude or agent Mailer (never other agents, shared agents or projects)
    const GDAP_AGENT_IDS = ['003dcc61-3e73-4a7d-ba07-3bff48e74d8f'];
    connResult.rows = connResult.rows.filter((c) => c.type !== 'gdap'
      || (c.owner_id === o.userId && !c.agent_id && !sharedProject && runAgents.every((a) => GDAP_AGENT_IDS.includes(a))));
    // Microsoft 365 is opt-in per agent (config.agent_access: agent id -> 'read' | 'write'; no entry = no access).
    // The owner's own main Claude (no agent in the run) keeps full access.
    connResult.rows = connResult.rows.filter((c) => {
      if (c.type !== 'm365') return true;
      const agents = c.agent_id ? [c.agent_id] : runAgents;
      const ok = m365RunMode(c.config?.agent_access, agents) !== null;
      if (!ok) m365Denied.push({ name: c.name, config: c.config ?? {} });
      return ok;
    });
  }

  const connectors: ConnectorConfig[] = connResult.rows.map(c => ({
    name: c.name,
    type: c.type as ConnectorConfig['type'],
    config: c.agent_name ? { ...c.config, agentOnly: c.agent_name } : c.config,
    credentials: c.credentials_enc
      ? (() => { try { return JSON.parse(decrypt(c.credentials_enc!)) as Record<string, unknown>; } catch { return {}; } })()
      : {},
  }));
  // own tools in a Teams chat: which of the asker's own connectors/agents were in this run (label + audit, see runConversationTask)
  const ownToolInfo: OwnToolInfo | null = ownTools ? {
    connectors: connResult.rows.filter((c) => c.owner_id === o.userId).map((c) => ({ name: c.name, type: c.type, alias: c.name.replace(/[^a-zA-Z0-9_-]/g, '_') })),
    agentIds: scope.agentIds,
  } : null;
  if (ownToolInfo && (ownToolInfo.connectors.length || ownToolInfo.agentIds.length)) promptPrefix = [teamTools.TEAM_TOOLS_PROMPT, promptPrefix].filter(Boolean).join('\n\n');
  // M365 tenants this agent may not use: no token, but a clear note (and the stale token file is removed)
  for (const d of m365Denied) connectors.push({ name: d.name, type: 'm365', config: { ...d.config, m365Denied: true }, credentials: {} });
  // Microsoft 365: trade the stored refresh token for a fresh Graph access token for this run
  // Rights per agent (config.agent_access): an agent set to "read" gets a token with only read rights
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'm365' || !row.credentials_enc) return;
    const access = (row.config.agent_access ?? {}) as Record<string, string>;
    const agents = row.agent_id ? [row.agent_id] : runAgents;
    const mode: 'read' | 'write' = m365RunMode(access, agents) ?? 'read';
    // names for the prompt: agents of the owner with read / no access (only relevant for a full-access main run)
    const own = mode === 'write' ? (await query<{ id: string; name: string }>('SELECT id::text AS id, name FROM agents WHERE user_id = $1 AND is_active = true ORDER BY name', [row.owner_id])).rows : [];
    const names = (f: (id: string) => boolean) => own.filter((a) => f(a.id)).map((a) => a.name);
    connectors[i].config = { ...connectors[i].config, m365Mode: mode,
      readOnlyAgents: names((id) => access[id] === 'read'), noAccessAgents: names((id) => access[id] !== 'read' && access[id] !== 'write') };
    try {
      connectors[i].credentials = { access_token: await graphAccessToken(row.owner_id, String(row.config.tenantId), row.credentials_enc, mode) };
    } catch (err) {
      connectors[i].credentials = { error: (err as Error).message };
    }
  }));

  // Google Search Console: trade the stored refresh token for a fresh access token for this run
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'google-search-console' || !row.credentials_enc) return;
    try {
      const { accessTokenFor } = await import('../services/googleSearchConsole');
      connectors[i].credentials = { access_token: await accessTokenFor(row.credentials_enc) };
    } catch (err) {
      connectors[i].credentials = { error: (err as Error).message };
    }
  }));

  // NinjaOne: Claude gets a per-run proxy token, never the client secret
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'ninjaone') return;
    try {
      const { issueNinjaToken, ninjaBase } = await import('../services/ninjaone');
      connectors[i].credentials = { token: await issueNinjaToken(row.owner_id, row.id) };
      connectors[i].config = { ...row.config, base: ninjaBase(row.config) };
    } catch (err) {
      connectors[i].credentials = {};
      console.error('[stream] ninjaone token failed:', err);
    }
  }));

  // Algemene API-koppeling: token per run voor de proxy, nooit het geheim; de leernotitie gaat mee in de prompt
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'api') return;
    try {
      const { issueApiToken, apiBase } = await import('../services/apiConn');
      const notes = (await query<{ notes: string | null }>('SELECT notes FROM connectors WHERE id = $1', [row.id])).rows[0]?.notes ?? '';
      connectors[i].credentials = { token: await issueApiToken(row.owner_id, row.id) };
      connectors[i].config = { ...row.config, base: apiBase(row.config)?.href.replace(/\/+$/, '') ?? '', notes };
    } catch (err) {
      connectors[i].credentials = {};
      console.error('[stream] api token failed:', err);
    }
  }));

  // GRIPP: Claude gets a per-run proxy token, never the API token
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'gripp') return;
    try {
      const { issueGrippToken } = await import('../services/gripp');
      connectors[i].credentials = { token: await issueGrippToken(row.owner_id, row.id) };
    } catch (err) {
      connectors[i].credentials = {};
      console.error('[stream] gripp token failed:', err);
    }
  }));

  // AgentHub: Claude gets a per-run proxy token, never the agent token
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'agenthub') return;
    try {
      const { issueAgentHubToken } = await import('../services/agenthub');
      connectors[i].credentials = { token: await issueAgentHubToken(row.owner_id, row.id) };
    } catch (err) {
      connectors[i].credentials = {};
      console.error('[stream] agenthub token failed:', err);
    }
  }));

  // Microsoft 365 (app): Claude gets a per-run proxy token, never the client secret
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'm365app') return;
    try {
      const { issueM365appToken } = await import('../services/m365app');
      connectors[i].credentials = { token: await issueM365appToken(row.owner_id, row.id) };
    } catch (err) {
      connectors[i].credentials = {};
      console.error('[stream] m365app token failed:', err);
    }
  }));

  // iCloud / Gmail (IMAP): Claude gets a per-run proxy token, never the app password
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'icloud' && row.type !== 'gmail' && row.type !== 'imap') return;
    try {
      const { issueIcloudToken } = await import('../services/icloud');
      connectors[i].credentials = { token: await issueIcloudToken(row.owner_id, row.id) };
    } catch (err) {
      connectors[i].credentials = {};
      console.error('[stream] icloud token failed:', err);
    }
  }));

  // GDAP helpdesk: per-run proxy token (read + propose only), never a Microsoft token
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'gdap') return;
    try {
      const { issueGdapToken, isGdapOwner } = await import('../services/gdap');
      if (!(await isGdapOwner(row.owner_id))) throw new Error('not owner');
      connectors[i].credentials = { token: await issueGdapToken(row.owner_id, row.id, conv.id) };
    } catch (err) {
      connectors[i].credentials = {};
      console.error('[stream] gdap token failed:', err);
    }
  }));

  // Outlook.com (Graph, personal account): per-run proxy token, never a Microsoft token
  await Promise.all(connResult.rows.map(async (row, i) => {
    if (row.type !== 'outlook') return;
    try {
      const { issueOutlookToken } = await import('../services/outlook');
      connectors[i].credentials = { token: await issueOutlookToken(row.owner_id, row.id) };
    } catch (err) {
      connectors[i].credentials = {};
      console.error('[stream] outlook token failed:', err);
    }
  }));

  // Telegram / WhatsApp as a pseudo-connector: a fresh per-run token, only for channels the user allows
  // also in the admin chat (isSystemConv): an admin must be able to reach their own channels
  if (!o.guest) {
    try {
      const { issueClaudeToken } = await import('../services/messenger');
      const issued = await issueClaudeToken(o.userId, (typeof (meta as { task_id?: unknown }).task_id === 'string'
        ? (await query<{ b: string | null }>('SELECT telegram_bot_id::text AS b FROM scheduled_tasks WHERE id = $1 AND user_id = $2', [(meta as { task_id: string }).task_id, o.userId])).rows[0]?.b : null) ?? undefined,
        { history: !sharedProject && !o.agentId && userTurn && !meta.delegation_id && !(meta as { task_id?: unknown }).task_id && !(meta as { agent_id?: unknown }).agent_id,
          taskConversationId: typeof (meta as { task_id?: unknown }).task_id === 'string' ? conv.id : undefined });
      if (issued) connectors.push({ name: 'Telegram/WhatsApp', type: 'messenger', config: { channels: issued.channels, contacts: issued.contacts, history: issued.history, recipientsPerHour: issued.recipientsPerHour, botName: issued.botName }, credentials: { token: issued.token } });
    } catch (err) {
      console.error('[stream] messenger token failed:', err);
    }
  }

  // Devices (Claude Agent) as a pseudo-connector: per-run token, only when there are devices.
  // Every chat, Telegram/WhatsApp and the admin chat: own devices only.
  if (!sharedProject && !o.guest) {
    try {
      const { issueClaudeToken } = await import('../services/devices');
      const issued = await issueClaudeToken(o.userId);
      if (issued) connectors.push({ name: 'Apparaten', type: 'devices', config: { devices: issued.devices }, credentials: { token: issued.token } });
    } catch (err) {
      console.error('[stream] devices token failed:', err);
    }
  }

  // Team files (Teams > Bestanden): in a team with a Microsoft 365 link Claude gets a per-run proxy token, never a Graph token
  if (sharedProject && project) {
    try {
      const { getTeamM365 } = await import('../services/teamFiles');
      const link = await getTeamM365(project.id);
      if (link) {
        const { issueTeamFilesToken } = await import('../services/teamTakeover');
        connectors.push({ name: 'Teambestanden', type: 'teamfiles', config: { tenant: link.tenantName, write: link.write }, credentials: { token: await issueTeamFilesToken(o.userId, project.id, conv.id) } });
      }
    } catch (err) {
      console.error('[stream] teamfiles token failed:', err);
    }
  }

  // Shared lessons (what went wrong before and what works) for the connectors of this run,
  // plus a token so Claude can add one. Personal facts stay in the account's own memory.
  try {
    const { lessonsFor, issueLessonToken } = await import('../services/lessons');
    const { memoryCore, issueMemoryToken } = await import('../services/memory');
    const { getBudget } = await import('../services/contextBudget');
    const types = connectors.map((c) => c.type as string);
    if (sharedProject && project) {
      // shared project: only the project memory; no personal memory (not of the asker, not of the owner), no lessons token
      const { projectMemoryCore, issueProjectToken } = await import('../services/sharedProjects');
      const { profileLines } = await import('../services/teamKnowledge');
      connectors.push({ name: 'Gedeelde kennis', type: 'lessons',
        config: { lessons: await lessonsFor(types), projectMemory: await projectMemoryCore(project.id, project.tpId ?? null), teamProfiles: await profileLines(project.id), budgetTokens: await getBudget(o.userId) },
        credentials: { projectMemoryToken: await issueProjectToken(o.userId, project.id, conv.id, project.tpId ?? null) } });
    } else if (o.guest) {
      // group run: only the shared lessons, no personal memory and no tokens of the owner
      connectors.push({ name: 'Gedeelde kennis', type: 'lessons', config: { lessons: await lessonsFor(types), budgetTokens: await getBudget(o.userId) }, credentials: {} });
    } else {
    // personal memory (database, per user) rides along: a small core here, the rest Claude searches
    connectors.push({ name: 'Gedeelde kennis', type: 'lessons',
      config: { lessons: await lessonsFor(types), memory: await memoryCore(o.userId), budgetTokens: await getBudget(o.userId), instructions: (await (await import('../services/learning')).getSettings(o.userId)).instructions },
      credentials: { token: await issueLessonToken(o.userId), memoryToken: await issueMemoryToken(o.userId) } });
    }
  } catch (err) {
    console.error('[stream] lessons failed:', err);
  }

  // Persist user message (only on a fresh start — not on join, handled above)
  // The message keeps its attachments, so the chat shows their thumbnails after a reload
  let msgAtts: Array<{ id: string; original_name: string; mime_type: string; size_bytes: number }> = [];
  if (attachmentIds.length > 0) {
    msgAtts = (await query<{ id: string; original_name: string; mime_type: string; size_bytes: number }>(
      'SELECT id, original_name, mime_type, size_bytes FROM conversation_attachments WHERE id = ANY($1) AND user_id = $2 AND conversation_id = $3',
      [attachmentIds, o.userId, conv.id])).rows;
  }
  const userMsgRow = await query<{ id: string }>(
    'INSERT INTO messages (conversation_id, role, content, metadata, user_id) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id',
    [conv.id, 'user', userMessage, JSON.stringify({ ...(msgAtts.length ? { attachments: msgAtts } : {}), ...(o.auto ? { auto: o.auto } : {}), ...(o.replyTo ? { reply_to: o.replyTo } : {}), ...(o.choice ? { choice: true } : {}) }), o.auto ? null : o.userId],
  );
  // a sent message puts the chat on top of the list right away, not only once the answer is done
  await query('UPDATE conversations SET updated_at = NOW() WHERE id = $1', [conv.id]).catch(() => undefined);
  broadcastSse('conversation-update', { action: 'message', userId: o.userId, conversationId: conv.id });
  if (sharedProject && project && !o.auto) {
    await query(`INSERT INTO conversation_reads (conversation_id, user_id, last_read_at) VALUES ($1,$2,now())
                 ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_read_at = now()`, [conv.id, o.userId]).catch(() => undefined);
    void notifyMembers(project.id, { action: 'shared', conversationId: conv.id, userId: o.userId });
    // team: @mentions of members get a notification; the others get the usual push
    void import('../services/teams').then(async (tm) => {
      const named = await tm.recordMentions({ projectId: project!.id, projectName: project!.name, conversationId: conv.id, messageId: userMsgRow.rows[0].id, fromId: o.userId, fromName: askerName, content: userMessage });
      void pushToOthers(project!.id, project!.name, conv.id, o.userId, askerName, userMessage, new Set(named));
    }).catch((e) => console.error('[teams] mentions failed:', (e as Error).message));
  }

  // Live list: a new conversation gets a provisional title from the first message right away (the AI title
  // follows after the run), and every open client refreshes its preview line without a reload.
  {
    const convMeta = conv.metadata as { delegation_id?: string; isSystem?: boolean; task_id?: string };
    const firstLine = userMessage.trim().replace(/\s+/g, ' ');
    let titled = false;
    if (!convMeta.delegation_id && !convMeta.isSystem && !convMeta.task_id && firstLine) {
      const provisional = firstLine.slice(0, 80) + (firstLine.length > 80 ? '…' : '');
      const r = await query(
        `UPDATE conversations SET title = $1 WHERE id = $2 AND (title IS NULL OR btrim(title) IN ('', 'Nieuw gesprek', 'New conversation')) RETURNING id`,
        [provisional, conv.id],
      ).catch(() => ({ rows: [] as unknown[] }));
      titled = r.rows.length > 0;
    }
    broadcastSse('conversation-update', { action: titled ? 'title' : 'message', userId: o.userId, conversationId: conv.id });
  }

  // A conversation imported from the laptop that now has a NAS turn must never be overwritten by a
  // later laptop sync. Marked before the run starts, so a failed or stopped run counts too.
  // (scripts/importHistory.ts also treats any non-laptop message as a NAS turn.)
  const laptopMeta = conv.metadata as { laptop_session_id?: string; continued_on_nas?: boolean };
  if (laptopMeta.laptop_session_id && !laptopMeta.continued_on_nas) {
    await query(
      `UPDATE conversations SET metadata = metadata || '{"continued_on_nas": true}'::jsonb WHERE id = $1`,
      [conv.id],
    ).catch((e) => console.error('[stream] Failed to mark continued_on_nas:', e));
  }

  // Pre-create the assistant message row with empty content + streaming flag.
  // We will UPDATE it incrementally as events arrive, so a refresh during the
  // stream still shows the partial text.
  const assistantInsert = await query<{ id: string }>(
    `INSERT INTO messages (conversation_id, role, content, metadata)
     VALUES ($1, 'assistant', '', $2::jsonb)
     RETURNING id`,
    [conv.id, JSON.stringify({ streaming: true, ...(sharedProject ? { asked_by: { id: o.userId, name: askerName } } : {}) })],
  );
  const assistantMsgId = assistantInsert.rows[0].id;
  broker.publish(conv.id, 'run_start', { userMessage, assistantMsgId, ...(sharedProject ? { by: { id: o.userId, name: askerName } } : {}) });

  // Load conversation attachments (also for the admin chat; files are read by absolute path)
  const attachmentInfos: AttachmentInfo[] = [];
  if (attachmentIds.length > 0) {
    const attResult = await query<{ id: string; stored_name: string; mime_type: string; original_name: string; size_bytes: string; purged_at: string | null }>(
      'SELECT id, stored_name, mime_type, original_name, size_bytes::text AS size_bytes, purged_at FROM conversation_attachments WHERE id = ANY($1) AND user_id = $2',
      [attachmentIds, o.userId]
    );
    await query('UPDATE conversation_attachments SET sent_at = now() WHERE id = ANY($1) AND user_id = $2 AND sent_at IS NULL',
      [attachmentIds, o.userId]).catch((e) => console.error('[attachments] mark sent failed:', e));
    const ws = getUserWorkspace(o.userId);
    for (const att of attResult.rows) {
      const isImage = att.mime_type.startsWith('image/');
      let filePath = join(ws, 'attachments', conv.id, att.stored_name);
      // shared project: the agent reads the project copy (every member and a team run can reach it)
      const bigFile = Number(att.size_bytes) > 100 * 1048576; // too big to copy into memory / the project dir
      if (sharedProject && !bigFile) {
        try {
          const { syncAttachment } = await import('../services/projectFiles');
          const pc = await syncAttachment(att.id, false);
          if (pc) filePath = pc.abs;
        } catch (e) { console.error('[stream] project copy failed:', (e as Error).message); }
      }
      let textContent: string | undefined;
      if (att.purged_at) {
        textContent = `Bijlage ${att.original_name} is verlopen en van de server verwijderd; de inhoud is niet meer beschikbaar.`;
      } else if (isVideoFile(att.original_name, att.mime_type)) {
        // video: Claude cannot play it; give it duration and the extracted frames (the files service converts first)
        try {
          const v = await waitProcessed(att.id);
          if (v) { filePath = join(ws, 'attachments', conv.id, v.stored_name); textContent = describeVideo(v, o.userId, conv.id); }
        } catch (e) { console.error('[stream] video info failed:', (e as Error).message); }
      } else if (!isImage && !bigFile) {
        try {
          // binary files (PDF, Office, zip): no inline text, Claude reads them via the path (null bytes break the CLI args)
          const buf = readFileSync(filePath);
          if (!buf.subarray(0, 8000).includes(0) && !/^(application\/(pdf|zip|octet-stream|vnd\.)|audio\/|video\/)/.test(att.mime_type)) {
            const raw = buf.toString('utf-8');
            textContent = raw.length > 60000 ? raw.slice(0, 60000) + '\n[... afgekapt ...]' : raw;
          }
        } catch { /* can't read */ }
      }
      attachmentInfos.push({ path: filePath, originalName: att.original_name, mimeType: att.mime_type, isImage, textContent });
    }
  }

  // Resolve effective model up front (used by runTask path)
  let effectiveModel = conv.model;
  if (!effectiveModel || effectiveModel === 'claude-opus-4-5') {
    const u = await query<{ default_model: string | null }>(
      'SELECT default_model FROM users WHERE id = $1',
      [o.userId],
    );
    effectiveModel = u.rows[0]?.default_model ?? 'sonnet';
  }

  // Kick the task off in the background; listeners follow it through the broker.
  void runConversationTask({
    project,
    askedBy: sharedProject ? { id: o.userId, name: askerName } : null,
    ownToolInfo,
    userId: o.userId,
    language: o.language,
    conv,
    sessionId,
    isSystemConv,
    adminSession: adminRun && !(meta.isSystem === true || meta.delegated_privileged === true),
    connectors,
    attachmentInfos,
    effectiveModel,
    userMessage,
    assistantMsgId,
    reserved,
    // the user's own character (soul, tone, emotion) for the main Claude; runs that are an agent (workplace, agent bot, task with agent) keep the agent's own
    appendSystemPrompt: [!o.agentId && !runAgents.length ? await mainCharacterBlock(o.userId) : '', !o.agentId && !runAgents.length ? await userFilesBlock(o.userId) : '', await styleBlock(o.userId), directAgentBlock, o.appendSystemPrompt].filter(Boolean).join('\n\n') || undefined,
    push: o.push,
    promptPrefix,
    // push guard: only the Owner's own chat message with a plain order to commit/push unlocks pushing for this run (never tasks, resumes, delegations)
    pushOrder: isAdminRole(o.role) && !o.auto && ownerPushOrder(userMessage),
  });
  return { busy: false, assistantMsgId };
}

// SSE streaming via GET — used by EventSource clients and for subscribe-only
// (no `message` query param) reconnects. Long messages should use the POST
// variant below to avoid URL-length proxy limits.
streamRouter.get('/:id/stream', async (req: Request, res: Response, next) => {
  try {
    const conv = await getConversation(String(req.params.id), req.user!.userId);
    if (!conv) throw new AppError(404, 'Gesprek niet gevonden');

    const userMessage = (req.query.message as string | undefined) ?? '';

    // ── Pre-SSE validation: oversized messages get a clean 413 (NOT an SSE
    // error event), so the client can show a normal error UI.
    if (userMessage.length > MAX_MESSAGE_LENGTH) {
      res.status(413).json({ error: 'Bericht te lang (max 50000 tekens)' });
      return;
    }

    // ─── SUBSCRIBE-ONLY MODE ────────────────────────────────────────────────
    // No `message` query param → this is a passive listener (e.g. a second
    // browser tab opened on the same conversation, or a refresh during a
    // stream). Attach to the broker, replay history, and bail. Closing this
    // request must NEVER abort the running task.
    if (!userMessage.trim()) {
      addActive(req.user!.userId);
      const userActiveCleanup = () => removeActive(req.user!.userId);

      const keepAlive = startSse(res);
      const unsubscribe = broker.subscribe(conv.id, res, /* replayHistory */ true);

      let closed = false;
      req.on('close', () => {
        if (closed) return;
        closed = true;
        clearInterval(keepAlive);
        unsubscribe();
        userActiveCleanup();
        // NB: deliberately no abort — the task (if any) keeps running.
      });
      return;
    }

    // ─── START-OR-JOIN MODE ─────────────────────────────────────────────────
    const authStatus = await getAuthStatus(req.user!.userId);
    if (authStatus !== 'authenticated') {
      throw new AppError(422, 'Koppel eerst je Claude-account via Koppelingen → Claude Code.');
    }

    const attachmentIds = ((req.query.attachments as string) ?? '').split(',').filter(Boolean);
    await startOrJoinStream(req, res, conv, userMessage, attachmentIds);
  } catch (err) {
    if (!res.headersSent) {
      next(err);
    } else {
      try {
        const detail = err instanceof Error ? err.message : String(err);
        console.error('[stream] fout na start van de stream:', err);
        res.write(`event: error\ndata: ${JSON.stringify({ message: `Stream fout: ${detail.slice(0, 300)}` })}\n\n`);
      } catch { /* response already gone */ }
      try { res.end(); } catch { /* ignore */ }
    }
  }
});

// SSE streaming via POST — same start-or-join semantics as GET, but accepts
// the user message in a JSON body so long pastes (>~8KB) cannot hit nginx /
// Synology Application Portal URL-length limits. EventSource is GET-only, so
// the client consumes this with `fetch()` and reads `response.body` manually.
streamRouter.post('/:id/stream', async (req: Request, res: Response, next) => {
  try {
    // ── Body validation (mirrors GET's pre-flight checks) ──
    const body = (req.body ?? {}) as { message?: unknown; attachments?: unknown; context?: unknown; reply_to?: unknown; choice?: unknown };
    const userMessage = typeof body.message === 'string' ? body.message : '';
    const context = typeof body.context === 'string' ? body.context.trim().slice(0, 4000) : '';

    if (!userMessage.trim()) {
      res.status(400).json({ error: 'Bericht vereist' });
      return;
    }
    if (userMessage.length > MAX_MESSAGE_LENGTH) {
      res.status(413).json({ error: 'Bericht te lang (max 50000 tekens)' });
      return;
    }

    const conv = await getConversation(String(req.params.id), req.user!.userId);
    if (!conv) throw new AppError(404, 'Gesprek niet gevonden');

    const authStatus = await getAuthStatus(req.user!.userId);
    if (authStatus !== 'authenticated') {
      throw new AppError(422, 'Koppel eerst je Claude-account via Koppelingen → Claude Code.');
    }

    // Normalise attachments: accept array of strings only; ignore other shapes.
    const attachmentIds: string[] = Array.isArray(body.attachments)
      ? body.attachments.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : [];

    let replyTo: ReplyQuote | undefined;
    if (typeof body.reply_to === 'string' && body.reply_to) {
      const q = await buildReplyQuote(conv.id, body.reply_to, 'Jij');
      if (!q) throw new AppError(400, 'Bericht om op te reageren niet gevonden in dit gesprek');
      replyTo = q;
    }
    await startOrJoinStream(req, res, conv, userMessage, attachmentIds, context || undefined, replyTo, body.choice === true && /^(Gekozen|Niets gekozen|Wachtwoord [a-z0-9_-]+ (opgeslagen|niet opgegeven))/.test(userMessage));
  } catch (err) {
    if (!res.headersSent) {
      next(err);
    } else {
      try {
        const detail = err instanceof Error ? err.message : String(err);
        console.error('[stream] fout na start van de stream:', err);
        res.write(`event: error\ndata: ${JSON.stringify({ message: `Stream fout: ${detail.slice(0, 300)}` })}\n\n`);
      } catch { /* response already gone */ }
      try { res.end(); } catch { /* ignore */ }
    }
  }
});

// "Anna typt...": relayed to the other members of a shared project (client throttles to once per 3 s)
streamRouter.post('/:id/typing', async (req: Request, res: Response, next) => {
  try {
    const acc = await convAccess(String(req.params.id), req.user!.userId);
    if (!acc) throw new AppError(404, 'Gesprek niet gevonden');
    if (acc.projectId && acc.shared) {
      const name = (await query<{ n: string }>('SELECT COALESCE(name, email) AS n FROM users WHERE id = $1', [req.user!.userId])).rows[0]?.n ?? '';
      const ids = (await projectMembers(acc.projectId)).map((m) => m.id);
      broadcastSse('shared-typing', { conversationId: acc.conversationId, userId: req.user!.userId, name, memberIds: ids });
    }
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ── Queue: messages sent while Claude is busy ──
streamRouter.get('/:id/queue', async (req: Request, res: Response, next) => {
  try {
    const conv = await getConversation(String(req.params.id), req.user!.userId);
    if (!conv) throw new AppError(404, 'Gesprek niet gevonden');
    res.json({ items: await queue.listQueue(conv.id) });
  } catch (err) { next(err); }
});

streamRouter.post('/:id/queue', async (req: Request, res: Response, next) => {
  try {
    const message = typeof req.body?.message === 'string' ? req.body.message as string : '';
    if (!message.trim()) throw new AppError(400, 'Bericht vereist');
    if (message.length > MAX_MESSAGE_LENGTH) throw new AppError(413, 'Bericht te lang (max 50000 tekens)');
    const conv = await getConversation(String(req.params.id), req.user!.userId);
    if (!conv) throw new AppError(404, 'Gesprek niet gevonden');
    const attachmentIds: string[] = Array.isArray(req.body?.attachments)
      ? (req.body.attachments as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 20) : [];
    await queue.enqueue(conv.id, req.user!.userId, message, attachmentIds);
    // they wait with the message, not in the composer
    if (attachmentIds.length) await query('UPDATE conversation_attachments SET sent_at = now() WHERE id = ANY($1) AND user_id = $2', [attachmentIds, req.user!.userId]);
    stoppedByUser.delete(conv.id);
    await publishQueue(conv.id);
    await drainQueue(conv.id); // idle (it just finished): runs at once
    res.json({ items: await queue.listQueue(conv.id) });
  } catch (err) { next(err); }
});

streamRouter.delete('/:id/queue/:qid', async (req: Request, res: Response, next) => {
  try {
    const conv = await getConversation(String(req.params.id), req.user!.userId);
    if (!conv) throw new AppError(404, 'Gesprek niet gevonden');
    await queue.removeQueued(conv.id, String(req.params.qid));
    await publishQueue(conv.id);
    res.json({ items: await queue.listQueue(conv.id) });
  } catch (err) { next(err); }
});

// Send now: interrupt the current answer and run this message next
streamRouter.post('/:id/queue/:qid/now', async (req: Request, res: Response, next) => {
  try {
    const conv = await getConversation(String(req.params.id), req.user!.userId);
    if (!conv) throw new AppError(404, 'Gesprek niet gevonden');
    if (!await queue.moveToFront(conv.id, String(req.params.qid))) throw new AppError(404, 'Bericht staat niet meer in de wachtrij');
    stoppedByUser.delete(conv.id);
    const active = broker.getActiveTask(conv.id);
    if (active) { drainAfterAbort.add(conv.id); active.abort(); } else await drainQueue(conv.id);
    await publishQueue(conv.id);
    res.json({ items: await queue.listQueue(conv.id) });
  } catch (err) { next(err); }
});

// ── Stop endpoint: aborts the active task for this conversation ──
streamRouter.post('/:id/stream/stop', async (req: Request, res: Response, next) => {
  try {
    const conv = await getConversation(String(req.params.id), req.user!.userId);
    if (!conv) throw new AppError(404, 'Gesprek niet gevonden');
    res.status(200).json({ stopped: await stopConversation(conv.id) });
  } catch (err) {
    next(err);
  }
});

// ────────────────────────────────────────────────────────────────────────────
// Background task runner — owns the AbortController and DB persistence.
// Decoupled from the HTTP request so closing the browser does NOT kill it.
// ────────────────────────────────────────────────────────────────────────────

interface OwnToolInfo { connectors: Array<{ name: string; type: string; alias: string }>; agentIds: string[] }

interface RunArgs {
  ownToolInfo?: OwnToolInfo | null;
  /** The Owner ordered a commit/push in this message (push guard) */
  pushOrder?: boolean;
  userId: string;
  language: string;
  conv: { id: string; model: string; metadata: Record<string, unknown> };
  sessionId: string | null;
  project?: { id: string; name: string; instructions: string; shared?: { gid: number; ownerId: string } | null } | null;
  askedBy?: { id: string; name: string } | null;
  isSystemConv: boolean;
  /** privileged by the run option (task), not by the conversation: its session lives under claude_session_id_admin */
  adminSession?: boolean;
  connectors: ConnectorConfig[];
  attachmentInfos: AttachmentInfo[];
  effectiveModel: string;
  userMessage: string;
  assistantMsgId: string;
  /** Slot already taken by startConversationRun (so two starts cannot both run). */
  reserved?: { abort: AbortController; cleanup: () => void };
  appendSystemPrompt?: string;
  push?: boolean;
  promptPrefix?: string;
}

async function runConversationTask(args: RunArgs): Promise<void> {
  const { userId, language, conv, sessionId, isSystemConv, connectors, attachmentInfos, effectiveModel, userMessage, assistantMsgId } = args;

  const askedMeta = args.askedBy ? { asked_by: args.askedBy } : {};
  const abort = args.reserved?.abort ?? new AbortController();
  let cleanupTask: (() => void) | null = args.reserved?.cleanup ?? null;
  try {
    if (!cleanupTask) cleanupTask = broker.registerActiveTask(conv.id, () => abort.abort());
  } catch (e) {
    // Should not happen — the GET handler checks getActiveTask before calling
    // this. If it does, surface and bail without running. Also clean up the
    // empty assistant placeholder row we inserted before invoking this fn,
    // so it does not stay orphaned with {streaming: true} forever.
    console.error('[stream] registerActiveTask failed:', e);
    try {
      await query(
        "DELETE FROM messages WHERE id = $1 AND content = ''",
        [assistantMsgId],
      );
    } catch (delErr) { console.error('[stream] orphan cleanup failed:', delErr); }
    broker.publish(conv.id, 'error', { message: 'Kon taak niet starten (al bezig?)' });
    broker.publish(conv.id, 'done', {});
    return;
  }
  resetActivity(conv.id); // failsafe for tasks (services/taskWatchdog.ts): progress clock starts now

  // ── Accumulators for DB persistence + final summary ──
  let assistantText = '';
  const assistantEvents: Array<Record<string, unknown>> = [];
  let hasStructured = false;
  let limitHit = false;
  let limitResetAt: string | null = null;
  let limitHitAt = 0;
  let limitMessage = '';
  let doneCostUsd: number | undefined;
  let doneInputTokens = 0;
  const usageOut = new Map<string, number>(); let usageFirst = 0; let usageCalls = 0;
  const agentUse = new Map<string, { out: Map<string, number>; peak: number }>();
  let doneOutputTokens = 0;
  let doneCacheRead = 0;
  let doneCacheCreation = 0;

  // ── Debounced flush of assistant message to DB ──
  let flushTimer: NodeJS.Timeout | null = null;
  // Track the in-flight flush as a Promise so finalize can await it (with a
  // bounded timeout) instead of spinning on a busy-wait. `null` means idle.
  let currentFlushPromise: Promise<void> | null = null;
  let flushDirty = false; // set true if a new event arrived while a flush was running
  // Set true at the start of finalize. Both scheduleFlush and flushNow check
  // this at entry and return immediately, so any rescheduled flush that fires
  // AFTER finalize has cleared the timer (race window) becomes a no-op and
  // cannot revive `streaming: true` after the final UPDATE has cleared it.
  let finalized = false;

  // The stored copy of a tool call never keeps a literal password (sshpass -p, SSHPASS=, "wachtwoord is ...")
  const scrubToolInput = (v: unknown): unknown => {
    if (typeof v === 'string') return scrubIfSecret(v);
    if (Array.isArray(v)) return v.map(scrubToolInput);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, scrubToolInput(x)]));
    return v;
  };

  const computeContent = (): string =>
    hasStructured ? JSON.stringify(assistantEvents) : assistantText;

  const flushNow = async (): Promise<void> => {
    if (finalized) return; // post-finalize: no-op (Fix 3)
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (currentFlushPromise) { flushDirty = true; return; }
    const work = (async (): Promise<void> => {
      try {
        const content = computeContent();
        await query(
          `UPDATE messages SET content = $1, metadata = $2::jsonb WHERE id = $3`,
          [content, JSON.stringify({ streaming: true, ...askedMeta }), assistantMsgId],
        );
      } catch (e) {
        console.error('[stream] incremental flush failed:', e);
      } finally {
        currentFlushPromise = null;
        if (flushDirty && !finalized) {
          flushDirty = false;
          // Schedule another flush soon to pick up changes that arrived during the in-flight write.
          scheduleFlush();
        } else {
          flushDirty = false;
        }
      }
    })();
    currentFlushPromise = work;
    return work;
  };

  const scheduleFlush = (): void => {
    if (finalized) return; // post-finalize: no-op (Fix 3)
    if (flushTimer) return; // already scheduled
    flushTimer = setTimeout(() => { flushTimer = null; void flushNow(); }, FLUSH_DEBOUNCE_MS);
  };

  // A delegation card (services/delegations.ts) goes into this answer and is updated in place
  const injectDelegation = (ev: Record<string, unknown>): void => {
    hasStructured = true;
    const cur = assistantEvents.find((e) => e.type === 'delegation' && e.delegationId === ev.delegationId);
    const sid = broker.publish(conv.id, 'delegation', ev);
    if (cur) Object.assign(cur, ev); else assistantEvents.push({ ...ev, sid });
    void flushNow();
  };
  const unregisterLive = await import('../services/delegations')
    .then((m) => m.registerLiveRun(conv.id, { assistantMsgId, inject: injectDelegation }))
    .catch(() => () => { /* not available */ });

  const handleEvent = (ev: { type: string; [key: string]: unknown }): void => {
    markActivity(conv.id, ev);
    switch (ev.type) {
      case 'limit_note':
        // the owner's account of a shared agent is full: this turn runs on the user's own account (one quiet line)
        hasStructured = true;
        assistantEvents.push({ type: 'limit_note', kind: ev.kind, owner: ev.owner, usableAt: ev.usableAt, at: new Date().toISOString() });
        void flushNow();
        break;
      case 'thinking':
        hasStructured = true;
        assistantEvents.push({ type: 'thinking', thinking: ev.thinking, sid: broker.publish(conv.id, 'thinking', { thinking: ev.thinking }) });
        scheduleFlush();
        break;
      case 'text':
        // Claude Code's own limit line ("You've hit your limit · resets ..."): held back. When another
        // account takes over it is dropped; when all are full the app shows its own notice instead.
        if (typeof ev.text === 'string' && ev.text.length < 300 && /hit your .*limit|limit · resets/i.test(ev.text)) break;
        assistantText += ev.text as string;
        // sid: SSE id stored with the event, so a client seeding from the saved partial skips live duplicates
        assistantEvents.push({ type: 'text', text: ev.text, sid: broker.publish(conv.id, 'text', { text: ev.text }) });
        scheduleFlush();
        break;
      case 'tool_use':
        hasStructured = true;
        assistantEvents.push({ type: 'tool_use', toolName: ev.toolName, toolInput: scrubToolInput(ev.toolInput), toolUseId: ev.toolUseId,
          sid: broker.publish(conv.id, 'tool_use', { toolName: ev.toolName, toolInput: ev.toolInput, toolUseId: ev.toolUseId }) });
        // Flush immediately on tool boundary so a refresh shows accurate progress
        void flushNow();
        break;
      case 'tool_result':
        assistantEvents.push({ type: 'tool_result', toolUseId: ev.toolUseId, content: ev.content, isError: ev.isError,
          sid: broker.publish(conv.id, 'tool_result', { toolUseId: ev.toolUseId, content: ev.content, isError: ev.isError }) });
        void flushNow();
        break;
      case 'agent_start': {
        hasStructured = true;
        // at: the real start of this bubble (for a SendMessage follow-up: the moment it continued), so the
        // "bezig" timer keeps running from there after a reload or a resubscribe instead of starting at 0
        const d: Record<string, unknown> = { toolUseId: ev.toolUseId, agentId: ev.agentId, agentName: ev.agentName, task: ev.task, at: new Date().toISOString() };
        if (ev.resumed === true) d.resumed = true;
        if (typeof ev.ccAgentId === 'string') d.ccAgentId = ev.ccAgentId;
        // t0, steps and errs: stats for /insights (Coach), not shown
        assistantEvents.push({ type: 'agent_start', ...d, sid: broker.publish(conv.id, 'agent_start', d), t0: new Date().toISOString() });
        void flushNow();
        // Claude resumed it itself: the planned automatic follow-up for this agent is no longer needed
        if (ev.resumed === true && typeof ev.ccAgentId === 'string') {
          const cc = ev.ccAgentId;
          void import('../services/scheduler').then((m) => m.dropAgentResume(conv.id, cc)).catch(() => { /* nothing planned */ });
        }
        break;
      }
      case 'agent_interrupted': {
        // An agent stopped by the usage limit: it finishes its task by itself at the reset time (or earlier
        // when an account has room again). The bubble shows "wacht" with that time; Verder stays as fallback.
        hasStructured = true;
        const auto = agentAutoResumeOn();
        const t = typeof ev.resetAt === 'string' ? Date.parse(ev.resetAt) : NaN;
        const resumeAt = new Date(Number.isFinite(t) && t > Date.now() ? t + 60_000 : Date.now() + 30 * 60_000);
        const d: Record<string, unknown> = { toolUseId: ev.toolUseId, agentId: ev.agentId, agentName: ev.agentName, ccAgentId: ev.ccAgentId, reason: ev.reason, at: new Date().toISOString(), ...(auto ? { resumeAt: resumeAt.toISOString() } : {}) };
        assistantEvents.push({ type: 'agent_interrupted', ...d, sid: broker.publish(conv.id, 'agent_interrupted', d) });
        void flushNow();
        if (auto && typeof ev.ccAgentId === 'string') {
          const a = { name: String(ev.agentName), ccAgentId: ev.ccAgentId, reason: 'limit' as const, since: Date.now() };
          void scheduleAgentResume({ userId, conversationId: conv.id, message: '', createdAt: Date.now(), agents: [a] }, resumeAt)
            .then(() => console.log(`[stream] ${a.name} (${a.ccAgentId}) hervat om ${resumeAt.toISOString()}`))
            .catch((e) => console.error('[stream] agent resume schedule failed:', e));
        }
        break;
      }
      case 'agent_meta': {
        // Claude Code's agentId for a bubble, stored so a later SendMessage (also in a next run) finds the agent
        const st = assistantEvents.find((e) => e.type === 'agent_start' && e.toolUseId === ev.toolUseId);
        if (st && typeof ev.ccAgentId === 'string' && !st.ccAgentId) { st.ccAgentId = ev.ccAgentId; void flushNow(); }
        break;
      }
      case 'agent_activity': {
        // live status only, not stored; only the number of tool steps is kept on the agent_start (stats)
        broker.publish(conv.id, 'agent_activity', { toolUseId: ev.toolUseId, toolName: ev.toolName, detail: ev.detail ?? '', at: Date.now() });
        if (ev.toolName !== 'text' && ev.toolName !== 'background') {
          const st = assistantEvents.find((e) => e.type === 'agent_start' && e.toolUseId === ev.toolUseId);
          if (st) st.steps = (Number(st.steps) || 0) + 1;
        }
        break;
      }
      case 'tool_error': {
        // stats only: mark the failed call (main run) or count it on the agent's bubble
        const st = ev.agentBubble
          ? assistantEvents.find((e) => e.type === 'agent_start' && e.toolUseId === ev.agentBubble)
          : assistantEvents.find((e) => e.type === 'tool_use' && e.toolUseId === ev.toolUseId);
        if (st && ev.agentBubble) st.errs = (Number(st.errs) || 0) + 1;
        else if (st) st.err = true;
        break;
      }
      case 'agent_result': {
        hasStructured = true;
        const d = { toolUseId: ev.toolUseId, content: ev.content, isError: ev.isError };
        assistantEvents.push({ type: 'agent_result', ...d, sid: broker.publish(conv.id, 'agent_result', d), t1: new Date().toISOString() });
        void flushNow();
        // a workplace: the parent card shows this report now, not only when the whole run ends
        void import('../services/delegations').then((m) => m.reportInterim(conv.id, String(ev.content ?? ''), ev.isError === true)).catch(() => {});
        break;
      }
      case 'rate_limited':
        // "Fable 5.2 requires usage credits. Switch to another model to continue.": no time limit, so no reset time or auto-resume
        if (typeof ev.message === 'string' && /requires usage credits|switch to another model/i.test(ev.message)) {
          if (abort.signal.aborted) break;
          runFailed = true;
          errorMessage = CREDITS_NOTE;
          // the run lib locked the account for 30 min as if it were a time limit: lift that lock again
          void import('../services/claudeAccounts').then((m) => m.clearLimitsForUser(userId)).catch(() => undefined);
          for (let i = assistantEvents.length - 1; i >= 0; i--) {
            const t = typeof assistantEvents[i].text === 'string' ? assistantEvents[i].text as string : '';
            if (assistantEvents[i].type === 'text' && t.length < 300 && /requires usage credits/i.test(t)) { assistantEvents.splice(i, 1); assistantText = assistantText.replace(t, ''); }
          }
          broker.publish(conv.id, 'error', { message: CREDITS_NOTE });
          break;
        }
        limitHit = true;
        limitHitAt = Date.now();
        if (typeof ev.resetAt === 'string') limitResetAt = ev.resetAt;
        // not shown yet: the run may continue on another account (see the failover below)
        limitMessage = typeof ev.message === 'string' ? ev.message : '';
        break;
      case 'usage': {
        // live token meter: first call = size of the prompt incl. history, later calls = context growth, output = total written
        if (ev.agent) {
          const a = agentUse.get(String(ev.agent)) ?? { out: new Map<string, number>(), peak: 0 };
          const k = String(ev.msgId || `n${a.out.size}`);
          a.out.set(k, Math.max(a.out.get(k) ?? 0, Number(ev.output) || 0));
          a.peak = Math.max(a.peak, Number(ev.context) || 0);
          agentUse.set(String(ev.agent), a);
          const agents = [...agentUse].map(([name, v]) => ({ name, output: [...v.out.values()].reduce((x, y) => x + y, 0), context: v.peak, calls: v.out.size }));
          broker.publish(conv.id, 'usage', { agents });
          break;
        }
        const id = String(ev.msgId || `n${usageOut.size}`);
        if (!usageOut.has(id)) { usageCalls += 1; if (!usageFirst) usageFirst = Number(ev.context) || 0; }
        usageOut.set(id, Math.max(usageOut.get(id) ?? 0, Number(ev.output) || 0));
        let out = 0; for (const v of usageOut.values()) out += v;
        broker.publish(conv.id, 'usage', { context: Number(ev.context) || 0, first: usageFirst, output: out, calls: usageCalls });
        break;
      }
      case 'prompt_suggestion':
        if (typeof ev.suggestion === 'string') broker.publish(conv.id, 'prompt_suggestion', { suggestion: ev.suggestion });
        break;
      case 'done':
        // Bookkeeping only — final 'done' SSE event is published explicitly below.
        doneCostUsd = ev.costUsd as number | undefined;
        doneInputTokens = (ev.inputTokens as number) ?? 0;
        doneOutputTokens = (ev.outputTokens as number) ?? 0;
        doneCacheRead = (ev.cacheReadTokens as number) ?? 0;
        doneCacheCreation = (ev.cacheCreationTokens as number) ?? 0;
        break;
      case 'error':
        // In-band error from Claude (the CLI emitted an `error` event but
        // didn't throw). Mark the run as failed BEFORE publishing so the
        // post-loop bookkeeping (token counting, auto-title, usage_logs
        // INSERT) is skipped — otherwise we'd record cost for a failed run.
        // The outer try/catch will NOT see this; runFailed is the only
        // signal here.
        // Stop or "send now" aborted the run on purpose: not an error, keep what was written so far
        if (abort.signal.aborted) break;
        runFailed = true;
        errorMessage = (ev.message as string) ?? 'Onbekende fout';
        if (ev.code === 'auth_expired') authExpired = { slot: Number(ev.slot) || 0, email: (ev.email as string | null) ?? null };
        broker.publish(conv.id, 'error', { message: ev.message, ...(authExpired ? { code: 'auth_expired', ...authExpired } : {}) });
        break;
    }
  };

  let newSessionId = sessionId ?? '';
  let runFailed = false;
  let authExpired = null as { slot: number; email: string | null } | null;
  let errorMessage = '';

  // One Claude run. When the subscription runs out in the middle of an answer and another linked
  // subscription has room, the answer continues there once (same session, so nothing is lost).
  const CREDITS_NOTE = 'Fable vraagt usage credits; zet extra gebruik aan of kies een ander model.';
  const SWITCH_NOTE = 'Ik doe even een snelle wissel naar mijn andere account: de tokens voor deze sessie zijn bijna op. Ik ga gewoon verder.';
  const CONTINUE_PROMPT = 'Je werd net onderbroken door een gebruikslimiet. Ga verder met mijn vorige vraag, precies waar je gebleven was.';
  // admin chat and its workplaces get every connector of the admin (also ssh, ftp, smb, sudo, m365), same as a normal chat
  const ADMIN_RUN_TYPES: string[] = ['devices', 'github', 'lessons', 'focustrack', 'google-search-console', 'ninjaone', 'gripp', 'icloud', 'gmail', 'imap', 'outlook', 'agenthub', 'm365app', 'api', 'gdap', 'ssh', 'sftp', 'ftp', 'smb', 'git', 'm365', 'sudo', 'python', 'messenger'];
  if (isSystemConv) {
    const skipped = connectors.filter(c => !ADMIN_RUN_TYPES.includes(c.type));
    if (skipped.length) console.log(`[stream] admin-run ${conv.id}: niet meegegeven ${skipped.map(c => `${c.type}:${c.name}`).join(', ')}`);
  }
  const attempt = async (message: string, sid: string | null, first: boolean): Promise<string> => {
    const promptSuggestions = (await query<{ on: boolean | null }>("SELECT (preferences->>'prompt_suggestions')::boolean AS on FROM users WHERE id = $1", [userId])).rows[0]?.on === true;
    const onEv = (ev: unknown) => handleEvent(ev as { type: string; [key: string]: unknown });
    const result = isSystemConv
      ? await runTask(userId, message, sid, onEv, abort.signal, connectors.filter(c => ADMIN_RUN_TYPES.includes(c.type)), ensureAdminProjectWorkspace(userId, language ?? 'nl', !!(conv.metadata as { delegation_id?: string }).delegation_id),
          language, first ? attachmentInfos : [], effectiveModel, { privileged: true, appendSystemPrompt: args.appendSystemPrompt, conversationId: conv.id, werkplek: !!(conv.metadata as { delegation_id?: string }).delegation_id, promptSuggestions, pushOrder: args.pushOrder })
      : await runTask(userId, message, sid, onEv, abort.signal, connectors, undefined,
          language, first ? attachmentInfos : [], effectiveModel, { appendSystemPrompt: args.appendSystemPrompt, conversationId: conv.id, project: args.project, readOnly: !!(conv.metadata as { federation_consult?: string }).federation_consult, promptSuggestions });
    if (args.project?.shared) fixSharedProjectPerms(args.project.id, args.project.shared.gid);
    return result.sessionId;
  };
  /** Remove the limit notice of the interrupted attempt from the answer being built. */
  const dropLimitTraces = (): void => {
    for (let i = assistantEvents.length - 1; i >= 0; i--) {
      const e = assistantEvents[i];
      const t = typeof e.text === 'string' ? e.text : '';
      if (e.type === 'rate_limited' || (e.type === 'text' && t.length < 300 && isRateLimitText(t.toLowerCase()))) {
        assistantEvents.splice(i, 1);
        if (e.type === 'text') assistantText = assistantText.replace(t, '');
      }
    }
  };

  try {
    newSessionId = await attempt(args.promptPrefix ? `${args.promptPrefix}\n\n${userMessage}` : userMessage, sessionId, true);
    // switch on as long as another linked account has room (each full account is locked by markLimited),
    // so a third or later account is used too; at most once per account
    for (let tries = listAccounts(userId).length - 1; tries > 0 && limitHit && !abort.signal.aborted && await hasRoomElsewhere(userId); tries--) {
      limitHit = false;
      dropLimitTraces();
      // UI #26: a quiet line in the history ("Gewisseld om 14:05"); the live note comes from account_switch
      hasStructured = true;
      assistantEvents.push({ type: 'limit_note', kind: 'switched', at: new Date().toISOString() });
      broker.publish(conv.id, 'account_switch', { message: SWITCH_NOTE });
      accountEvents.emit('switch', conv.id, SWITCH_NOTE);
      newSessionId = await attempt(CONTINUE_PROMPT, newSessionId || sessionId, false) || newSessionId;
    }
  } catch (e) {
    runFailed = true;
    if (!authExpired) errorMessage = e instanceof Error ? e.message : 'Onbekende fout';
    if (!authExpired) broker.publish(conv.id, 'error', { message: errorMessage }); // auth_expired was published with its slot already
  }

  // Every subscription is full: resume by itself at the reset time (or earlier when an account
  // gets room again); the app shows the time with a cancel button. Works with the app closed too.
  if (limitHit && !abort.signal.aborted) {
    try {
      // continue as soon as the first of the linked accounts has room again, not only this one
      const first = await earliestRoom(userId).catch(() => null);
      const t = first ?? (limitResetAt ? Date.parse(limitResetAt) : NaN);
      const at = new Date(Number.isFinite(t) && t > Date.now() ? t + 60_000 : Date.now() + 30 * 60_000);
      // only now, with every account full, the notice appears (with the time it continues)
      hasStructured = true;
      // `at`: when the limit was hit, for the history line "Limiet bereikt om 14:02" (UI #26)
      assistantEvents.push({ type: 'rate_limited', resetAt: at.toISOString(), message: limitMessage, at: new Date(limitHitAt || Date.now()).toISOString() });
      broker.publish(conv.id, 'rate_limited', { resetAt: at.toISOString(), message: limitMessage });
      const { scheduleResume } = await import('../services/scheduler');
      await scheduleResume({ userId, conversationId: conv.id, message: CONTINUE_PROMPT, createdAt: Date.now() }, at);
      broker.publish(conv.id, 'resume_scheduled', { at: at.toISOString() });
    } catch (e) { console.error('[stream] auto-resume schedule failed:', e); }
  }

  // ── Final DB write for the assistant message ──
  // Order matters here:
  //   1. Set `finalized = true` FIRST. Any flushNow/scheduleFlush calls that
  //      land after this point (including a rescheduled flush queued by
  //      flushNow's finally{} during the wait below) will become no-ops.
  //      This prevents the race where a rescheduled flush fires after our
  //      final UPDATE and rewrites `streaming: true` (Fix 3).
  //   2. Clear any pending debounce timer.
  //   3. Await the in-flight flush (if any) with a 5s timeout — bounded so a
  //      stuck DB connection cannot wedge the conversation slot forever
  //      (Fix 2). On timeout we proceed; the final UPDATE below overwrites
  //      whatever the stuck flush would have written anyway.
  unregisterLive(); // a card update after this point waits for the final write (updateCard)
  finalized = true;
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  // Snapshot via `as` cast: TypeScript's control-flow analysis narrows
  // `currentFlushPromise` to `null` at this point (closure assignments in
  // `flushNow` aren't tracked for outer-scope narrowing), but at runtime it
  // may still hold a pending Promise that scheduleFlush kicked off.
  const inFlight = currentFlushPromise as Promise<void> | null;
  if (inFlight) {
    let timedOut = false;
    const timeoutSentinel = new Promise<void>(resolve =>
      setTimeout(() => { timedOut = true; resolve(); }, 5000)
    );
    await Promise.race([inFlight.catch(() => { /* logged inside flushNow */ }), timeoutSentinel]);
    if (timedOut) {
      console.warn('[stream] in-flight flush exceeded 5s timeout during finalize; proceeding (final UPDATE will overwrite)');
    }
  }

  const finalContent = computeContent();
  // own tools of the asker in a Teams chat: label under the answer (metadata.own_tools) and one audit line per tool that was used
  let ownToolsMeta: Record<string, unknown> = {};
  if (args.ownToolInfo && args.askedBy) {
    try {
      const info = args.ownToolInfo;
      const usedAgents = [...new Map(assistantEvents.filter((e) => e.type === 'agent_start' && info.agentIds.includes(String(e.agentId)))
        .map((e) => [String(e.agentId), String(e.agentName ?? '')] as const)).entries()];
      const inputs = assistantEvents.filter((e) => e.type === 'tool_use').map((e) => JSON.stringify(e.toolInput ?? '')).join('\n');
      const usedConns = info.connectors.filter((c) => c.alias.length > 2 && inputs.includes(c.alias));
      if (usedAgents.length || usedConns.length) {
        ownToolsMeta = { own_tools: { agents: usedAgents.map(([, n]) => n).filter(Boolean), connectors: usedConns.map((c) => ({ name: c.name.replace(/\s*\([^)]*\)\s*$/, ''), type: c.type })) } };
        const { auditLog } = await import('../middleware/auth');
        for (const [id, name] of usedAgents) void auditLog(userId, 'team.own_agent_use', 'agent', id, '', { agent: name, conversation_id: conv.id, project_id: args.project?.id ?? null }).catch(() => undefined);
        for (const c of usedConns) void auditLog(userId, 'team.own_connector_use', 'connector', null, '', { connector: c.name, type: c.type, conversation_id: conv.id, project_id: args.project?.id ?? null }).catch(() => undefined);
      }
    } catch (e) { console.error('[stream] own tools label failed:', (e as Error).message); }
  }
  if (runFailed) {
    // an expired Claude login is an expected state the user fixes (the message in the chat says how): not an app error
    if (!authExpired && errorMessage !== CREDITS_NOTE) void import('../services/appErrors').then((m) => m.reportError('agent', new Error(errorMessage || 'Run mislukt'),
      { where: 'agent-run', conversationId: conv.id, model: (conv as { model?: string }).model }, { userId })).catch(() => undefined);
    try {
      await query(
        `UPDATE messages SET content = $1, metadata = $2::jsonb || jsonb_build_object('completed_at', now()) WHERE id = $3`,
        [finalContent, JSON.stringify({ streaming: false, error: errorMessage, ...(authExpired ? { error_code: 'auth_expired', error_slot: authExpired.slot, error_email: authExpired.email } : {}), ...askedMeta, ...ownToolsMeta }), assistantMsgId],
      );
    } catch (e) { console.error('[stream] final (error) UPDATE failed:', e); }
  } else if (!finalContent && abort.signal.aborted) {
    // Stopped before anything was written: no empty bubble with only a time, also not after a reload
    try {
      await query(
        `DELETE FROM messages WHERE id = $1 AND COALESCE(content, '') = '' AND NOT (metadata ? 'tools')`,
        [assistantMsgId],
      );
    } catch (e) { console.error('[stream] remove empty stopped message failed:', e); }
  } else if (!finalContent) {
    // No content was produced — keep the row but clear the streaming flag so
    // DB state matches spec ("final UPDATE clears streaming flag"). The UI can
    // decide whether to render an empty assistant bubble.
    try {
      await query(
        "UPDATE messages SET content = '', metadata = metadata - 'streaming' WHERE id = $1",
        [assistantMsgId],
      );
    } catch (e) { console.error('[stream] final (empty) UPDATE failed:', e); }
  } else {
    try {
      await query(
        `UPDATE messages SET content = $1, metadata = (metadata - 'streaming') || $3::jsonb || jsonb_build_object('completed_at', now()) WHERE id = $2`,
        [finalContent, assistantMsgId, JSON.stringify({ ...(abort.signal.aborted && stoppedByUser.has(conv.id) ? { stopped: true } : {}), ...ownToolsMeta })],
      );
    } catch (e) { console.error('[stream] final UPDATE failed:', e); }
  }

  // ── Bookkeeping (only on success path) ──
  if (!runFailed) {
    if (newSessionId && newSessionId !== sessionId) {
      await query(
        args.project?.shared
          ? `UPDATE conversations SET metadata = jsonb_set(metadata, '{claude_sessions}', COALESCE(metadata->'claude_sessions', '{}'::jsonb) || jsonb_build_object($3::text, $1::text)) WHERE id = $2`
          : `UPDATE conversations SET metadata = metadata || jsonb_build_object('${args.adminSession ? 'claude_session_id_admin' : 'claude_session_id'}', $1::text) WHERE id = $2`,
        args.project?.shared ? [newSessionId, conv.id, userId] : [newSessionId, conv.id],
      ).catch((e) => console.error('[stream] Failed to update session_id:', e));
    }

    // Auto-title on first exchange (skip system conversations, workplaces and task conversations — they keep their fixed title)
    if (!isSystemConv && !(conv.metadata as { delegation_id?: string }).delegation_id && !(conv.metadata as { task_id?: string }).task_id) {
      try {
        const tm = (await query<{ title_locked: boolean | null; team: string | null; n: string; ex: string; checked: string | null }>(
          `SELECT (c.metadata->>'title_locked') = 'true' AS title_locked, c.team_project_id AS team, c.metadata->>'title_checked' AS checked,
                  (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS n,
                  (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user') AS ex
             FROM conversations c WHERE c.id = $1`, [conv.id])).rows[0];
        if (tm && !tm.title_locked) {
          if (parseInt(tm.n, 10) <= 2) {
            const shortReply = (assistantText ?? '').slice(0, 300);
            generateTitle(userId, userMessage, shortReply, conv.id).catch(() => {
              const fallback = userMessage.slice(0, 80) + (userMessage.length > 80 ? '…' : '');
              void setConvTitle(userId, conv.id, fallback);
            });
          } else if (!tm.team) {
            // growing title: re-check at fixed exchange counts (user messages), once per moment
            const ex = parseInt(tm.ex, 10);
            if (titleMomentDue(ex, tm.checked ? parseInt(tm.checked, 10) : undefined)) {
              await query(`UPDATE conversations SET metadata = metadata || jsonb_build_object('title_checked', $1::int) WHERE id = $2`, [ex, conv.id]);
              retitleConversation(userId, conv.id).catch((e) => console.error('[stream] retitle failed:', e));
            }
          }
        }
      } catch (e) { console.error('[stream] auto-title check failed:', e); }
    }

    await query('UPDATE conversations SET updated_at = NOW() WHERE id = $1', [conv.id]).catch(() => {});
    broadcastSse('conversation-update', { action: 'message', userId, conversationId: conv.id });
    if (args.project?.shared) void notifyMembers(args.project.id, { action: 'shared', conversationId: conv.id, userId });

    const totalTokens = doneInputTokens + doneOutputTokens;
    await query(
      `UPDATE conversations
       SET token_count = token_count + $1,
           cost_usd    = cost_usd + $2
       WHERE id = $3`,
      [totalTokens, doneCostUsd ?? 0, conv.id],
    ).catch(() => {});

    if (totalTokens > 0 || (doneCostUsd ?? 0) > 0) {
      await query(
        `INSERT INTO usage_logs (user_id, conversation_id, action, input_tokens, output_tokens, cost_usd, metadata)
         VALUES ($1, $2, 'chat', $3, $4, $5, $6::jsonb)`,
        [userId, conv.id, doneInputTokens, doneOutputTokens, doneCostUsd ?? 0,
          JSON.stringify({ message_id: assistantMsgId, model: effectiveModel, cache_read: doneCacheRead, cache_creation: doneCacheCreation,
            cost_recalc_usd: recomputeCost(effectiveModel, { input: doneInputTokens, output: doneOutputTokens, cacheRead: doneCacheRead, cacheCreation: doneCacheCreation }) ?? undefined,
            context_start: usageFirst || undefined,
            agents: [...new Set(assistantEvents.filter((e) => e.type === 'agent_start').map((e) => String(e.agentName)))],
            delegation: !!(conv.metadata as { delegation_id?: string }).delegation_id })],
      ).catch((e) => console.error('[stream] Failed to insert usage_log:', e));
    }
  }

  // Stopped, limit or failed run: the tokens were spent but no 'done' event came. Log an estimate (chars / 4).
  if ((runFailed || limitHit || abort.signal.aborted) && doneInputTokens + doneOutputTokens === 0) {
    const est = Math.ceil((assistantText ?? '').length / 4);
    const reason = runFailed ? 'error' : limitHit ? 'limit' : 'aborted';
    await query(
      `INSERT INTO usage_logs (user_id, conversation_id, action, input_tokens, output_tokens, cost_usd, metadata)
       VALUES ($1, $2, 'chat-partial', 0, $3, 0, $4::jsonb)`,
      [userId, conv.id, est, JSON.stringify({ estimated: true, reason })],
    ).catch((e) => console.error('[stream] Failed to insert partial usage_log:', e));
  }

  clearActivity(conv.id);
  // Always publish a final 'done' so subscribers know to stop spinning.
  broker.publish(conv.id, 'done', { costUsd: doneCostUsd, inputTokens: doneInputTokens, outputTokens: doneOutputTokens });

  // A scheduled task's run: summary, push and the "Uitvoeren" action (services/tasks.ts). Never throws.
  void import('../services/tasks').then((t) => t.onRunFinished({
    convId: conv.id, userId, assistantMsgId, userMessage, failed: runFailed, limitHit, aborted: abort.signal.aborted, error: runFailed ? errorMessage : '',
  })).catch((e) => console.error('[tasks] finish hook failed:', e));
  // An approved admin_run request: the privileged run is done, close the request. Never throws.
  void import('../services/adminRequests').then((m) => m.onRunFinished({
    convId: conv.id, assistantMsgId, failed: runFailed, limitHit, aborted: abort.signal.aborted, error: runFailed ? errorMessage : '',
  })).catch((e) => console.error('[adminRequests] finish hook failed:', e));
  // The fixed "Overleg" conversation of a linked installation: the answer goes back to the asker (services/federationChat.ts). Never throws.
  if ((conv.metadata as { federation_consult?: string }).federation_consult) {
    void import('../services/federationChat').then((m) => m.onConsultRunFinished({
      convId: conv.id, assistantMsgId, userMessage, failed: runFailed, limitHit, aborted: abort.signal.aborted, error: runFailed ? errorMessage : '',
    })).catch((e) => console.error('[federation-chat] finish hook failed:', e));
  }
  // Overname-modus (Teams > Bestanden): the takeover of this conversation ends with the run. Never throws.
  void import('../services/teamTakeover').then((m) => m.onRunFinished(conv.id, runFailed, errorMessage)).catch(() => undefined);
  // A run in a shared project may have edited geheugen.md: read it back into the project memory
  void query<{ project_id: string | null }>('SELECT project_id FROM conversations WHERE id = $1', [conv.id])
    .then((r) => r.rows[0]?.project_id ? import('../services/projectMemoryFile').then((m) => m.syncProjectMemory(r.rows[0].project_id!)) : undefined).catch(() => undefined);
  // The workplace of a delegation: status, summary, push and the card in the parent. Never throws.
  if ((conv.metadata as { delegation_id?: string }).delegation_id) {
    void import('../services/delegations').then((m) => m.onRunFinished({
      convId: conv.id, userId, assistantMsgId, failed: runFailed, limitHit, aborted: abort.signal.aborted, error: runFailed ? errorMessage : '',
    })).catch((e) => console.error('[delegations] finish hook failed:', e));
  }

  if (args.push && !abort.signal.aborted) {
    void notifyAnswerReady(userId, conv.id, isSystemConv, runFailed ? errorMessage : assistantText, runFailed, assistantMsgId);
  }

  // Release the active-task slot AFTER the final 'done' so it ends up in the
  // history buffer and lingers for late subscribers. endActiveTask both
  // deletes the activeTasks entry AND moves history into lingeringHistories
  // for HISTORY_TTL_MS — so it MUST run before cleanupTask (which would
  // otherwise delete the entry first and cause endActiveTask to early-exit,
  // breaking the 30s replay window for late subscribers).
  broker.endActiveTask(conv.id);
  if (cleanupTask) cleanupTask(); // idempotent no-op now; safety net only.

  // Next queued message. Not after Stop, a failure or a hit limit (it would fail the same way).
  const forced = drainAfterAbort.delete(conv.id);
  const stopped = stoppedByUser.delete(conv.id);
  if (forced || (!stopped && !runFailed && !limitHit)) void drainQueue(conv.id);
}

// ── Generate a short AI title for a conversation ────────────
// Title is set after the run is done; tell open clients so the list and header stop showing "Nieuw gesprek".
async function setConvTitle(userId: string, convId: string, title: string): Promise<void> {
  try {
    const r = await query(`UPDATE conversations SET title = $1 WHERE id = $2 AND COALESCE(metadata->>'title_locked','') <> 'true'`, [title, convId]);
    if (r.rowCount) broadcastSse('conversation-update', { action: 'title', userId, conversationId: convId });
  } catch (e) { console.error('[stream] set title failed:', e); }
}

async function retitleConversation(userId: string, convId: string): Promise<void> {
  const cur = (await query<{ title: string; metadata: unknown }>('SELECT title, metadata FROM conversations WHERE id = $1', [convId])).rows[0];
  if (!cur || isTitleLocked(cur.metadata)) return;
  const first = (await query<{ content: string }>(`SELECT content FROM messages WHERE conversation_id = $1 AND role = 'user' ORDER BY created_at ASC LIMIT 1`, [convId])).rows[0];
  const recent = (await query<{ role: string; content: string }>(
    `SELECT role, content FROM messages WHERE conversation_id = $1 AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 4`, [convId])).rows.reverse();
  if (!first) return;
  const token = await getValidAccessToken(getUserHomeDir(userId));
  if (!token) return;
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', 'Authorization': `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
    body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 40, messages: [{ role: 'user', content: buildRetitlePrompt(cur.title, first.content, recent) }] }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Retitle API: ${res.status}`);
  const body = await res.json() as { content?: Array<{ text?: string }> };
  const next = parseRetitleAnswer(body.content?.[0]?.text ?? '', cur.title);
  if (next) await setConvTitle(userId, convId, next);
}

async function generateTitle(userId: string, userMsg: string, assistantMsg: string, convId: string): Promise<void> {
  const homeDir = getUserHomeDir(userId);
  const token = await getValidAccessToken(homeDir);
  if (!token) {
    // No token — use fallback
    const fallback = userMsg.slice(0, 80) + (userMsg.length > 80 ? '…' : '');
    await setConvTitle(userId, convId, fallback);
    return;
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      'Authorization': `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 40,
      messages: [
        {
          role: 'user',
          content: `Genereer een korte titel (max 6 woorden, geen aanhalingstekens) voor dit gesprek:\n\nGebruiker: ${userMsg.slice(0, 200)}\nAssistent: ${assistantMsg.slice(0, 200)}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) throw new Error(`Title API: ${res.status}`);
  const body = await res.json() as { content?: Array<{ text?: string }> };
  const title = (body.content?.[0]?.text ?? '').trim().replace(/^["']|["']$/g, '').slice(0, 100);

  if (title) {
    await setConvTitle(userId, convId, title);
  } else {
    const fallback = userMsg.slice(0, 80) + (userMsg.length > 80 ? '…' : '');
    await setConvTitle(userId, convId, fallback);
  }
}
