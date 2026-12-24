/**
 * Write queue of the audit log. Pure and injectable (no db import): the facade supplies the insert function.
 * Guarantees: push() never throws and never blocks the caller; a full queue drops the OLDEST event (counted);
 * flush every FLUSH_MS or at BATCH events with a multi-row INSERT; a data error (SQLSTATE class 22/23) falls back
 * to row-by-row so one poison row only loses itself; a connection error requeues the batch once and then drops it;
 * after a failure the queue pauses PAUSE_MS.
 * Durability (optional, injected): when the database is unreachable (and on shutdown) events go to an append-only JSONL
 * spool file and are replayed when the database is back or the backend starts again. Memory queue and spool are both
 * bounded; whatever still falls away is counted in `dropped`. Totals (written, failed, dropped) and the gauge `inFile`
 * are persisted through a CounterStore (Redis), so they survive a restart.
 */
export interface AuditRow {
  occurred_at: string;
  actor_type: string; user_id: string | null; agent_id: string | null; agent_name: string | null;
  conversation_id: string | null; delegation_id: string | null; run_id: string | null; trigger: string | null;
  source: string; system_type: string; system_id: string | null; system_name: string | null;
  action: string; target: string | null; input: unknown; output: string | null;
  status: string; error: string | null; duration_ms: number | null; risk: string; ip: string | null; truncated: boolean; attribution?: string | null;
}

export const COLUMNS = ['occurred_at', 'actor_type', 'user_id', 'agent_id', 'agent_name', 'conversation_id', 'delegation_id', 'run_id', 'trigger', 'source',
  'system_type', 'system_id', 'system_name', 'action', 'target', 'input', 'output', 'status', 'error', 'duration_ms', 'risk', 'ip', 'truncated', 'attribution'] as const;

export type InsertFn = (rows: AuditRow[]) => Promise<void>;

/** Append-only spool (JSONL). All methods may throw/reject: the queue treats that as "spool unavailable". */
export interface SpoolStore {
  /** Appends the lines (each ends with \n); returns the file size in bytes afterwards. */
  append(lines: string[]): Promise<number>;
  /** All parseable rows plus the number of unreadable lines. */
  readAll(): Promise<{ rows: AuditRow[]; bad: number; bytes: number }>;
  /** Replaces the whole file by these rows (atomic where possible); an empty list empties the file. */
  rewrite(rows: AuditRow[]): Promise<number>;
}

export interface Totals { written: number; failed: number; dropped: number; inFile: number }
/** Persists the totals. save() receives the DELTA since the last save plus the current gauge. */
export interface CounterStore {
  load(): Promise<Totals | null>;
  save(delta: { written: number; failed: number; dropped: number }, inFile: number): Promise<void>;
}

export interface QueueOpts {
  insert: InsertFn;
  spool?: SpoolStore; counters?: CounterStore;
  maxSpoolBytes?: number; // default 50 MB
  maxSpill?: number; // rows waiting to be moved from memory to the spool (default 2000)
  counterMs?: number; // default 5000
  maxQueue?: number; batch?: number; flushMs?: number; pauseMs?: number;
  onError?: (err: unknown, info: { lost: number }) => void;
  now?: () => number;
  timers?: boolean; // false in tests: flush by hand
}

export interface QueueStats {
  queued: number; written: number; failed: number; dropped: number; inFile: number;
  lastError: string | null; lastErrorAt: string | null; lastOkAt: string | null; since: string;
}

/** Build the multi-row INSERT (parameterised, input as jsonb). */
export function buildInsert(rows: AuditRow[]): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const groups = rows.map((r) => {
    const ph = COLUMNS.map((c) => {
      const v = (r as unknown as Record<string, unknown>)[c];
      values.push(c === 'input' ? (v === null || v === undefined ? null : JSON.stringify(v)) : v ?? null);
      return `$${values.length}${c === 'input' ? '::jsonb' : ''}`;
    });
    return `(${ph.join(',')})`;
  });
  return { text: `INSERT INTO agent_audit (${COLUMNS.join(',')}) VALUES ${groups.join(',')}`, values };
}

export function isDataError(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code ?? '');
  return /^(22|23)/.test(code);
}

export class AuditQueue {
  private q: AuditRow[] = [];
  private written = 0; private failed = 0; private dropped = 0;
  private lastError: string | null = null; private lastErrorAt: number | null = null; private lastOkAt: number | null = null;
  private pausedUntil = 0; private flushing: Promise<void> | null = null; private timer: NodeJS.Timeout | null = null;
  private readonly since: number;
  private readonly maxQueue: number; private readonly batch: number; private readonly flushMs: number; private readonly pauseMs: number;
  private readonly insert: InsertFn; private readonly onError?: QueueOpts['onError']; private readonly now: () => number;
  private retried = new WeakSet<AuditRow>();
  private readonly spool?: SpoolStore; private readonly counters?: CounterStore;
  private readonly maxSpoolBytes: number; private readonly maxSpill: number;
  private spill: AuditRow[] = []; private spilling = false; private inflight: AuditRow[] = [];
  private inFile = 0; private spoolBytes = 0; private spoolLock: Promise<unknown> = Promise.resolve();
  private base: Totals = { written: 0, failed: 0, dropped: 0, inFile: 0 };
  private saved = { written: 0, failed: 0, dropped: 0, inFile: -1 };
  private counterTimer: NodeJS.Timeout | null = null; private savingCounters: Promise<void> | null = null;

  constructor(o: QueueOpts) {
    this.insert = o.insert; this.onError = o.onError; this.now = o.now ?? Date.now;
    this.maxQueue = o.maxQueue ?? 5000; this.batch = o.batch ?? 200; this.flushMs = o.flushMs ?? 2000; this.pauseMs = o.pauseMs ?? 10_000;
    this.spool = o.spool; this.counters = o.counters;
    this.maxSpoolBytes = o.maxSpoolBytes ?? 50 * 1024 * 1024; this.maxSpill = o.maxSpill ?? 2000;
    this.since = this.now();
    if (o.timers !== false) {
      this.timer = setInterval(() => { void this.flush(); }, this.flushMs); this.timer.unref?.();
      if (this.counters) { this.counterTimer = setInterval(() => { void this.saveCounters(); }, o.counterMs ?? 5000); this.counterTimer.unref?.(); }
    }
  }

  /** Startup: load the persisted totals and the spool size, then replay the spool. Never throws. */
  async init(): Promise<void> {
    try { const t = await this.counters?.load(); if (t) this.base = { ...t }; } catch { /* counters are best effort */ }
    try {
      if (this.spool) {
        const r = await this.serial(() => this.spool!.readAll());
        this.inFile = r.rows.length; this.spoolBytes = r.bytes;
        if (r.bad) { this.dropped += r.bad; this.spoolBytes = await this.serial(() => this.spool!.rewrite(r.rows)); } // drop the unreadable lines once
      }
    } catch (err) { this.note(err); }
    void this.flush();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.spoolLock.then(fn, fn);
    this.spoolLock = next.catch(() => undefined);
    return next;
  }

  /** Moves rows to the spool, as many as fit under the size limit; the rest is counted as dropped. Returns false if the spool is unavailable (nothing written). */
  private async toSpool(rows: AuditRow[]): Promise<boolean> {
    if (!this.spool || !rows.length) return false;
    const lines: string[] = []; let bytes = 0; let lost = 0;
    for (const r of rows) {
      let line: string;
      try { line = JSON.stringify(r) + '\n'; } catch { lost++; continue; }
      const n = Buffer.byteLength(line);
      if (this.spoolBytes + bytes + n > this.maxSpoolBytes) { lost++; continue; }
      lines.push(line); bytes += n;
    }
    try {
      if (lines.length) { this.spoolBytes = await this.serial(() => this.spool!.append(lines)); this.inFile += lines.length; }
    } catch (err) { this.note(err); return false; }
    if (lost) { this.dropped += lost; this.note(new Error(`spoolbestand vol: ${lost} events weggevallen`)); }
    return true;
  }

  private async spillNow(): Promise<void> {
    if (this.spilling) return;
    this.spilling = true;
    try {
      while (this.spill.length) {
        const rows = this.spill.splice(0, this.spill.length);
        if (!(await this.toSpool(rows))) this.dropped += rows.length;
      }
    } finally { this.spilling = false; }
  }

  /** Replays the spool under the spool lock (appends wait behind it, off the hot path): read, insert in batches, keep what is left. */
  private replay(): Promise<void> {
    if (!this.spool || this.inFile <= 0) return Promise.resolve();
    return this.serial(async () => {
      const { rows, bad } = await this.spool!.readAll();
      if (bad) this.dropped += bad;
      let left: AuditRow[] = [];
      let i = 0;
      outer: for (; i < rows.length; i += this.batch) {
        const chunk = rows.slice(i, i + this.batch);
        try { await this.insert(chunk); this.written += chunk.length; this.lastOkAt = this.now(); continue; }
        catch (err) {
          if (!isDataError(err)) { this.pausedUntil = this.now() + this.pauseMs; this.note(err); left = rows.slice(i); break; }
        }
        for (let j = 0; j < chunk.length; j++) { // poison row inside the batch: row by row
          try { await this.insert([chunk[j]]); this.written++; this.lastOkAt = this.now(); }
          catch (e2) {
            if (isDataError(e2)) this.lose(e2, 1);
            else { this.pausedUntil = this.now() + this.pauseMs; this.note(e2); left = rows.slice(i + j); break outer; }
          }
        }
      }
      try { this.spoolBytes = await this.spool!.rewrite(left); this.inFile = left.length; }
      catch (err) { this.note(err); this.inFile = left.length || this.inFile; }
    });
  }

  push(row: AuditRow): void {
    try {
      if (this.q.length >= this.maxQueue) {
        const old = this.q.shift() as AuditRow;
        if (this.spool && this.spill.length < this.maxSpill) { this.spill.push(old); void this.spillNow(); } else this.dropped++;
      }
      this.q.push(row);
      if (this.q.length >= this.batch && this.now() >= this.pausedUntil) void this.flush();
    } catch { this.dropped++; }
  }

  /** Writes what is queued (one run at a time). Resolves when the queue is empty or paused; never rejects. */
  flush(force = false): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.run(force).finally(() => { this.flushing = null; });
    return this.flushing;
  }

  private async run(force: boolean): Promise<void> {
    while (this.q.length && (force || this.now() >= this.pausedUntil)) {
      const chunk = this.q.splice(0, this.batch);
      this.inflight = chunk;
      try {
        await this.insert(chunk);
        this.written += chunk.length; this.lastOkAt = this.now();
        this.inflight = [];
      } catch (err) {
        this.inflight = [];
        if (isDataError(err) && chunk.length > 1) await this.rowByRow(chunk);
        else if (isDataError(err)) this.lose(err, 1);
        else await this.connectionFailure(err, chunk);
        if (!force && this.now() < this.pausedUntil) return;
      }
    }
    if (!this.q.length && this.inFile > 0 && (force || this.now() >= this.pausedUntil)) await this.replay();
  }

  private async rowByRow(chunk: AuditRow[]): Promise<void> {
    for (let i = 0; i < chunk.length; i++) {
      try { await this.insert([chunk[i]]); this.written++; this.lastOkAt = this.now(); }
      catch (err) { if (isDataError(err)) this.lose(err, 1); else { await this.connectionFailure(err, chunk.slice(i)); return; } }
    }
  }

  private async connectionFailure(err: unknown, chunk: AuditRow[]): Promise<void> {
    this.pausedUntil = this.now() + this.pauseMs;
    this.note(err);
    if (await this.toSpool(chunk)) return; // safe on disk; replayed when the database is back
    const again = chunk.filter((r) => !this.retried.has(r));
    const gone = chunk.length - again.length;
    again.forEach((r) => this.retried.add(r));
    this.q.unshift(...again);
    this.pausedUntil = this.now() + this.pauseMs;
    this.lose(err, gone);
    if (again.length) this.note(err);
    while (this.q.length > this.maxQueue) { this.q.pop(); this.dropped++; }
  }

  private note(err: unknown): void {
    this.lastError = String((err as Error)?.message ?? err).slice(0, 300); this.lastErrorAt = this.now();
  }

  private lose(err: unknown, n: number): void {
    this.note(err);
    if (n <= 0) return;
    this.failed += n;
    try { this.onError?.(err, { lost: n }); } catch { /* reporting must never break the queue */ }
  }

  stats(): QueueStats {
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    return { queued: this.q.length + this.spill.length, written: this.base.written + this.written, failed: this.base.failed + this.failed,
      dropped: this.base.dropped + this.dropped, inFile: this.inFile, lastError: this.lastError,
      lastErrorAt: iso(this.lastErrorAt), lastOkAt: iso(this.lastOkAt), since: new Date(this.since).toISOString() };
  }

  /** ok: all fine; waarschuwing: backlog or recent trouble; fout: writes are failing now or events were lost recently. */
  health(): { status: 'ok' | 'waarschuwing' | 'fout'; reason: string } {
    const now = this.now(); const s = this.stats();
    const recentErr = this.lastErrorAt !== null && now - this.lastErrorAt < 10 * 60_000;
    const stuck = now < this.pausedUntil || (s.queued > 0 && (this.lastOkAt === null ? now - this.since > 60_000 : now - this.lastOkAt > 60_000));
    // totals (s.*) include earlier runs; health looks at this run only (this.failed / this.dropped)
    const safe = this.spool !== undefined && s.inFile > 0 && this.dropped === 0;
    if (stuck && recentErr && !safe) return { status: 'fout', reason: `schrijven mislukt: ${s.lastError ?? 'onbekend'}` };
    if (this.dropped > 0 && recentErr) return { status: 'fout', reason: `${this.dropped} events weggevallen` };
    if (recentErr || s.queued > this.maxQueue * 0.5 || s.inFile > 0 || this.failed > 0 || this.dropped > 0) return { status: 'waarschuwing', reason: `${this.failed} mislukt, ${this.dropped} weggevallen sinds start, ${s.queued} in wachtrij, ${s.inFile} in bestand` };
    return { status: 'ok', reason: 'ok' };
  }

  /** Persists the counters (delta since the last save). Best effort, never throws; one save at a time. */
  saveCounters(): Promise<void> {
    if (!this.counters) return Promise.resolve();
    if (this.savingCounters) return this.savingCounters;
    const d = { written: this.written - this.saved.written, failed: this.failed - this.saved.failed, dropped: this.dropped - this.saved.dropped };
    if (!d.written && !d.failed && !d.dropped && this.inFile === this.saved.inFile) return Promise.resolve();
    const snap = { written: this.written, failed: this.failed, dropped: this.dropped, inFile: this.inFile };
    this.savingCounters = this.counters.save(d, this.inFile).then(() => { this.saved = snap; }, () => undefined).finally(() => { this.savingCounters = null; });
    return this.savingCounters;
  }

  /** Shutdown: try to write (bounded wait), put what is still in memory in the spool, save the counters. Never throws. */
  async drain(timeoutMs = 3000): Promise<void> {
    try {
      await Promise.race([this.flush(true), new Promise<void>((r) => { const t = setTimeout(r, timeoutMs); t.unref?.(); })]);
      // a batch whose insert never answered is still in `inflight`: spool it too (at-least-once; a duplicate beats a loss)
      const rest = [...(this.flushing ? this.inflight : []), ...this.spill.splice(0), ...this.q.splice(0)];
      if (rest.length && !(await this.toSpool(rest))) this.dropped += rest.length;
    } catch { /* never throw */ }
    await this.saveCounters();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer); this.timer = null;
    if (this.counterTimer) clearInterval(this.counterTimer); this.counterTimer = null;
  }
}
