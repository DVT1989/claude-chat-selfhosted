/**
 * Storage back-ends of the audit queue: the JSONL spool file and the Redis counters. Kept apart from the pure queue so
 * the queue stays unit-testable. Both are best effort: the queue treats any exception as "not available".
 */
import { promises as fsp } from 'fs';
import { join } from 'path';
import type { AuditRow, CounterStore, SpoolStore, Totals } from './agentAuditQueue';

export class FileSpool implements SpoolStore {
  readonly file: string; readonly dir: string;
  constructor(dir: string, name = 'agent-audit-spool.jsonl') { this.dir = dir; this.file = join(dir, name); }

  async append(lines: string[]): Promise<number> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fsp.appendFile(this.file, lines.join(''), { mode: 0o600 });
    return (await fsp.stat(this.file)).size;
  }

  async readAll(): Promise<{ rows: AuditRow[]; bad: number; bytes: number }> {
    let text: string;
    try { text = await fsp.readFile(this.file, 'utf8'); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { rows: [], bad: 0, bytes: 0 }; throw err; }
    const rows: AuditRow[] = []; let bad = 0;
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { const r = JSON.parse(line); if (r && typeof r === 'object' && typeof r.action === 'string') rows.push(r as AuditRow); else bad++; } catch { bad++; }
    }
    return { rows, bad, bytes: Buffer.byteLength(text) };
  }

  async rewrite(rows: AuditRow[]): Promise<number> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const body = rows.map((r) => JSON.stringify(r) + '\n').join('');
    const tmp = this.file + '.tmp';
    await fsp.writeFile(tmp, body, { mode: 0o600 });
    await fsp.rename(tmp, this.file);
    return Buffer.byteLength(body);
  }
}

interface RedisLike {
  hgetall(key: string): Promise<Record<string, string>>;
  multi(): { hincrby(k: string, f: string, n: number): unknown; hset(k: string, f: string, v: string | number): unknown; exec(): Promise<unknown> };
}

export class RedisCounters implements CounterStore {
  private readonly redis: RedisLike; private readonly key: string;
  constructor(redis: RedisLike, key = 'audit:counters') { this.redis = redis; this.key = key; }

  async load(): Promise<Totals | null> {
    const h = await this.redis.hgetall(this.key);
    if (!h || !Object.keys(h).length) return null;
    const n = (v: string | undefined) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; };
    return { written: n(h.written), failed: n(h.failed), dropped: n(h.dropped), inFile: n(h.inFile) };
  }

  async save(delta: { written: number; failed: number; dropped: number }, inFile: number): Promise<void> {
    const m = this.redis.multi();
    for (const f of ['written', 'failed', 'dropped'] as const) if (delta[f]) m.hincrby(this.key, f, delta[f]);
    m.hset(this.key, 'inFile', inFile);
    await m.exec();
  }
}
