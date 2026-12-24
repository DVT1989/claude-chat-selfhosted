import { test } from 'node:test';
import assert from 'node:assert/strict';
import { query, pool } from '../db';
import { ensureArchiveSchema } from './conversationArchive';
import { actionNeededSql, unreadConversations, markRead } from './unread';

// Own test user and test conversations only; skipped when no database is reachable.
test('action needed: open question/error in an automatic conversation until read or answered', async (t) => {
  try { await query('SELECT 1'); await ensureArchiveSchema(); } catch { t.skip('no database'); return; }
  const uid = (await query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name) VALUES ($1,'x','t') RETURNING id`, [`t-act-${Date.now()}@test.invalid`])).rows[0].id;
  try {
    const mk = async (meta: object, role: string, content: string, mmeta: object = {}) => {
      const id = (await query<{ id: string }>(`INSERT INTO conversations (user_id, title, model, metadata) VALUES ($1,'t','m',$2) RETURNING id`, [uid, JSON.stringify(meta)])).rows[0].id;
      await query(`INSERT INTO messages (conversation_id, role, content, metadata) VALUES ($1,$2,$3,$4)`, [id, role, content, JSON.stringify(mmeta)]);
      return id;
    };
    const flag = async (id: string) => (await query<{ a: boolean }>(`SELECT ${actionNeededSql('c', '$1')} AS a FROM conversations c WHERE c.id = $2`, [uid, id])).rows[0].a;
    const BT = '```';
    const keuze = await mk({ task_id: 'x' }, 'assistant', `Kies even\n${BT}keuze\ntitel: x\nmodus: een\n1 | a\n2 | b\n${BT}`);
    const pw = await mk({ task_id: 'x' }, 'assistant', `${BT}wachtwoord\ntitel: x\nlabel: y\n${BT}`);
    const err = await mk({ telegram: 'true' }, 'assistant', 'mislukt', { error: 'boom' });
    const plain = await mk({ task_id: 'x' }, 'assistant', 'Klaar, alles goed.');
    const running = await mk({ task_id: 'x' }, 'assistant', `${BT}keuze\n${BT}`, { streaming: true });
    const normalChat = await mk({}, 'assistant', `${BT}keuze\n1 | a\n${BT}`);
    assert.equal(await flag(keuze), true);
    assert.equal(await flag(pw), true);
    assert.equal(await flag(err), true);
    assert.equal(await flag(plain), false);
    assert.equal(await flag(running), false);
    assert.equal(await flag(normalChat), false, 'only automatic conversations');
    const un = await unreadConversations(uid);
    assert.equal(un.find((u) => u.id === keuze)?.action, true);
    assert.equal(un.find((u) => u.id === plain)?.action, false);

    await markRead(keuze, uid); // opening clears the flag
    assert.equal(await flag(keuze), false);
    await query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'user','antwoord')`, [pw]); // reply clears it
    assert.equal(await flag(pw), false);
    await query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'assistant',$2)`, [keuze, `${BT}keuze\n1 | a\n${BT}`]); // new question raises it again
    assert.equal(await flag(keuze), true);
  } finally {
    await query('DELETE FROM users WHERE id = $1', [uid]);
    await pool.end().catch(() => undefined);
  }
});
