/**
 * Facade of the audit log: record(event) is the ONLY entry point for instrumentation.
 * record() never throws and never waits for the database: it sanitizes, redacts, determines the risk and queues.
 * Redaction happens BEFORE queueing, so a secret is never in the queue in clear text.
 * The schema lives in agentAuditSql.ts / agentAuditSchema.ts, the queue in agentAuditQueue.ts.
 * Not a tamper-proof log: the append-only trigger protects against bugs and routes, not against DB access (see AUDITLOG-ONTWERP.md).
 */
import { join } from 'path';
import { query } from '../db';
import { config } from '../config';
import { redis } from '../redis';
import { reportError } from './appErrors';
import { AuditQueue, AuditRow, buildInsert } from './agentAuditQueue';
import { FileSpool, RedisCounters } from './agentAuditStore';
import { prepareInput, prepareOutput, redactText, buildSecretRedactor } from './agentAuditRedact';
import { riskOf, Risk } from './agentAuditRisk';
import { typeList } from './agentAuditApi';
import { SYSTEM_TYPES, ACTOR_TYPES, TRIGGERS, SOURCES, STATUSES } from './agentAuditTypes';
export { SYSTEM_TYPES, ACTOR_TYPES, TRIGGERS, SOURCES, STATUSES };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AuditEvent {
  occurredAt?: Date;
  actorType?: string; userId?: string | null; agentId?: string | null; agentName?: string | null;
  conversationId?: string | null; delegationId?: string | null; runId?: string | null; trigger?: string | null;
  source?: string; systemType?: string; systemId?: string | null; systemName?: string | null;
  action: string; target?: string | null; input?: unknown; output?: unknown;
  status?: string; error?: string | null; durationMs?: number | null; risk?: Risk;
  ip?: string | null;
  /** How sure the link to run/agent is: zeker (own token or own run), geschat (guessed from user/shared token), geen. */
  attribution?: 'zeker' | 'geschat' | 'geen' | null;
  // for the risk determination (not stored as such)
  command?: string | null; method?: string | null; path?: string | null; outsideWorkspace?: boolean;
  /** Known secret values for this event (decrypted connector credentials) on top of the provider below. */
  secrets?: Array<string | null | undefined>;
}

/** Supplies the known secret values (decrypted connector credentials) of a user; set by the instrumentation (step 3). */
type SecretsProvider = (userId: string | null) => Array<string | null | undefined>;
let secretsProvider: SecretsProvider = () => [];
export function setSecretsProvider(p: SecretsProvider): void { secretsProvider = p; }

const pick = <T extends readonly string[]>(list: T, v: unknown, fallback: T[number]): T[number] => (typeof v === 'string' && (list as readonly string[]).includes(v) ? v : fallback);
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : null);
const cut = (v: unknown, n: number): string | null => (typeof v === 'string' && v ? v.slice(0, n) : null);

/** Event → row. Pure apart from the secrets provider. Exported for tests. */
export function toRow(e: AuditEvent, extraSecrets: Array<string | null | undefined> = []): AuditRow {
  const userId = uuid(e.userId);
  const secrets = [...secretsProvider(userId), ...(e.secrets ?? []), ...extraSecrets];
  const red = buildSecretRedactor(secrets);
  const text = (v: unknown, n: number) => { const s = cut(typeof v === 'string' ? v : null, 4000); return s === null ? null : redactText(s, secrets, red).replace(/\u0000/g, '').slice(0, n); };
  const inp = prepareInput(e.input, secrets);
  const out = prepareOutput(e.output, secrets);
  const risk = e.risk ?? riskOf({ systemType: e.systemType, action: e.action, command: e.command, method: e.method, path: e.path, outsideWorkspace: e.outsideWorkspace });
  const status = pick(STATUSES, e.status, 'onbekend');
  return {
    occurred_at: (e.occurredAt instanceof Date && !isNaN(+e.occurredAt) ? e.occurredAt : new Date()).toISOString(),
    actor_type: pick(ACTOR_TYPES, e.actorType, 'agent'), user_id: userId, agent_id: uuid(e.agentId), agent_name: cut(e.agentName, 200),
    conversation_id: uuid(e.conversationId), delegation_id: uuid(e.delegationId), run_id: cut(e.runId, 100),
    trigger: e.trigger ? pick(TRIGGERS, e.trigger, 'api') : null, source: pick(SOURCES, e.source, 'tool'),
    system_type: pick(SYSTEM_TYPES, e.systemType, 'overig'), system_id: cut(e.systemId, 200), system_name: cut(e.systemName, 200),
    action: text(e.action, 200) || 'onbekend', target: text(e.target, 1000), input: inp.json, output: out.text,
    status, error: text(e.error, 1000), duration_ms: Number.isFinite(e.durationMs) ? Math.max(0, Math.min(2_147_483_647, Math.round(e.durationMs as number))) : null,
    risk: pick(['laag', 'midden', 'hoog'] as const, risk, 'laag'), ip: cut(e.ip, 64), truncated: inp.truncated || out.truncated,
    attribution: e.attribution ? pick(['zeker', 'geschat', 'geen'] as const, e.attribution, 'geen') : null,
  };
}

async function insertRows(rows: AuditRow[]): Promise<void> {
  const { text, values } = buildInsert(rows);
  await query(text, values);
}

/** Spool dir: AUDIT_SPOOL_DIR, default a hidden folder on the persistent home volume (survives restarts and rebuilds). */
export const SPOOL_DIR = process.env.AUDIT_SPOOL_DIR || join(config.claudeHomesRoot, '.audit-spool');
const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

export const auditQueue = new AuditQueue({
  insert: insertRows,
  spool: new FileSpool(SPOOL_DIR),
  counters: new RedisCounters(redis as never),
  maxQueue: num(process.env.AUDIT_MAX_QUEUE, 5000),
  maxSpoolBytes: num(process.env.AUDIT_MAX_SPOOL_MB, 50) * 1024 * 1024,
  onError: (err, info) => { void reportError('backend', err, { component: 'agent_audit', lost: info.lost }).catch(() => undefined); },
});

/** Record one event. Never throws, never waits for the database. */
/** AUDIT_DISABLED_TYPES: system_types that are NOT written at all (a deliberate gap; shown as a warning on the page and in Beheer). */
export const DISABLED_TYPES: readonly string[] = typeList(process.env.AUDIT_DISABLED_TYPES);
export function record(e: AuditEvent): void {
  if (e.systemType && DISABLED_TYPES.includes(e.systemType)) return;
  try { auditQueue.push(toRow(e)); }
  catch (err) { try { void reportError('backend', err, { component: 'agent_audit', phase: 'record' }).catch(() => undefined); } catch { /* ignore */ } }
}

/** Startup: load the persisted counters and replay the spool file. Never throws. */
export async function initAudit(): Promise<void> {
  if (DISABLED_TYPES.length) console.warn(`[audit] WAARSCHUWING: schrijven uitgeschakeld voor system_type(s): ${DISABLED_TYPES.join(', ')} (AUDIT_DISABLED_TYPES). Acties op die systemen komen NIET in het auditlog.`);
  const hid = typeList(process.env.AUDIT_HIDDEN_CONTENT_TYPES);
  if (hid.length) console.log(`[audit] inhoud verborgen in de API voor: ${hid.join(', ')} (AUDIT_HIDDEN_CONTENT_TYPES)`);
  await auditQueue.init();
}

/** Counters + health for Beheer (totals survive a restart through Redis). */
export function auditHealth() { return { ...auditQueue.stats(), ...auditQueue.health(), disabledTypes: [...DISABLED_TYPES] }; }

/** For graceful shutdown. */
export async function flushAudit(): Promise<void> { await auditQueue.drain(); }
