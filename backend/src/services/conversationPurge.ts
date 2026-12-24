/**
 * Definitief wissen van verwijderde gesprekken.
 * Verwijderen zet een gesprek op status 'deleted' (prullenbak) met metadata.deletedAt.
 * Na PURGE_DAYS wist deze job het gesprek echt: de rij (berichten, bijlage-rijen, status e.d. via ON DELETE CASCADE;
 * usage_logs blijven met conversation_id NULL), de bijlagebestanden en de Claude-sessiebestanden (.jsonl).
 * Geheugen, lessen en skills staan los van het gesprek en blijven staan.
 */
import { existsSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';
import { query } from '../db';
import { config } from '../config';
import { activeTaskList } from './streamBroker';
import { removeAttachmentDir } from './largeFiles';

export const PURGE_DAYS = 30;
const INTERVAL_MS = 6 * 60 * 60 * 1000; // elke 6 uur
const BATCH = 50;

/** SQL-fragment: zet een gesprek in de prullenbak (status + tijdstip). */
export const SOFT_DELETE_SET = `status = 'deleted', metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('deletedAt', now())`;

function removeSessionFiles(sessionIds: Set<string>): number {
  if (!sessionIds.size) return 0;
  let n = 0;
  let homes: string[] = [];
  try { homes = readdirSync(config.claudeHomesRoot); } catch { return 0; }
  for (const h of homes) {
    const projects = join(config.claudeHomesRoot, h, '.claude', 'projects');
    let dirs: string[] = [];
    try { dirs = readdirSync(projects); } catch { continue; }
    for (const d of dirs) {
      for (const sid of sessionIds) {
        for (const p of [join(projects, d, `${sid}.jsonl`), join(projects, d, sid)]) {
          try { if (existsSync(p)) { rmSync(p, { recursive: true, force: true }); n++; } } catch { /* ignore */ }
        }
      }
    }
  }
  return n;
}

type ConvRow = { id: string; user_id: string; metadata: Record<string, unknown> | null };

/** Wist één gesprek definitief (rij + bijlagemappen + Claude-sessiebestanden). `cond` is een extra SQL-voorwaarde op c (alias conversations c). Null als de voorwaarde niet meer klopt. */
async function wipeConversation(c: ConvRow, cond: string): Promise<{ files: number } | null> {
  let files = 0;
  // bijlagen: map per uploader (workspace/<user>/attachments/<gesprek>)
  const owners = new Set<string>([c.user_id]);
  for (const a of (await query<{ user_id: string }>('SELECT DISTINCT user_id FROM conversation_attachments WHERE conversation_id = $1', [c.id])).rows) {
    if (a.user_id) owners.add(a.user_id);
  }
  // Claude-sessies van dit gesprek
  const sids = new Set<string>();
  const md = (c.metadata ?? {}) as { claude_session_id?: unknown; claude_sessions?: Record<string, unknown> };
  if (typeof md.claude_session_id === 'string') sids.add(md.claude_session_id);
  for (const v of Object.values(md.claude_sessions ?? {})) if (typeof v === 'string') sids.add(v);
  for (const s of [...sids]) if (!/^[A-Za-z0-9-]{8,80}$/.test(s)) sids.delete(s);

  const del = await query(`DELETE FROM conversations c WHERE c.id = $1 AND ${cond}`, [c.id]);
  if (!del.rowCount) return null;
  for (const u of owners) {
    const dir = join(config.workspaceRoot, u, 'attachments', c.id);
    try { if (await removeAttachmentDir(u, c.id)) files++; } catch (err) { console.error(`[purge] bijlagemap ${c.id.slice(0, 8)}:`, (err as Error).message); }
  }
  files += removeSessionFiles(sids);
  return { files };
}

/**
 * SQL-voorwaarde (alias c): een gesprek dat nooit is gebruikt. Geen berichten, bijlagen, delegaties, geplande taken of wachtrij;
 * geen systeem-, apparaat-, delegatie- of overleggesprek; geen teamproject; geen automatisch gesprek (taak, Telegram, WhatsApp).
 * Projectchats (project_id) tellen wel mee.
 */
export const EMPTY_CONV_SQL = `c.status IN ('active', 'archived')
  AND c.team_project_id IS NULL AND c.list_kind = 'chat'
  AND COALESCE((c.metadata->>'isSystem')::boolean, false) = false
  AND COALESCE((c.metadata->>'device_log')::boolean, false) = false
  AND c.metadata->>'deviceTerminal' IS NULL AND c.metadata->>'delegation_id' IS NULL AND c.metadata->>'federation_consult' IS NULL
  AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.conversation_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM conversation_attachments x WHERE x.conversation_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM agent_delegations x WHERE x.conversation_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM scheduled_tasks x WHERE x.conversation_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM message_queue x WHERE x.conversation_id = c.id)`;

/** Direct en definitief wissen van een leeg gesprek van deze gebruiker. 'notempty' = er is toch iets (409), 'notfound' = niet van hem of al weg. */
export async function discardEmptyConversation(userId: string, convId: string): Promise<'deleted' | 'notempty' | 'notfound'> {
  const c = (await query<ConvRow>('SELECT id, user_id, metadata FROM conversations WHERE id = $1 AND user_id = $2 AND status <> \'deleted\'', [convId, userId])).rows[0];
  if (!c) return 'notfound';
  const w = await wipeConversation(c, EMPTY_CONV_SQL);
  return w ? 'deleted' : 'notempty';
}

const EMPTY_MIN_AGE_MIN = 12 * 60; // 12 uur: een open, nog leeg gesprek mag niet onder de gebruiker weg
const EMPTY_INTERVAL_MS = 60 * 60 * 1000; // elk uur

/** Vangnet: lege gesprekken ouder dan 12 uur definitief wissen, per batch. */
export async function purgeEmptyConversations(): Promise<number> {
  const running = new Set(activeTaskList().map((t) => t.conversationId));
  let total = 0;
  for (let round = 0; round < 20; round++) {
    const rows = (await query<ConvRow>(
      `SELECT c.id, c.user_id, c.metadata FROM conversations c
        WHERE ${EMPTY_CONV_SQL} AND c.created_at < now() - make_interval(mins => $1)
        ORDER BY c.created_at LIMIT ${BATCH}`, [EMPTY_MIN_AGE_MIN])).rows.filter((r) => !running.has(r.id));
    if (!rows.length) break;
    let did = 0;
    for (const c of rows) {
      try { if (await wipeConversation(c, EMPTY_CONV_SQL)) did++; } catch (err) { console.error(`[purge-leeg] gesprek ${c.id.slice(0, 8)}:`, (err as Error).message); }
    }
    total += did;
    if (rows.length < BATCH || !did) break;
  }
  console.log(`[purge-leeg] ${total} lege gesprekken definitief gewist`);
  return total;
}

export async function purgeDeletedConversations(): Promise<{ conversations: number; files: number }> {
  let total = 0;
  let files = 0;
  for (let round = 0; round < 20; round++) {
    const rows = (await query<{ id: string; user_id: string; metadata: Record<string, unknown> | null }>(
      `SELECT id, user_id, metadata FROM conversations
        WHERE status = 'deleted'
          AND COALESCE((metadata->>'deletedAt')::timestamptz, updated_at) < now() - make_interval(days => $1)
        LIMIT ${BATCH}`, [PURGE_DAYS])).rows;
    if (!rows.length) break;
    for (const c of rows) {
      try {
        const w = await wipeConversation(c, `status = 'deleted'`);
        if (!w) continue;
        files += w.files;
        total++;
      } catch (err) {
        console.error(`[purge] gesprek ${c.id.slice(0, 8)}:`, (err as Error).message);
      }
    }
    if (rows.length < BATCH) break;
  }
  if (total) console.log(`[purge] ${total} verwijderde gesprekken definitief gewist (${files} mappen/bestanden)`);
  return { conversations: total, files };
}

export function startConversationPurge(): void {
  console.log(`✓ Conversation purge started (na ${PURGE_DAYS} dagen, elke 6 uur)`);
  setTimeout(() => { void purgeDeletedConversations().catch((e) => console.error('[purge]', e.message)); }, 5 * 60_000);
  setInterval(() => { void purgeDeletedConversations().catch((e) => console.error('[purge]', e.message)); }, INTERVAL_MS);
  // lege gesprekken: eerste run kort na start (eenmalige opruiming), daarna elk uur
  const sweep = () => { void purgeEmptyConversations().catch((e) => console.error('[purge-leeg]', e.message)); };
  setTimeout(sweep, 90_000).unref();
  setInterval(sweep, EMPTY_INTERVAL_MS).unref();
}
