/**
 * Session reset: drops the Claude session of a conversation (messages stay visible) so the context
 * stays short. A reset NEVER happens before Claude has saved everything worth keeping into the user's
 * memory: first a "flush" run in the conversation itself (with the old session), checked on a marker
 * line; only then the session id is removed. A failed or unconfirmed flush leaves the session alone.
 *
 * Per user (users.preferences.session_reset): chats, admin chat and automatic tasks each have their own
 * switch and time (Europe/Amsterdam). Manual "reset now" per category uses the same path.
 */
import { query } from '../db';
import { hasRoomNow } from './claudeAccounts';
import { getAuthStatus } from './claudeCode';
import { getActiveTask } from './streamBroker';
import { localParts } from './taskSchedule';
import { answerText } from './tasks';

export type ResetCategory = 'chats' | 'admin' | 'tasks';
export const CATEGORIES: ResetCategory[] = ['chats', 'admin', 'tasks'];
export interface CategoryCfg { enabled: boolean; time: string }
export type ResetConfig = Record<ResetCategory, CategoryCfg>;
export type ResetOutcome = 'reset' | 'nosession' | 'busy' | 'noroom' | 'failed';
export interface ResetSummary { at: string; total: number; reset: number; postponed: number; failed: number }

const TZ = 'Europe/Amsterdam';
const FLUSH_TIMEOUT_MS = 10 * 60_000;
const RETRY_WINDOW_H = 3;
const MAX_PER_RUN = 25;
const ACTIVE_DAYS = 14;
const MARKER = /Geheugen bijgewerkt:/i;

export const RESET_NOTE = 'Dit gesprek is gereset: je begint met een schone sessie om de context kort te houden. Wat je moest onthouden heeft de vorige sessie in het geheugen gezet: zoek daar eerst naar (kernwoorden) en gebruik anders de gespreksgeschiedenis (history-API) voordat je de gebruiker iets vraagt.';

const FLUSH_TEXT = [
  'De sessie van dit gesprek wordt zo gereset (schone context). Zet VOORDAT dat gebeurt alles wat je later nodig hebt in het geheugen (memory-API uit je instructies):',
  '- afspraken, besluiten, voorkeuren en feedback van de gebruiker uit dit gesprek;',
  '- lopende taken, open punten en de stand van zaken (paden, ids, commit-ids, wat er nog moet);',
  '- bij een automatische taak: wanneer hij voor het laatst draaide, wat de uitkomst was en wat de volgende run moet weten (bijv. wachttijden).',
  'Zoek eerst of een feit er al staat en werk dat bij in plaats van een tweede toe te voegen. Geen wachtwoorden of geheimen. Controleer na het opslaan dat het er staat.',
  'Doe verder niets anders en start geen agents. Eindig met precies één regel: "Geheugen bijgewerkt: <aantal> items opgeslagen of bijgewerkt." (0 mag als alles er al stond).',
].join('\n');

export const defaultConfig = (): ResetConfig => ({
  chats: { enabled: false, time: '04:30' },
  admin: { enabled: false, time: '04:40' },
  tasks: { enabled: false, time: '04:20' },
});

export async function getConfig(userId: string): Promise<{ config: ResetConfig; last: Record<string, string>; results: Record<string, ResetSummary> }> {
  const r = await query<{ preferences: Record<string, unknown> | null }>('SELECT preferences FROM users WHERE id = $1', [userId]);
  const p = (r.rows[0]?.preferences ?? {}) as { session_reset?: Partial<ResetConfig>; session_reset_last?: Record<string, string>; session_reset_results?: Record<string, ResetSummary> };
  const d = defaultConfig();
  for (const c of CATEGORIES) d[c] = { ...d[c], ...(p.session_reset?.[c] ?? {}) };
  return { config: d, last: p.session_reset_last ?? {}, results: p.session_reset_results ?? {} };
}

export async function saveConfig(userId: string, config: ResetConfig): Promise<void> {
  await query(`UPDATE users SET preferences = COALESCE(preferences, '{}'::jsonb) || jsonb_build_object('session_reset', $2::jsonb) WHERE id = $1`, [userId, JSON.stringify(config)]);
}

async function savePrefKey(userId: string, key: string, patch: Record<string, unknown>): Promise<void> {
  await query(`UPDATE users SET preferences = jsonb_set(COALESCE(preferences, '{}'::jsonb), ARRAY[$2]::text[], COALESCE(preferences->$2, '{}'::jsonb) || $3::jsonb) WHERE id = $1`,
    [userId, key, JSON.stringify(patch)]);
}

interface Conv { id: string; model: string; metadata: Record<string, unknown> }

function sessionOf(meta: Record<string, unknown>, userId: string): string | null {
  const shared = meta.claude_sessions as Record<string, string> | undefined;
  return shared?.[userId] ?? (meta.claude_session_id as string | undefined) ?? null;
}

/** Conversations of a category that have a live Claude session (and were active lately). */
export async function candidates(userId: string, cat: ResetCategory): Promise<Conv[]> {
  const filter = cat === 'admin' ? "(metadata->>'isSystem')::boolean IS TRUE"
    : cat === 'tasks' ? "metadata ? 'task_id'"
      : "COALESCE((metadata->>'isSystem')::boolean, false) = false AND NOT (metadata ? 'task_id') AND NOT (metadata ? 'delegation_id')";
  const r = await query<Conv>(
    `SELECT id, model, metadata FROM conversations
     WHERE user_id = $1 AND status != 'deleted' AND ${filter}
       AND (metadata ? 'claude_session_id' OR metadata ? 'claude_sessions')
       AND updated_at > now() - interval '${ACTIVE_DAYS} days'
     ORDER BY updated_at DESC LIMIT 200`, [userId]);
  return r.rows.filter((c) => !!sessionOf(c.metadata, userId));
}

const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Save to memory first, then drop the session. Never throws. */
export async function resetConversation(userId: string, convId: string): Promise<ResetOutcome> {
  try {
    const row = (await query<Conv & { role: string; language: string | null }>(
      `SELECT c.id, c.model, c.metadata, u.role, u.language FROM conversations c JOIN users u ON u.id = c.user_id
       WHERE c.id = $1 AND c.user_id = $2 AND c.status != 'deleted' AND u.is_active = true`, [convId, userId])).rows[0];
    if (!row) return 'failed';
    if (!sessionOf(row.metadata, userId)) return 'nosession';
    if (getActiveTask(convId)) return 'busy';
    if (!(await hasRoomNow(userId))) return 'noroom';
    if (await getAuthStatus(userId) !== 'authenticated') return 'failed';

    const { startConversationRun } = await import('../routes/stream');
    const started = await startConversationRun({
      userId, role: row.role, language: row.language ?? 'nl', conv: { id: row.id, model: row.model, metadata: row.metadata },
      attachmentIds: [], push: false, userMessage: FLUSH_TEXT, auto: 'resume',
    });
    if (started.busy) return 'busy';
    const t0 = Date.now();
    while (getActiveTask(convId) && Date.now() - t0 < FLUSH_TIMEOUT_MS) await waitMs(3000);
    if (getActiveTask(convId)) return 'failed';

    const msg = (await query<{ content: string }>('SELECT content FROM messages WHERE id = $1', [started.assistantMsgId])).rows[0];
    if (!MARKER.test(answerText(msg?.content ?? ''))) return 'failed'; // not confirmed: keep the session
    // something started in between (queue, user): leave this one for the next round
    if (getActiveTask(convId)) return 'busy';

    await query(
      `UPDATE conversations SET metadata = ((metadata - 'claude_session_id') #- ARRAY['claude_sessions', $2]::text[])
         || jsonb_build_object('session_reset_at', now()::text, 'fresh_after_reset', true)
       WHERE id = $1`, [convId, userId]);
    // a lone legacy key must not come back as "the" session of a shared chat
    await query(`UPDATE conversations SET metadata = metadata - 'claude_sessions' WHERE id = $1 AND metadata->'claude_sessions' = '{}'::jsonb`, [convId]);
    await query(
      `INSERT INTO messages (conversation_id, role, content, metadata) VALUES ($1, 'assistant', $2, $3::jsonb)`,
      [convId, 'Sessie gereset: het geheugen is eerst bijgewerkt. Het volgende bericht begint met een schone context.', JSON.stringify({ auto: 'session_reset' })],
    ).catch(() => {});
    return 'reset';
  } catch (e) {
    console.error('[sessionReset] failed:', (e as Error).message);
    return 'failed';
  }
}

const running = new Set<string>();
export const isRunning = (userId: string, cat: ResetCategory) => running.has(`${userId}:${cat}`);

/** Reset a whole category, one conversation at a time. Returns true when nothing is left to retry. */
export async function runCategory(userId: string, cat: ResetCategory): Promise<{ summary: ResetSummary; done: boolean }> {
  const key = `${userId}:${cat}`;
  const empty = { at: new Date().toISOString(), total: 0, reset: 0, postponed: 0, failed: 0 };
  if (running.has(key)) return { summary: empty, done: false };
  running.add(key);
  try {
    const list = (await candidates(userId, cat)).slice(0, MAX_PER_RUN);
    const s: ResetSummary = { ...empty, total: list.length };
    for (const c of list) {
      const o = await resetConversation(userId, c.id);
      if (o === 'reset') s.reset++;
      else if (o === 'busy' || o === 'noroom') s.postponed++;
      else if (o === 'failed') s.failed++;
    }
    await savePrefKey(userId, 'session_reset_results', { [cat]: s }).catch(() => {});
    return { summary: s, done: s.postponed === 0 };
  } finally {
    running.delete(key);
  }
}

// ── Planner ──────────────────────────────────────────────────
let ticking = false;
async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const users = (await query<{ id: string; role: string }>(
      `SELECT id, role FROM users WHERE is_active = true AND preferences ? 'session_reset'`)).rows;
    const now = new Date();
    const lp = localParts(now, TZ);
    const today = `${lp.year}-${String(lp.month).padStart(2, '0')}-${String(lp.day).padStart(2, '0')}`;
    const nowMin = lp.hour * 60 + lp.minute;
    for (const u of users) {
      const { config, last } = await getConfig(u.id);
      for (const cat of CATEGORIES) {
        const c = config[cat];
        if (!c.enabled || (cat === 'admin' && u.role !== 'admin') || last[cat] === today) continue;
        const m = /^(\d{2}):(\d{2})$/.exec(c.time);
        if (!m) continue;
        const target = +m[1] * 60 + +m[2];
        if (nowMin < target) continue;
        if (nowMin >= target + RETRY_WINDOW_H * 60) { await savePrefKey(u.id, 'session_reset_last', { [cat]: today }); continue; }
        if (isRunning(u.id, cat)) continue;
        // in the background: a flush takes minutes
        void runCategory(u.id, cat).then(async (r) => {
          if (r.done) await savePrefKey(u.id, 'session_reset_last', { [cat]: today });
        }).catch((e) => console.error('[sessionReset] category failed:', (e as Error).message));
      }
    }
  } catch (e) {
    console.error('[sessionReset] tick failed:', (e as Error).message);
  } finally {
    ticking = false;
  }
}

export function startSessionResetScheduler(): void {
  console.log('✓ Session reset planner started (60s interval)');
  setInterval(() => { void tick(); }, 60_000);
}
