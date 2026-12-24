/**
 * Database side of agent_audit: runs the schema from agentAuditSql.ts, the retention job and a dry run.
 * Tamper protection is SOFT: a trigger refuses UPDATE/DELETE/TRUNCATE, but the app database user is a superuser
 * and owns the table, so someone with database access can still switch it off (follow-up: non-superuser app user).
 * Rows only disappear when the retention job drops a partition (DROP does not fire row triggers).
 */
import type { PoolClient } from 'pg';
import { query, withTransaction } from '../db';
import { SCHEMA_STATEMENTS, ensurePartitions, expiredPartitions, retentionDays } from './agentAuditSql';

type Q = (text: string, params?: unknown[]) => Promise<unknown>;

/** Everything of the migration on the given query function (a client in a transaction for the dry run). */
export async function applySchema(q: Q, now = new Date()): Promise<string[]> {
  for (const s of SCHEMA_STATEMENTS) await q(s);
  return ensurePartitions(q, now);
}

export async function listPartitions(): Promise<string[]> {
  const r = await query<{ relname: string }>(`SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = 'agent_audit'`);
  return r.rows.map((x) => x.relname);
}

/** Job: the next partitions exist, partitions whose whole month is past retention are dropped. */
export async function runRetention(now = new Date(), days = retentionDays()): Promise<{ created: string[]; dropped: string[] }> {
  const created = await ensurePartitions((t) => query(t), now);
  const dropped: string[] = [];
  for (const name of expiredPartitions(await listPartitions(), now, days)) {
    await query(`DROP TABLE IF EXISTS ${name}`); // name matches ^agent_audit_YYYY_MM$ (expiredPartitions)
    dropped.push(name);
  }
  if (dropped.length) console.log(`[agent_audit] retentie: ${dropped.length} partitie(s) verwijderd (${dropped.join(', ')})`);
  return { created, dropped };
}

export async function ensureAgentAuditSchema(): Promise<void> {
  await applySchema((t, p) => query(t, p));
  const job = () => { runRetention().catch((e) => console.error('[agent_audit] retentie mislukt:', (e as Error).message)); };
  setInterval(job, 6 * 3_600_000).unref(); // runs every 6 hours: the next month exists long before it is needed
}

export interface DryRun { partitions: string[]; triggerBlocksUpdate: boolean; triggerBlocksDelete: boolean }

/** Dry run: the whole migration in one transaction that is always rolled back. */
export async function dryRunSchema(): Promise<DryRun> {
  let result = null as DryRun | null;
  try {
    await withTransaction(async (c: PoolClient) => {
      const q: Q = (t, p) => c.query(t, p as unknown[]);
      const partitions = await applySchema(q);
      await c.query(`INSERT INTO agent_audit (actor_type, system_type, action, status) VALUES ('system','overig','dryrun','ok')`);
      const blocks = async (sql: string) => {
        await c.query('SAVEPOINT s');
        try { await c.query(sql); await c.query('RELEASE SAVEPOINT s'); return false; }
        catch { await c.query('ROLLBACK TO SAVEPOINT s'); return true; }
      };
      result = { partitions, triggerBlocksUpdate: await blocks(`UPDATE agent_audit SET action = 'x'`), triggerBlocksDelete: await blocks(`DELETE FROM agent_audit`) };
      throw new Error('dry-run-rollback');
    });
  } catch (e) {
    if ((e as Error).message !== 'dry-run-rollback' || !result) throw e;
  }
  return result as DryRun;
}
