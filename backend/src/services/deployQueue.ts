/**
 * Deploy queue: selfupdate builds but does not restart; the finished build is queued here and one admin
 * action (button in the admin chat or Settings > Beheer > Wijzigingen) restarts everything at once.
 * All-or-nothing: the list is an overview, not a selection.
 */
import { spawn } from 'child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { query } from '../db';
import { config } from '../config';
import { broadcastSse } from './sseEvents';
import { activeTaskList } from './streamBroker';
import { activeAgentCalls } from './claudeCode';
import { reportError } from './appErrors';

export const SERVICES = ['backend', 'frontend', 'nginx', 'files', 'watchdog'] as const;
const ORDER = ['backend', 'frontend', 'nginx', 'files', 'watchdog'];

export async function initDeployQueue(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS deploy_queue (
    id SERIAL PRIMARY KEY,
    services TEXT[] NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    files TEXT[] NOT NULL DEFAULT '{}',
    who TEXT NOT NULL DEFAULT '',
    conversation_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    applied_at TIMESTAMPTZ,
    run_id INTEGER
  )`);
  await query(`CREATE TABLE IF NOT EXISTS deploy_runs (
    id SERIAL PRIMARY KEY,
    services TEXT[] NOT NULL,
    mode TEXT NOT NULL DEFAULT 'now',
    item_count INTEGER NOT NULL DEFAULT 0,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    seconds INTEGER,
    ok BOOLEAN
  )`);
  await query(`CREATE TABLE IF NOT EXISTS deploy_state (key TEXT PRIMARY KEY, value JSONB NOT NULL)`);
}

function ping() { broadcastSse('deploy-queue', {}); }

// ── Which files changed (mtime since the previous queue item) ─────────────
const SKIP_DIR = new Set(['node_modules', '.next', '.git', 'dist', 'backups', 'import']);
function walk(dir: string, since: number, out: Array<{ p: string; t: number }>, depth = 0): void {
  if (depth > 8 || out.length > 400) return;
  let ents: import('fs').Dirent[];
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.includes('.bak')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) walk(p, since, out, depth + 1); continue; }
    if (!e.isFile()) continue;
    try { const t = statSync(p).mtimeMs; if (t > since) out.push({ p, t }); } catch { /* ignore */ }
  }
}
function changedFiles(since: number): string[] {
  const root = config.projectDir;
  const out: Array<{ p: string; t: number }> = [];
  for (const d of ['backend', 'frontend/src', 'frontend/public', 'frontend/messages', 'nginx', 'database', 'ops']) walk(join(root, d), since, out);
  for (const f of ['docker-compose.yml']) { try { const t = statSync(join(root, f)).mtimeMs; if (t > since) out.push({ p: join(root, f), t }); } catch { /* ignore */ } }
  return out.sort((a, b) => b.t - a.t).map((x) => x.p.slice(root.length + 1)).slice(0, 40);
}

// ── Queue ─────────────────────────────────────────────────────────────────
export interface QueueItem { id: number; services: string[]; title: string; files: string[]; who: string; createdAt: string }

async function whoIs(conversationId: string | null): Promise<string> {
  if (!conversationId) return '';
  try {
    // Zelfde conventie als de changelog: "Sam" of "Sam via Builder".
    const r = (await query<{ name: string | null; agent: string | null }>(
      `SELECT u.name, a.name AS agent FROM conversations c LEFT JOIN users u ON u.id = c.user_id LEFT JOIN agents a ON a.id::text = COALESCE(c.metadata->>'delegated_agent_id', c.metadata->>'agent_id') WHERE c.id = $1`, [conversationId])).rows[0];
    if (!r) return '';
    const person = (r.name || '').trim().split(/\s+/)[0] || '';
    if (r.agent) return person ? `${person} via ${r.agent}` : r.agent;
    return person || 'Assistent';
  } catch { return ''; }
}

export async function enqueue(input: { services: string[]; title?: string; conversationId?: string }): Promise<number> {
  const services = ORDER.filter((s) => input.services.includes(s));
  if (!services.length) throw new Error('geen geldige services');
  const prev = (await query<{ t: Date | null }>('SELECT max(created_at) AS t FROM deploy_queue')).rows[0]?.t;
  const since = prev ? prev.getTime() : Date.now() - 3600_000;
  const files = changedFiles(since);
  const conv = input.conversationId && /^[0-9a-f-]{36}$/.test(input.conversationId) ? input.conversationId : null;
  const who = await whoIs(conv);
  const title = (input.title ?? '').trim().slice(0, 200) || `Wijziging ${services.join(' + ')}`;
  const r = await query<{ id: number }>(
    'INSERT INTO deploy_queue (services, title, files, who, conversation_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [services, title, files, who, conv]);
  ping();
  return r.rows[0].id;
}

function changelogFile(): string | null {
  return [join(config.projectDir, 'CHANGELOG.md'), '/opt/claude-chat/CHANGELOG.md'].find((f) => existsSync(f)) ?? null;
}

/** The changelog line that belongs to a queue item: "live nee (wachtrij #N)". Title falls back to the selfupdate message. */
function changelogTitles(ids: number[]): Map<number, string> {
  const m = new Map<number, string>();
  const f = changelogFile();
  if (!f || !ids.length) return m;
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    const hit = /wachtrij #(\d+)/.exec(line);
    if (hit && line.startsWith('- ') && ids.includes(Number(hit[1]))) {
      m.set(Number(hit[1]), line.slice(2).replace(/^\[[^\]]*\]\s*/, '').replace(/\s*-?\s*live nee \(wachtrij #\d+\).*$/, '').trim());
    }
  }
  return m;
}

/** After applying: "live nee (wachtrij #N)" becomes "live ja". Written in place (keeps owner and mode). */
function markChangelogLive(ids: number[]): void {
  const f = changelogFile();
  if (!f || !ids.length) return;
  try {
    const text = readFileSync(f, 'utf8');
    const next = text.replace(/live nee \(wachtrij #(\d+)\)/g, (all, n) => (ids.includes(Number(n)) ? 'live ja' : all));
    if (next !== text) writeFileSync(f, next);
  } catch (e) { console.error('[deploy] changelog bijwerken mislukt:', (e as Error).message); }
}

export async function pending(): Promise<QueueItem[]> {
  const rows = (await query<{ id: number; services: string[]; title: string; files: string[]; who: string; created_at: Date }>(
    'SELECT id, services, title, files, who, created_at FROM deploy_queue WHERE applied_at IS NULL ORDER BY id')).rows;
  const titles = changelogTitles(rows.map((r) => r.id));
  return rows.map((r) => ({ id: r.id, services: r.services, title: titles.get(r.id) || r.title, files: r.files, who: r.who, createdAt: r.created_at.toISOString() }));
}

// ── Activity and estimate ─────────────────────────────────────────────────
export interface ActiveRun { id: string; kind: 'chat' | 'agent' | 'task'; name: string; seconds: number }

export async function activity(): Promise<ActiveRun[]> {
  const now = Date.now();
  const byConv = new Map<string, number>();
  for (const t of activeTaskList()) byConv.set(t.conversationId, t.startedAt);
  const dels = (await query<{ conversation_id: string; started_at: Date | null }>(
    "SELECT conversation_id, started_at FROM agent_delegations WHERE status = 'running' AND conversation_id IS NOT NULL").catch(() => ({ rows: [] as Array<{ conversation_id: string; started_at: Date | null }> }))).rows;
  for (const d of dels) if (!byConv.has(d.conversation_id)) byConv.set(d.conversation_id, d.started_at?.getTime() ?? now);
  const ids = [...byConv.keys()];
  const meta = ids.length
    ? (await query<{ id: string; title: string | null; metadata: Record<string, unknown> | null }>('SELECT id, title, metadata FROM conversations WHERE id = ANY($1::uuid[])', [ids])).rows
    : [];
  const out: ActiveRun[] = meta.map((c) => {
    const md = c.metadata ?? {};
    const kind: ActiveRun['kind'] = md.delegation_id || md.delegated_agent_id || md.agent_id ? 'agent' : md.task_id ? 'task' : 'chat';
    return { id: c.id, kind, name: (c.title || 'Gesprek').slice(0, 80), seconds: Math.max(0, Math.round((now - (byConv.get(c.id) ?? now)) / 1000)) };
  });
  // agent calls inside a run whose conversation is not listed above
  for (const [k, a] of activeAgentCalls) {
    if (a.conversationId && byConv.has(a.conversationId)) continue;
    out.push({ id: k, kind: 'agent', name: `${a.agentName}: ${a.task}`.slice(0, 80), seconds: Math.max(0, Math.round((now - a.since) / 1000)) });
  }
  return out.sort((a, b) => b.seconds - a.seconds);
}

/** Median of the last 5 successful rollouts of the same kind (with or without backend); default otherwise. */
export async function estimateSeconds(services: string[]): Promise<number> {
  const withBackend = services.includes('backend');
  const rows = (await query<{ seconds: number }>(
    `SELECT seconds FROM deploy_runs WHERE ok AND seconds IS NOT NULL AND (('backend' = ANY(services)) = $1) ORDER BY id DESC LIMIT 5`, [withBackend])).rows;
  if (!rows.length) return withBackend ? 45 : 25;
  const s = rows.map((r) => r.seconds).sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// ── Wait mode and status ──────────────────────────────────────────────────
interface WaitState { since: number; by: string }
async function getWait(): Promise<WaitState | null> {
  const r = (await query<{ value: WaitState }>("SELECT value FROM deploy_state WHERE key = 'wait'")).rows[0];
  return r?.value ?? null;
}
async function setWait(w: WaitState | null): Promise<void> {
  if (w) await query("INSERT INTO deploy_state (key, value) VALUES ('wait', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(w)]);
  else await query("DELETE FROM deploy_state WHERE key = 'wait'");
}
let applying = 0; // ms timestamp of the last apply: the button shows a spinner for a while

export async function status() {
  const items = await pending();
  const services = ORDER.filter((s) => items.some((i) => i.services.includes(s)));
  const [runs, eta, wait] = await Promise.all([activity(), estimateSeconds(services), getWait()]);
  return { items, count: items.length, services, runs, etaSeconds: eta, waiting: !!wait, applying: Date.now() - applying < 120_000 };
}

export class DeployError extends Error { constructor(public status: number, msg: string) { super(msg); } }

function runSelfupdate(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn('selfupdate', args, { env: { ...process.env, PROJECT_DIR: config.projectDir, CC_CONVERSATION_ID: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stdout.on('data', (d) => { err += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `selfupdate exit ${code}`))));
  });
}

/** Restart everything that is queued, now. The items are marked applied first; on a failed start they come back. */
export async function applyNow(by: string, mode: 'now' | 'wait-done' = 'now'): Promise<{ runId: number; count: number }> {
  const items = await pending();
  if (!items.length) throw new DeployError(409, 'Er staat niets in de wachtrij.');
  const services = ORDER.filter((s) => items.some((i) => i.services.includes(s)));
  const ids = items.map((i) => i.id);
  const run = (await query<{ id: number }>('INSERT INTO deploy_runs (services, mode, item_count) VALUES ($1, $2, $3) RETURNING id', [services, mode, ids.length])).rows[0];
  await query('UPDATE deploy_queue SET applied_at = now(), run_id = $2 WHERE id = ANY($1::int[])', [ids, run.id]);
  await setWait(null);
  try {
    await runSelfupdate(['--apply', '--run', String(run.id), ...services]);
  } catch (e) {
    // Verwacht: er loopt al een selfupdate (lock). Dat is een 409 voor de gebruiker, geen app-fout.
    if (!/Er loopt al een selfupdate/.test((e as Error).message)) void reportError('build', e, { where: 'deployQueue.applyNow', services: services.join(',') });
    await query('UPDATE deploy_queue SET applied_at = NULL, run_id = NULL WHERE id = ANY($1::int[])', [ids]);
    await query('DELETE FROM deploy_runs WHERE id = $1', [run.id]);
    throw new DeployError(409, (e as Error).message);
  }
  markChangelogLive(ids);
  applying = Date.now();
  console.log(`[deploy] uitrol gestart door ${by}: ${ids.length} wijzigingen, ${services.join('+')} (${mode})`);
  ping();
  return { runId: run.id, count: ids.length };
}

export async function requestWait(by: string): Promise<void> {
  if (!(await pending()).length) throw new DeployError(409, 'Er staat niets in de wachtrij.');
  await setWait({ since: Date.now(), by });
  ping();
}
export async function cancelWait(): Promise<void> { await setWait(null); ping(); }

/** Called by the selfupdate helper when the restart finished (healthy or not). */
export async function recordDone(runId: number, seconds: number, ok: boolean): Promise<void> {
  await query('UPDATE deploy_runs SET seconds = $2, ok = $3 WHERE id = $1', [runId, Math.max(0, Math.round(seconds)), ok]);
  applying = 0; // restart finished: the button stops spinning right away instead of after the 2-minute fallback
  ping();
}

/** Wait mode: roll out as soon as nothing runs any more. Checked every 15 s. */
export function startDeployWatcher(): void {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const w = await getWait();
      if (!w) return;
      if (!(await pending()).length) { await setWait(null); ping(); return; }
      if ((await activity()).length) return;
      await applyNow(w.by, 'wait-done');
    } catch (e) { console.error('[deploy] wachten:', (e as Error).message); }
    finally { busy = false; }
  }, 15_000).unref();
}
