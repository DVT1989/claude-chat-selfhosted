/**
 * Audit instrumentation (stateful part): run registry for laag 1 (stream hook in claudeCode.ts), the single proxy
 * middleware for laag 2 (all local agent routes), user actions (route hook) and the secrets provider.
 * Everything here is fire-and-forget and wrapped in try/catch: the audit never blocks, slows down or fails an action.
 */
import { randomBytes, createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { AsyncLocalStorage } from 'async_hooks';
import { join } from 'path';
import { redis } from '../redis';
import type { Request, Response, NextFunction } from 'express';
import { query } from '../db';
import { decrypt } from './crypto';
import { record, setSecretsProvider, type AuditEvent } from './agentAudit';
import { RunTracker, type RunIdentity, type SubAgent } from './agentAuditRun';
import { classifyProxy, classifyUserRoute, isAgentRoute, statusOfHttp } from './agentAuditClassify';

const disabledTypes = (): Set<string> => new Set((process.env.AUDIT_DISABLED_TYPES ?? '').split(',').map((s) => s.trim()).filter(Boolean));
const emit = (e: AuditEvent): void => { try { if (!disabledTypes().has(String(e.systemType))) record(e); } catch { /* ignore */ } };

// ── secrets provider: all string values of the connector credentials of a user (cached, refreshed in the background) ──
const secretCache = new Map<string, { at: number; values: string[]; loading: boolean }>();
const SECRET_TTL = 5 * 60_000;
function leafStrings(v: unknown, out: string[], depth = 0): void {
  if (depth > 4) return;
  if (typeof v === 'string') { if (v.length >= 4 && v.length <= 4096) out.push(v); }
  else if (Array.isArray(v)) for (const x of v.slice(0, 50)) leafStrings(x, out, depth + 1);
  else if (v && typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>).slice(0, 50)) leafStrings(x, out, depth + 1);
}
/** Warm the cache (async); the provider itself is synchronous and returns what is known. */
export function warmSecrets(userId: string | null): void {
  if (!userId) return;
  const c = secretCache.get(userId);
  if (c && (c.loading || Date.now() - c.at < SECRET_TTL)) return;
  const entry = c ?? { at: 0, values: [], loading: false };
  entry.loading = true; secretCache.set(userId, entry);
  void query('SELECT credentials_enc FROM connectors WHERE user_id = $1 AND credentials_enc IS NOT NULL', [userId]).then((r) => {
    const vals: string[] = [];
    for (const row of r.rows as Array<{ credentials_enc: string }>) { try { leafStrings(JSON.parse(decrypt(row.credentials_enc)), vals); } catch { /* skip */ } }
    entry.values = [...new Set(vals)]; entry.at = Date.now(); entry.loading = false;
    if (secretCache.size > 500) secretCache.delete(secretCache.keys().next().value as string);
  }).catch(() => { entry.loading = false; entry.at = Date.now() - SECRET_TTL + 15_000; });
}
export function initAuditHooks(): void { setSecretsProvider((userId) => { if (userId) warmSecrets(userId); return userId ? secretCache.get(userId)?.values ?? [] : []; }); }

// ── request context: the device job a proxy request starts can find its original request again ──
const reqCtx = new AsyncLocalStorage<{ id: string; req: Request }>();

// ── run registry ──
interface RunCtx { token: string | null; userId: string; conversationId: string | null; runId: string; identity: RunIdentity; startedAt: number }
const liveRuns = new Set<RunCtx>();
const byToken = new Map<string, RunCtx>();
/** sha256(proxy token) -> run. The token files of a run (workspace and, in slim mode, home) are read at run start; kept 2 h after the run ends. */
const byTokenHash = new Map<string, { ctx: RunCtx; until: number; shared: boolean }>();
const TOKEN_FILE = /^\.(gripp|agenthub|m365app|ninjaone|api|gdap|outlook|icloud|teamfiles|devices|messenger|memory|lessons|mail|m365session)[a-z0-9_.-]*\.token$/i;
const sha = (t: string): string => createHash('sha256').update(t).digest('hex');
function registerTokenFiles(ctx: RunCtx, dirs: string[]): void {
  for (const [di, d] of dirs.entries()) { // dirs[0] = own workspace (certain), later ones = home (shared between runs of one user in slim mode)
    try {
      for (const f of readdirSync(d)) {
        if (!TOKEN_FILE.test(f)) continue;
        try { const t = readFileSync(join(d, f), 'utf8').trim(); if (t.length >= 16 && t.length <= 200) { const k = sha(t), old = byTokenHash.get(k); byTokenHash.set(k, { ctx, until: Number.MAX_SAFE_INTEGER, shared: di > 0 && !(old && !old.shared && old.ctx === ctx) }); } } catch { /* unreadable */ }
      }
    } catch { /* no directory */ }
  }
  if (byTokenHash.size > 5000) { const now = Date.now(); for (const [k, v] of byTokenHash) if (v.until < now) byTokenHash.delete(k); }
}
function releaseTokens(ctx: RunCtx): void { const until = Date.now() + 2 * 3600_000; for (const v of byTokenHash.values()) if (v.ctx === ctx) v.until = until; }

async function loadIdentity(userId: string, conversationId: string | null, base: RunIdentity): Promise<void> {
  if (!conversationId) return;
  const r = await query('SELECT metadata FROM conversations WHERE id = $1', [conversationId]);
  const m = (r.rows[0]?.metadata ?? {}) as Record<string, unknown>;
  const s = (k: string): string | null => (typeof m[k] === 'string' && m[k] ? (m[k] as string) : null);
  base.delegationId = s('delegation_id');
  if (s('task_id')) { base.trigger = 'taak'; base.actorType = 'task'; }
  else if (m.telegram === true || s('telegram_bot_name')) { base.trigger = s('telegram_chatter') === 'whatsapp' ? 'whatsapp' : 'telegram'; base.actorType = 'bot'; }
  else if (base.delegationId || s('parent_conversation_id')) { base.trigger = 'delegatie'; base.actorType = 'agent'; }
  const agentId = s('delegated_agent_id') ?? s('agent_id') ?? s('telegram_agent_bot');
  if (agentId && /^[0-9a-f-]{36}$/i.test(agentId)) {
    base.agentId = agentId;
    const a = await query('SELECT name FROM agents WHERE id = $1', [agentId]);
    base.agentName = (a.rows[0]?.name as string | undefined) ?? null;
  }
}

export interface RunAudit { onRaw(raw: unknown, resolveAgent?: (parentToolUseId: string) => SubAgent | null): void; finish(): void; runId: string }

/** Called once per run in claudeCode.ts. Never throws; returns null when anything fails. */
export function startRunAudit(o: { userId: string; conversationId?: string | null; runToken?: string | null; workspace: string; cwd?: string; home?: string }): RunAudit | null {
  try {
    const identity: RunIdentity = { userId: o.userId, conversationId: o.conversationId ?? null, runId: `r-${randomBytes(6).toString('hex')}`, trigger: 'chat', agentId: null, agentName: null, delegationId: null, actorType: 'agent' };
    const ctx: RunCtx = { token: o.runToken ?? null, userId: o.userId, conversationId: identity.conversationId, runId: identity.runId, identity, startedAt: Date.now() };
    liveRuns.add(ctx); if (ctx.token) byToken.set(ctx.token, ctx);
    registerTokenFiles(ctx, [o.workspace, ...(o.home ? [o.home] : [])]);
    warmSecrets(o.userId);
    let started = false;
    const sinkWrap = (e: AuditEvent) => emit({ attribution: 'zeker', ...e });
    const tracker = new RunTracker(() => identity, { workspace: o.workspace, cwd: o.cwd }, (e) => { if (!started) startRow(); sinkWrap(e); });
    // identity (trigger, agent) is loaded asynchronously; events that come in before it is known keep the defaults.
    void loadIdentity(o.userId, identity.conversationId, identity).then(() => {
      if (identity.trigger !== 'chat' && !started) startRow();
    }).catch(() => { /* defaults stay */ });
    function startRow(): void {
      if (started) return; started = true;
      if (identity.trigger === 'chat') return;
      emit({ actorType: identity.actorType, userId: o.userId, agentId: identity.agentId, agentName: identity.agentName, conversationId: identity.conversationId, delegationId: identity.delegationId, runId: identity.runId, trigger: identity.trigger, source: 'route', systemType: 'overig', action: 'run.start', target: identity.agentName, input: { trigger: identity.trigger }, status: 'ok' });
    }
    return {
      runId: identity.runId,
      onRaw: (raw, resolve) => tracker.onRaw(raw, resolve),
      finish: () => { try { tracker.finish(); } finally { liveRuns.delete(ctx); if (ctx.token) byToken.delete(ctx.token); releaseTokens(ctx); } },
    };
  } catch { return null; }
}

/** The run behind a proxy call plus how sure that is: zeker = own run token, or a workspace token file of that run (or the
 *  home file while the user has only one run); geschat = home token file shared by concurrent runs, or the only live run of the user. */
export function attribFor(token: string | null, userId: string | null, headers?: Request['headers']): { run: RunCtx | null; attribution: 'zeker' | 'geschat' | 'geen' } {
  if (token && byToken.has(token)) return { run: byToken.get(token)!, attribution: 'zeker' };
  if (headers) for (const h of TOKEN_HEADERS) {
    const v = headers[h];
    if (typeof v === 'string' && v) {
      const e = byTokenHash.get(sha(v));
      if (e) { const many = e.shared && [...liveRuns].filter((r) => r.userId === e.ctx.userId).length > 1; return { run: e.ctx, attribution: many ? 'geschat' : 'zeker' }; }
    }
  }
  if (!userId) return { run: null, attribution: 'geen' };
  const mine = [...liveRuns].filter((r) => r.userId === userId);
  return mine.length === 1 ? { run: mine[0], attribution: 'geschat' } : { run: null, attribution: 'geen' }; // several runs at the same time: never guess
}

// ── connector names (for system_name) ──
const connCache = new Map<string, { at: number; name: string | null; type: string | null }>();
async function connectorInfo(id: string): Promise<{ name: string | null; type: string | null }> {
  const c = connCache.get(id);
  if (c && Date.now() - c.at < 60_000) return c;
  const r = await query('SELECT name, type FROM connectors WHERE id = $1', [id]);
  const v = { at: Date.now(), name: (r.rows[0]?.name as string) ?? null, type: (r.rows[0]?.type as string) ?? null };
  connCache.set(id, v); if (connCache.size > 300) connCache.delete(connCache.keys().next().value as string);
  return v;
}

const TOKEN_HEADERS = ['x-run-token', 'x-gripp-token', 'x-api-token', 'x-ninjaone-token', 'x-agenthub-token', 'x-m365app-token', 'x-gdap-token', 'x-icloud-token', 'x-mail-token', 'x-outlook-token', 'x-m365session-token', 'x-teamfiles-token', 'x-memory-token', 'x-lessons-token', 'x-messenger-token', 'x-device-token'];

async function identityFromRequest(req: Request): Promise<{ userId: string | null; connectorId: string | null; runToken: string | null }> {
  let userId: string | null = null; let connectorId: string | null = null;
  for (const v of Object.values(req as unknown as Record<string, unknown>)) {
    if (v && typeof v === 'object' && typeof (v as { userId?: unknown }).userId === 'string' && (v as { userId: string }).userId.length === 36) {
      userId = (v as { userId: string }).userId;
      const cid = (v as { connectorId?: unknown }).connectorId; if (typeof cid === 'string') connectorId = cid;
      break;
    }
  }
  const rt = typeof req.headers['x-run-token'] === 'string' ? (req.headers['x-run-token'] as string) : null;
  if (!userId) {
    try {
      if (rt) { const { runTokenInfo } = await import('./delegations'); userId = (await runTokenInfo(rt))?.userId ?? null; }
      const h = (n: string) => (typeof req.headers[n] === 'string' ? (req.headers[n] as string) : '');
      if (!userId && h('x-memory-token')) userId = await (await import('./memory')).userForMemoryToken(h('x-memory-token'));
      if (!userId && h('x-lessons-token')) userId = await (await import('./lessons')).userForLessonToken(h('x-lessons-token'));
      if (!userId && h('x-messenger-token')) userId = await (await import('./messenger')).userForToken(h('x-messenger-token'));
      if (!userId && h('x-device-token')) userId = (await (await import('./devices')).userForClaudeToken(h('x-device-token')))?.userId ?? null;
    } catch { /* unknown user */ }
  }
  return { userId, connectorId, runToken: rt };
}

const MAX_CAPTURE = 16 * 1024;

/** One middleware for every local agent route: copies the first part of the answer, logs at 'finish'. Never changes the response. */
export function auditProxyMiddleware(req: Request, res: Response, next: NextFunction): void {
  let path = '';
  try { path = (req.originalUrl || req.url || '').split('?')[0]; } catch { /* ignore */ }
  if (!path || !isAgentRoute(path)) { next(); return; }
  const rid = `q-${randomBytes(5).toString('hex')}`;
  try {
    const t0 = Date.now();
    const chunks: Buffer[] = []; let got = 0;
    const cap = (c: unknown): void => { try { if (got >= MAX_CAPTURE || c == null || typeof c === 'function') return; const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c)); chunks.push(b.subarray(0, MAX_CAPTURE - got)); got += Math.min(b.length, MAX_CAPTURE - got); } catch { /* ignore */ } };
    const ow = res.write.bind(res) as (...a: unknown[]) => boolean; const oe = res.end.bind(res) as (...a: unknown[]) => Response;
    (res as unknown as { write: unknown }).write = (...a: unknown[]) => { cap(a[0]); return ow(...a); };
    (res as unknown as { end: unknown }).end = (...a: unknown[]) => { cap(a[0]); return oe(...a); };
    const method = req.method;
    const ctype = String(res.getHeader?.('content-type') ?? '');
    res.once('finish', () => {
      const code = res.statusCode; const ct = String(res.getHeader('content-type') ?? ctype);
      void (async () => {
        try {
          const rb = req.body as unknown;
          const body = Buffer.isBuffer(rb) ? { bytes: rb.length } : rb;
          const cls = classifyProxy(method, path, body);
          if (!cls) return;
          const who = await identityFromRequest(req);
          const { run, attribution } = attribFor(who.runToken, who.userId, req.headers);
          const ci = who.connectorId ? await connectorInfo(who.connectorId).catch(() => null) : null;
          const textual = /json|text|xml|html|csv|javascript/i.test(ct) || ct === '';
          const out = cls.systemType === 'browser' ? (got ? `[browser-antwoord niet gelogd, ${got}+ bytes]` : null) : textual && chunks.length ? Buffer.concat(chunks).toString('utf8') : got ? `[${ct || 'binair'}, ${got}+ bytes]` : null;
          const id = run?.identity;
          void countAttribution(!!run, !!id?.agentId);
          emit({
            actorType: id?.actorType ?? 'agent', userId: who.userId ?? id?.userId ?? null, agentId: id?.agentId ?? null, agentName: id?.agentName ?? null,
            conversationId: id?.conversationId ?? null, delegationId: id?.delegationId ?? null, runId: run?.runId ?? null, attribution, trigger: id?.trigger ?? 'api',
            source: 'proxy', systemType: cls.systemType, systemId: who.connectorId, systemName: ci?.name ?? cls.systemName ?? null,
            action: cls.action, target: cls.target ?? null, input: withRequestId(cls.input !== undefined ? cls.input : (req.query && Object.keys(req.query).length ? { query: req.query } : body), path, rid),
            output: out, status: statusOfHttp(code), error: code >= 400 ? `HTTP ${code}` : null, durationMs: Date.now() - t0,
            command: cls.command ?? (typeof rb === 'string' && /\/exec$/.test(path) ? rb : null), method: cls.method ?? method, path: cls.path ?? path, outsideWorkspace: cls.outsideWorkspace, ip: req.ip ?? null,
            secrets: who.userId ? secretCache.get(who.userId)?.values : undefined,
          });
        } catch { /* ignore */ }
      })();
    });
  } catch { /* the request goes on regardless */ }
  try { reqCtx.run({ id: rid, req }, () => next()); } catch { next(); }
}

/** Device requests carry their request id in the input, so the result row of the device job can point at it. */
function withRequestId(input: unknown, path: string, rid: string): unknown {
  if (!/^\/devices\/claude\//.test(path)) return input;
  return input && typeof input === 'object' && !Array.isArray(input) ? { ...(input as Record<string, unknown>), requestId: rid } : { value: input ?? null, requestId: rid };
}

/** Result of a device job (exec, file, browser, ...): status, duration, redacted output, linked to the original request (input.requestId). Never throws. */
export interface DeviceJobAudit { requestId: string | null; req: Request | null; deviceId: string; type: string; command: string | null; path: string | null; cmd: string | null; startedAt: number }
export function currentDeviceAuditCtx(): { requestId: string | null; req: Request | null } { const st = reqCtx.getStore(); return { requestId: st?.id ?? null, req: st?.req ?? null }; }
export function auditDeviceResult(j: DeviceJobAudit, r: { ok: boolean; exitCode?: number; output?: string; error?: string; durationMs?: number; data?: unknown } | null, timedOut = false): void {
  void (async () => {
    try {
      if (!['exec', 'read', 'write', 'upload', 'download', 'browser'].includes(j.type)) return; // inventory/update/remote: not a command result
      const who = j.req ? await identityFromRequest(j.req) : { userId: null, connectorId: null, runToken: null };
      const { run, attribution } = j.req ? attribFor(who.runToken, who.userId, j.req.headers) : { run: null, attribution: 'geen' as const };
      const id = run?.identity;
      let devName: string | null = null;
      try { const d = await query('SELECT name FROM devices WHERE id = $1', [j.deviceId]); devName = (d.rows[0]?.name as string | undefined) ?? null; } catch { /* name optional */ }
      const status = timedOut ? 'fout' : r?.ok ? 'ok' : 'fout';
      // browser: never page text or typed text, only where it happened
      const pageUrl = j.type === 'browser' && r?.data && typeof r.data === 'object' ? (r.data as Record<string, unknown>).url : undefined;
      let host: string | null = null; try { host = typeof pageUrl === 'string' ? new URL(pageUrl).host : null; } catch { /* no host */ }
      emit({
        actorType: id?.actorType ?? 'agent', userId: who.userId ?? id?.userId ?? null, agentId: id?.agentId ?? null, agentName: id?.agentName ?? null,
        conversationId: id?.conversationId ?? null, delegationId: id?.delegationId ?? null, runId: run?.runId ?? null, attribution, trigger: id?.trigger ?? 'api',
        source: 'route', systemType: j.type === 'browser' ? 'browser' : 'device', systemId: j.deviceId, systemName: devName,
        action: 'device.result', target: host ?? j.path ?? j.cmd ?? (j.command ? j.command.slice(0, 120) : null),
        input: { requestId: j.requestId, jobType: j.type, ...(j.command ? { command: j.command } : {}), ...(j.path ? { path: j.path } : {}), ...(j.cmd ? { cmd: j.cmd } : {}), exitCode: r?.exitCode ?? null, ...(host ? { host } : {}) },
        output: timedOut || j.type === 'browser' ? null : typeof r?.output === 'string' ? r.output : null, status, error: timedOut ? 'geen antwoord van het apparaat (time-out)' : r && !r.ok ? String(r.error ?? 'mislukt').slice(0, 500) : null,
        durationMs: r?.durationMs ?? Date.now() - j.startedAt, command: j.command, secrets: who.userId ? secretCache.get(who.userId)?.values : undefined,
      });
    } catch { /* ignore */ }
  })();
}

/** Federation: sync in/out between installations (kind, count, what changed). Never throws; no item content, only names. */
export function auditFederation(e: { direction: 'in' | 'uit'; via: 'sleutel' | 'sync' | 'peer-lezen' | 'push'; installation?: string | null; installationId?: string | null; keyId?: string | null; keyName?: string | null; kind: string; count?: number; changed?: Array<{ name: string; result: string }>; result?: string; error?: string | null; userId?: string | null }): void {
  try {
    const failed = e.result === 'error' || !!e.error;
    emit({
      actorType: 'system', userId: e.userId ?? null, trigger: e.via === 'sleutel' || e.via === 'peer-lezen' ? 'api' : 'taak', source: 'route', systemType: 'overig', systemId: e.installationId ?? e.keyId ?? null, systemName: e.installation ?? e.keyName ?? null,
      action: `federation.${e.direction === 'in' ? 'in' : 'uit'}.${e.kind}`, target: e.installation ?? e.keyName ?? null,
      input: { richting: e.direction, via: e.via, installatie: e.installation ?? null, installatieId: e.installationId ?? null, sleutel: e.keyName ?? e.keyId ?? null, soort: e.kind, aantal: e.count ?? e.changed?.length ?? 0, gewijzigd: (e.changed ?? []).slice(0, 100).map((c) => `${c.result}: ${String(c.name).slice(0, 120)}`), resultaat: e.result ?? null },
      status: failed ? 'fout' : e.result === 'conflict' ? 'onbekend' : 'ok', error: e.error ? String(e.error).slice(0, 300) : null,
    });
  } catch { /* ignore */ }
}

/** A user's own action in an external system through a JWT route (not via an agent). Fire and forget. */
export function auditUserAction(req: Request, a: { systemType: string; action: string; target?: string | null; systemId?: string | null; systemName?: string | null; input?: unknown; command?: string | null; method?: string | null; status?: string; error?: string | null; output?: unknown; durationMs?: number }): void {
  try {
    const u = (req as unknown as { user?: { id?: string; userId?: string } }).user;
    emit({ actorType: 'user', userId: u?.id ?? u?.userId ?? null, trigger: 'api', source: 'route', ip: req.ip ?? null, method: a.method ?? req.method, path: (req.originalUrl || '').split('?')[0], ...a });
  } catch { /* ignore */ }
}

/** Automatic message from a bot/task (not via the agent route). */
export function auditBotAction(a: AuditEvent): void { emit({ actorType: 'bot', source: 'bot', ...a }); }

/** One middleware for JWT routes where a user does something in an external system (remote desktop, connector test, team files). */
export function auditUserMiddleware(req: Request, res: Response, next: NextFunction): void {
  try {
    const path = (req.originalUrl || req.url || '').split('?')[0];
    const cls = classifyUserRoute(req.method, path);
    if (cls) {
      const t0 = Date.now();
      res.once('finish', () => {
        try {
          const u = (req as unknown as { user?: { userId?: string; id?: string } }).user;
          if (!u) return; // not logged in (401 at requireAuth): nothing happened
          emit({ actorType: 'user', userId: u.userId ?? u.id ?? null, trigger: 'api', source: 'route', systemType: cls.systemType, action: cls.action, target: cls.target ?? null,
            method: cls.method, path: cls.path, input: undefined, status: statusOfHttp(res.statusCode), error: res.statusCode >= 400 ? `HTTP ${res.statusCode}` : null, durationMs: Date.now() - t0, ip: req.ip ?? null });
        } catch { /* ignore */ }
      });
    }
  } catch { /* ignore */ }
  next();
}


// ── attribution counters (proxy rows without run / agent), shown on the health card ──
const ATTR_KEY = 'audit:attrib';
async function countAttribution(hasRun: boolean, hasAgent: boolean): Promise<void> {
  try {
    const m = redis.multi().hincrby(ATTR_KEY, 'proxyTotal', 1);
    if (!hasRun) m.hincrby(ATTR_KEY, 'proxyNoRun', 1);
    if (!hasAgent) m.hincrby(ATTR_KEY, 'proxyNoAgent', 1);
    await m.exec();
  } catch { /* best effort */ }
}
export async function attributionStats(): Promise<{ proxyTotal: number; proxyNoRun: number; proxyNoAgent: number }> {
  try { const h = await redis.hgetall(ATTR_KEY); return { proxyTotal: +(h.proxyTotal ?? 0), proxyNoRun: +(h.proxyNoRun ?? 0), proxyNoAgent: +(h.proxyNoAgent ?? 0) }; }
  catch { return { proxyTotal: 0, proxyNoRun: 0, proxyNoAgent: 0 }; }
}
