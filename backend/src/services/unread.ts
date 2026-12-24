import { query } from '../db';
import { tpVisibleSql } from './sharedProjects';

/**
 * Unread conversations of a user (conversations, never messages). Read state = conversation_reads.last_read_at.
 * Unread: the last assistant message (agent and task answers are assistant messages too; time = completed_at when set, so a run that finishes after you left counts) or, in a shared project,
 * a message of another member is newer than last_read_at. Without a row: since the user joined the project, else always.
 * Same visibility as GET /conversations, so dots, folder counts and the total always add up.
 */
/**
 * "Action needed" (SQL condition, alias of conversations + user param): an automatic conversation whose last message is a finished assistant
 * message that is still unread and either holds an open choice/password/device-login block (```keuze, ```wachtwoord, ```devicelogin) or ended
 * with a run error (metadata.error). A user reply is a newer message and opening the conversation marks it read: both clear the flag at once.
 */
export function actionNeededSql(c: string, userParam: string): string {
  return `(${c}.list_kind = 'auto' AND EXISTS (
    SELECT 1 FROM (SELECT m.role, m.content, m.metadata, m.created_at FROM messages m
                   WHERE m.conversation_id = ${c}.id AND m.role IN ('user', 'assistant') ORDER BY m.created_at DESC LIMIT 1) l
    LEFT JOIN conversation_reads car ON car.conversation_id = ${c}.id AND car.user_id = ${userParam}
    WHERE l.role = 'assistant' AND COALESCE((l.metadata->>'streaming')::boolean, false) = false
      AND (l.content ~ '\`\`\`(keuze|wachtwoord|devicelogin)' OR l.metadata ? 'error')
      AND COALESCE((l.metadata->>'completed_at')::timestamptz, l.created_at) > COALESCE(car.last_read_at, 'epoch')))`;
}

export async function unreadConversations(userId: string): Promise<Array<{ id: string; project_id: string | null; messages: number; status: string; list_kind: string; action: boolean; shared: boolean; system: boolean }>> {
  const r = await query<{ id: string; project_id: string | null; n: number; status: string; list_kind: string; action: boolean; shared: boolean; system: boolean }>(
    `SELECT c.id, COALESCE((c.metadata->>'isSystem')::boolean, false) AS system, c.project_id, c.status, c.list_kind, ${actionNeededSql('c', '$1')} AS action,
       -- a Teams chat: the project is shared (has members); counted on the Teams icon, not on Chats
       (c.project_id IS NOT NULL AND EXISTS (SELECT 1 FROM project_members pms WHERE pms.project_id = c.project_id)) AS shared, (SELECT count(*)::int FROM messages m
        WHERE m.conversation_id = c.id AND (m.role = 'assistant' OR (m.role = 'user' AND m.user_id IS NOT NULL AND m.user_id <> $1))
          AND COALESCE((m.metadata->>'completed_at')::timestamptz, m.created_at) > COALESCE(cr.last_read_at, (SELECT min(created_at) FROM project_members WHERE project_id = c.project_id), 'epoch')
          AND COALESCE((m.metadata->>'streaming')::boolean, false) = false) AS n
     FROM conversations c
     LEFT JOIN projects pj ON pj.id = c.project_id
     LEFT JOIN conversation_reads cr ON cr.conversation_id = c.id AND cr.user_id = $1
     WHERE c.status != 'deleted'
       AND ((c.project_id IS NULL AND c.user_id = $1) OR pj.user_id = $1
            OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = c.project_id AND pm.user_id = $1))
       AND ${tpVisibleSql('c', '$1')}
       -- the admin chat (system conversation) counts like a chat, but only while its bell is on (metadata.push_on)
       AND (COALESCE((c.metadata->>'isSystem')::boolean, false) = false OR COALESCE((c.metadata->>'push_on')::boolean, false) = true)
       AND COALESCE((c.metadata->>'device_log')::boolean, false) = false
       AND c.metadata->>'deviceTerminal' IS NULL
       AND c.metadata->>'delegation_id' IS NULL`,
    [userId]);
  return r.rows.filter((x) => x.n > 0).map((x) => ({ id: x.id, project_id: x.project_id, messages: x.n, status: x.status, list_kind: x.list_kind, action: x.action, shared: x.shared, system: x.system }));
}

export async function unreadTotal(userId: string): Promise<number> {
  return (await unreadConversations(userId)).filter((u) => u.status === 'active').length;
}

/** Is this conversation a normal, visible chat of the user that is not (yet) in the unread count? (for the badge of a push) */
export async function countsAsExtraUnread(userId: string, conversationId: string): Promise<boolean> {
  const r = await query<{ ok: boolean }>(
    `SELECT (c.status = 'active' AND c.metadata->>'delegation_id' IS NULL AND c.metadata->>'deviceTerminal' IS NULL
             AND COALESCE((c.metadata->>'device_log')::boolean, false) = false
             AND (COALESCE((c.metadata->>'isSystem')::boolean, false) = false OR COALESCE((c.metadata->>'push_on')::boolean, false) = true)) AS ok
     FROM conversations c WHERE c.id = $1 AND c.user_id = $2`, [conversationId, userId]);
  return !!r.rows[0]?.ok;
}

export async function markRead(conversationId: string, userId: string): Promise<void> {
  await query(
    `INSERT INTO conversation_reads (conversation_id, user_id, last_read_at) VALUES ($1,$2,now())
     ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_read_at = now()`, [conversationId, userId]);
}

/** One-time seed (also database/migrations/021_unread_seed.sql): existing conversations start as read. */
export async function seedReads(): Promise<void> {
  const done = await query<{ t: string | null }>(`SELECT to_regclass('public.unread_seed') AS t`);
  if (done.rows[0]?.t) return;
  await query(`CREATE TABLE IF NOT EXISTS unread_seed (done_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await query(
    `INSERT INTO conversation_reads (conversation_id, user_id, last_read_at)
     SELECT c.id, u.uid, now() FROM conversations c
     CROSS JOIN LATERAL (
       SELECT c.user_id AS uid
       UNION SELECT p.user_id FROM projects p WHERE p.id = c.project_id
       UNION SELECT pm.user_id FROM project_members pm WHERE pm.project_id = c.project_id
     ) u
     WHERE u.uid IS NOT NULL
     ON CONFLICT DO NOTHING`);
  await query('INSERT INTO unread_seed DEFAULT VALUES');
}
