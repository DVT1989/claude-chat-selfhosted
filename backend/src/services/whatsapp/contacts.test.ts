// Integration: real database, one throwaway user removed afterwards.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../../db';
import { ensureWhatsAppSchema } from './numbers';
import { phoneOfJid, saveContacts, savePhoneForLid, searchContacts, countContacts, clearContacts } from './contacts';

let userId: string;
let numberId: string;
before(async () => {
  await ensureWhatsAppSchema();
  userId = (await pool.query(`INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'wa-contacts-test') RETURNING id`,
    [`wa-contacts-${Date.now()}@test.local`])).rows[0].id;
  numberId = (await pool.query(`INSERT INTO whatsapp_numbers (user_id, name, is_primary) VALUES ($1, 'test', true) RETURNING id`, [userId])).rows[0].id;
});
after(async () => {
  await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  await pool.end();
});

test('phoneOfJid', () => {
  assert.equal(phoneOfJid('31612345678@s.whatsapp.net'), '31612345678');
  assert.equal(phoneOfJid('31612345678:3@s.whatsapp.net'), '31612345678');
  assert.equal(phoneOfJid('123456789012345@lid'), null);
  assert.equal(phoneOfJid(null), null);
});

test('save, merge, LID numbers, search and clear', async () => {
  await saveContacts(numberId, [
    { jid: '31611111111@s.whatsapp.net', lid: null, phone: '31611111111', name: 'Jan Jansen', notify: null },
    { jid: '31622222222@s.whatsapp.net', lid: null, phone: '31622222222', name: 'Jan de Vries', notify: null },
    { jid: '99999@lid', lid: '99999@lid', phone: null, name: 'Anna', notify: null },
    { jid: '120363@g.us', lid: null, phone: null, name: 'Een groep', notify: null },
  ]);
  // a push name later must not wipe the saved name
  await saveContacts(numberId, [{ jid: '31611111111@s.whatsapp.net', lid: null, phone: null, name: null, notify: 'Jantje' }]);
  assert.deepEqual(await countContacts(numberId), { total: 2, named: 2 });
  await savePhoneForLid(numberId, '99999@lid', '31633333333');
  assert.deepEqual(await countContacts(numberId), { total: 3, named: 3 });

  const hits = await searchContacts(numberId, 'jan jansen');
  assert.deepEqual(hits, [{ name: 'Jan Jansen', phone: '31611111111', notify: 'Jantje' }]);
  assert.equal((await searchContacts(numberId, 'jan')).length, 2);
  assert.equal((await searchContacts(numberId, 'tje'))[0].phone, '31611111111');
  assert.equal((await searchContacts(numberId, '0633333'))[0]?.name, undefined); // 06 is not stored as such
  assert.equal((await searchContacts(numberId, '33333333'))[0].name, 'Anna');
  assert.equal((await searchContacts(numberId, '%')).length, 0);

  await clearContacts(numberId);
  assert.deepEqual(await countContacts(numberId), { total: 0, named: 0 });
});
