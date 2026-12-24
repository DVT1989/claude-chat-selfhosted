/**
 * Chat list: archive per user. Conversations without activity for N days (users.preferences.archive_after_days:
 * 7|14|30|60|90, 0 = never, default 30) get status 'archived'. Messages are never touched: the conversation stays
 * readable in the "Archief" tab. At archiving a short summary goes into the user's memory (topic gesprek-archief).
 * Skipped: running or scheduled conversations, unread ones, project/team chats, system/device/delegation chats.
 * A new message (DB trigger messages_unarchive) or a manual restore brings the conversation back; its summary stays
 * in the memory (it is updated at the next archiving).
 */
import { query } from '../db';
import { addMemory, updateMemory } from './memory';
import { runStructured } from './claudeCode';
import { hasRoomNow } from './claudeAccounts';
import { activeTaskList } from './streamBroker';
import { getScheduledResumeTime } from './scheduler';
import { unreadConversations } from './unread';
import { broadcastSseTo } from './sseEvents';

export const ARCHIVE_DAYS = [0, 7, 14, 30, 60, 90] as const;
export const DEFAULT_ARCHIVE_DAYS = 30;
const MAX_PER_RUN = 200;
const MEMORY_TOPIC = 'gesprek-archief';

export async function ensureArchiveSchema(): Promise<void> {
  await query('ALTER TABLE conversations ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ');
  await query(`ALTER TABLE conversations ADD COLUMN IF NOT EXISTS list_kind TEXT GENERATED ALWAYS AS (
    CASE WHEN metadata->>'task_id' IS NOT NULL OR metadata->>'telegram' = 'true'
           OR COALESCE(metadata->>'whatsapp', 'false') <> 'false' OR metadata->>'whatsapp_own' = 'true'
           OR metadata->>'telegram_agent_bot' IS NOT NULL THEN 'auto' ELSE 'chat' END) STORED`);
  await query('CREATE INDEX IF NOT EXISTS conversations_archive_idx ON conversations (user_id, status, list_kind)');
  await query(`CREATE OR REPLACE FUNCTION conversation_unarchive() RETURNS trigger AS $$
    BEGIN
      UPDATE conversations SET status = 'active', archived_at = NULL WHERE id = NEW.conversation_id AND status = 'archived';
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await query('DROP TRIGGER IF EXISTS messages_unarchive ON messages');
  await query('CREATE TRIGGER messages_unarchive AFTER INSERT ON messages FOR EACH ROW EXECUTE FUNCTION conversation_unarchive()');
}

/** Compact summary for the memory; falls back to the opening of the conversation when no model is available. */
async function summarize(userId: string, title: string, convId: string): Promise<string> {
  const msgs = (await query<{ role: string; content: string }>(
    `SELECT role, content FROM (
       SELECT role, left(content, 1200) AS content, created_at FROM messages
       WHERE conversation_id = $1 AND role IN ('user', 'assistant') AND content <> '' ORDER BY created_at DESC LIMIT 8) t
     ORDER BY created_at`, [convId])).rows;
  if (!msgs.length) return '';
  const text = msgs.map((m) => `${m.role === 'user' ? 'Gebruiker' : 'Claude'}: ${m.content}`).join('\n\n').slice(0, 7000);
  const fallback = () => (msgs.find((m) => m.role === 'user')?.content ?? msgs[0].content).replace(/\s+/g, ' ').slice(0, 280);
  try {
    if (!(await hasRoomNow(userId))) return fallback();
    const out = await runStructured<{ summary: string }>(userId, {
      system: 'Je vat een afgesloten chatgesprek samen voor het geheugen van de gebruiker. Schrijf in het Nederlands, maximaal 3 zinnen (onder 400 tekens): waar het over ging, wat het resultaat of besluit was en eventuele open punten. Geen opmaak.',
      prompt: `Titel: ${title}\n\nLaatste berichten:\n${text}`,
      model: 'haiku', timeoutMs: 60_000, action: 'archive-summary',
      schema: { type: 'object', additionalProperties: false, required: ['summary'], properties: { summary: { type: 'string' } } },
    });
    return (out.summary ?? '').trim().slice(0, 600) || fallback();
  } catch {
    return fallback();
  }
}

async function remember(userId: string, convId: string, title: string, lastActive: string): Promise<void> {
  const summary = await summarize(userId, title, convId);
  if (!summary) return;
  const day = new Date(lastActive).toISOString().slice(0, 10);
  const content = `Gesprek "${title}" (conversation_id: ${convId}, laatst actief ${day}): ${summary}`;
  const cur = (await query<{ mid: string | null }>('SELECT metadata->>\'archive_memory_id\' AS mid FROM conversations WHERE id = $1', [convId])).rows[0]?.mid;
  let id: string | null = null;
  if (cur && (await updateMemory(userId, cur, { content, topic: MEMORY_TOPIC }))) id = cur;
  else id = (await addMemory(userId, { topic: MEMORY_TOPIC, content, tags: 'archief gesprek' })).id;
  await query(`UPDATE conversations SET metadata = metadata || jsonb_build_object('archive_memory_id', $2::text) WHERE id = $1`, [convId, id]);
}

/** Archive one conversation (manual: owner only; no checks on age). Returns false when it does not exist or is not the user's. */
export async function archiveConversation(userId: string, convId: string): Promise<boolean> {
  const r = await query<{ title: string | null; last: string }>(
    `SELECT c.title, COALESCE((SELECT max(created_at) FROM messages WHERE conversation_id = c.id), c.updated_at) AS last
     FROM conversations c WHERE c.id = $1 AND c.user_id = $2 AND c.status = 'active'`, [convId, userId]);
  const c = r.rows[0];
  if (!c) return false;
  await query(`UPDATE conversations SET status = 'archived', archived_at = now() WHERE id = $1 AND status = 'active'`, [convId]);
  // memory afterwards: a failing summary must not block the archive
  await remember(userId, convId, c.title ?? 'Naamloos gesprek', c.last).catch((e) => console.error('[archive] memory:', e));
  broadcastSseTo([userId], 'conversation-update', { id: convId });
  return true;
}

/** Back to the list; the summary in the memory stays (updated at the next archiving). */
export async function restoreConversation(userId: string, convId: string): Promise<boolean> {
  const r = await query(
    `UPDATE conversations SET status = 'active', archived_at = NULL, updated_at = now() WHERE id = $1 AND user_id = $2 AND status = 'archived'`,
    [convId, userId]);
  if (!r.rowCount) return false;
  broadcastSseTo([userId], 'conversation-update', { id: convId });
  return true;
}

export async function archiveDaysOf(userId: string): Promise<number> {
  const v = (await query<{ d: string | null }>(`SELECT preferences->>'archive_after_days' AS d FROM users WHERE id = $1`, [userId])).rows[0]?.d;
  const n = v == null ? DEFAULT_ARCHIVE_DAYS : Number(v);
  return (ARCHIVE_DAYS as readonly number[]).includes(n) ? n : DEFAULT_ARCHIVE_DAYS;
}

/** One user: candidates older than `days` that are not running, scheduled or unread. */
export async function archiveCandidates(userId: string, days: number, limit = MAX_PER_RUN): Promise<Array<{ id: string; title: string | null; last: string }>> {
  if (days <= 0) return [];
  const rows = (await query<{ id: string; title: string | null; last: string }>(
    `SELECT c.id, c.title, x.last FROM conversations c
     CROSS JOIN LATERAL (SELECT COALESCE(max(m.created_at), c.updated_at) AS last FROM messages m WHERE m.conversation_id = c.id) x
     WHERE c.user_id = $1 AND c.status = 'active' AND c.project_id IS NULL AND c.team_project_id IS NULL
       AND COALESCE((c.metadata->>'isSystem')::boolean, false) = false
       AND COALESCE((c.metadata->>'device_log')::boolean, false) = false
       AND c.metadata->>'deviceTerminal' IS NULL AND c.metadata->>'delegation_id' IS NULL
       AND x.last < now() - ($2::int * interval '1 day')
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.created_at > now() - interval '2 hours'
                       AND COALESCE((m.metadata->>'streaming')::boolean, false) = true)
     ORDER BY x.last LIMIT $3`, [userId, days, limit])).rows;
  const running = new Set(activeTaskList().map((t) => t.conversationId));
  const unread = new Set((await unreadConversations(userId)).map((u) => u.id));
  const out: typeof rows = [];
  for (const c of rows) {
    if (running.has(c.id) || unread.has(c.id)) continue;
    if (await getScheduledResumeTime(c.id).catch(() => null)) continue;
    out.push(c);
  }
  return out;
}

let running = false;
export async function runArchiveJob(onlyUser?: string): Promise<number> {
  if (running) return 0;
  running = true;
  let n = 0;
  try {
    const users = onlyUser ? [onlyUser]
      : (await query<{ id: string }>('SELECT id FROM users WHERE is_active = true')).rows.map((u) => u.id);
    for (const uid of users) {
      const days = await archiveDaysOf(uid);
      for (const c of await archiveCandidates(uid, days)) {
        if (await archiveConversation(uid, c.id).catch((e) => { console.error('[archive]', c.id, e); return false; })) n++;
      }
    }
    if (n) console.log(`[archive] ${n} conversations archived`);
  } finally { running = false; }
  return n;
}

export function startArchiveJob(): void {
  const run = () => runArchiveJob().catch((e) => console.error('[archive] job failed:', e));
  setTimeout(run, 10 * 60_000).unref();
  setInterval(run, 24 * 3600_000).unref();
}
