import { test } from 'node:test';
import assert from 'node:assert/strict';
import { query, pool } from '../db';
import { ensureMemorySchema } from './memory';
import { ensureArchiveSchema, archiveCandidates, runArchiveJob, restoreConversation } from './conversationArchive';

// Own test user and test conversations only; skipped when no database is reachable.
test('archive job: old chat archived, summary in memory, new message restores, auto/running skipped', async (t) => {
  try { await query('SELECT 1'); await ensureMemorySchema(); await ensureArchiveSchema(); } catch { t.skip('no database'); return; }
  const uid = (await query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name) VALUES ($1,'x','t') RETURNING id`, [`t-arch-${Date.now()}@test.invalid`])).rows[0].id;
  try {
    const mk = async (title: string, meta: object, ageDays: number, streaming = false) => {
      const id = (await query<{ id: string }>(`INSERT INTO conversations (user_id, title, model, metadata) VALUES ($1,$2,'m',$3) RETURNING id`, [uid, title, JSON.stringify(meta)])).rows[0].id;
      await query(`INSERT INTO messages (conversation_id, role, content, metadata, created_at) VALUES ($1,'user','Hallo wereld',$2, now() - $3::int * interval '1 day')`, [id, JSON.stringify(streaming ? { streaming: true } : {}), ageDays]);
      return id;
    };
    const old = await mk('Oud', {}, 100);
    const fresh = await mk('Vers', {}, 3);
    const oldAuto = await mk('Oud auto', { task_id: 'x' }, 100);
    assert.equal((await query<{ k: string }>('SELECT list_kind k FROM conversations WHERE id=$1', [oldAuto])).rows[0].k, 'auto');
    assert.equal((await query<{ k: string }>('SELECT list_kind k FROM conversations WHERE id=$1', [old])).rows[0].k, 'chat');
    const ids = (await archiveCandidates(uid, 30)).map((c) => c.id);
    assert.ok(ids.includes(old) && ids.includes(oldAuto) && !ids.includes(fresh));
    assert.equal((await archiveCandidates(uid, 0)).length, 0);

    assert.equal(await runArchiveJob(uid), 2);
    const st = async (id: string) => (await query<{ status: string }>('SELECT status FROM conversations WHERE id=$1', [id])).rows[0].status;
    assert.equal(await st(old), 'archived');
    assert.equal(await st(fresh), 'active');
    assert.equal((await query('SELECT 1 FROM messages WHERE conversation_id=$1', [old])).rowCount, 1); // messages kept
    const mem = await query<{ content: string }>(`SELECT content FROM user_memories WHERE user_id=$1 AND topic='gesprek-archief'`, [uid]);
    assert.equal(mem.rowCount, 2);
    assert.ok(mem.rows.some((m) => m.content.includes(old)));

    // new message brings it back; summary stays
    await query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'user','weer wat')`, [old]);
    assert.equal(await st(old), 'active');
    assert.equal(await restoreConversation(uid, oldAuto), true);
    assert.equal(await st(oldAuto), 'active');
    assert.equal((await query(`SELECT 1 FROM user_memories WHERE user_id=$1`, [uid])).rowCount, 2);

    // a streaming (running) conversation is never a candidate
    const run = await mk('Bezig', {}, 100);
    await query(`INSERT INTO messages (conversation_id, role, content, metadata, created_at) VALUES ($1,'assistant','',$2, now() - interval '3 days')`, [run, JSON.stringify({ streaming: true })]);
    await query(`UPDATE messages SET created_at = now() - interval '10 minutes' WHERE conversation_id = $1 AND role = 'assistant'`, [run]);
    assert.ok(!(await archiveCandidates(uid, 30)).some((c) => c.id === run));
    await query(`UPDATE messages SET created_at = now() - interval '100 days' WHERE conversation_id = $1`, [run]);
    assert.ok((await archiveCandidates(uid, 30)).some((c) => c.id === run), 'stale streaming flag does not block');
    await query(`UPDATE messages SET created_at = now() - interval '10 minutes' WHERE conversation_id = $1 AND role = 'assistant'`, [run]);
    assert.ok(!(await archiveCandidates(uid, 30)).some((c) => c.id === run));
  } finally {
    await query('DELETE FROM users WHERE id = $1', [uid]); // cascades conversations, messages, memories
    await pool.end().catch(() => undefined);
  }
});
