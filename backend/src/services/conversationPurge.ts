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

        const del = await query(`DELETE FROM conversations WHERE id = $1 AND status = 'deleted'`, [c.id]);
        if (!del.rowCount) continue;
        for (const u of owners) {
          const dir = join(config.workspaceRoot, u, 'attachments', c.id);
          try { if (existsSync(dir)) { rmSync(dir, { recursive: true, force: true }); files++; } } catch { /* ignore */ }
        }
        files += removeSessionFiles(sids);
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
}
