import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubSecrets, scrubContext, normalizeMessage, topFrame, fingerprint, isNoise, resetScrubCache } from './errorScrub';
import { ZodError } from 'zod';

test('scrubSecrets: bearer, jwt, password and key=value are masked', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop';
  const s = scrubSecrets(`fetch failed Authorization: Bearer abc123def456 ${jwt} {"password":"hunter2","user":"alice"} token=xyz987 sk-ant-api03-abcdefghijkl`);
  for (const bad of ['abc123def456', jwt, 'hunter2', 'xyz987', 'sk-ant-api03']) assert.ok(!s.includes(bad), `${bad} still in: ${s}`);
  assert.ok(s.includes('alice'));
});

test('scrubSecrets: url credentials, query secrets, .env lines and env values', () => {
  process.env.TEST_ERR_SECRET_KEY = 'zzTopSecretValue12345';
  resetScrubCache();
  const s = scrubSecrets('postgres://claudechat:geheim@db:5432/x https://a.nl/cb?code=ABC123&state=ok\nJWT_SECRET=abcdefgh1234\nboom zzTopSecretValue12345 end');
  assert.ok(!s.includes('geheim') && !s.includes('ABC123') && !s.includes('abcdefgh1234') && !s.includes('zzTopSecretValue12345'), s);
  assert.ok(s.includes('state=ok'));
  delete process.env.TEST_ERR_SECRET_KEY; resetScrubCache();
});

test('scrubSecrets: normal text and paths are left alone', () => {
  const t = 'ENOENT: no such file or directory, open /app/dist/services/claudeCode.js in 12 ms';
  assert.equal(scrubSecrets(t), t);
});

test('scrubContext: masks secret keys, caps size', () => {
  const c = scrubContext({ path: '/x', password: 'p', nested: { apiKey: 'k', note: 'Bearer abcdef123456' } });
  assert.equal(c.password, '[verborgen]');
  assert.equal((c.nested as Record<string, unknown>).apiKey, '[verborgen]');
  assert.ok(!JSON.stringify(c).includes('abcdef123456'));
  assert.equal(scrubContext({ big: 'x'.repeat(5000), more: 'y'.repeat(5000), a: 'z'.repeat(499) }, 100).truncated, true);
});

test('normalizeMessage: ids, numbers and ips vary, text stays', () => {
  const a = normalizeMessage('Connect ETIMEDOUT 10.0.0.5:993 after 30000 ms for 8c1d6d0e-1b6a-4d7e-9d0d-3f5e7a1b2c3d');
  const b = normalizeMessage('Connect ETIMEDOUT 192.168.1.20:993 after 15000 ms for 11111111-2222-3333-4444-555555555555');
  assert.equal(a, b);
  assert.match(a, /ETIMEDOUT/);
});

test('topFrame: own code only, no line numbers, stable across builds', () => {
  const st = (l: number) => `Error: boom\n    at Object.<anonymous> (/app/node_modules/pg/lib/client.js:${l}:5)\n    at async syncMail (/app/dist/services/icloud.js:${l}:${l + 3})\n    at next (/app/dist/x.js:1:1)`;
  assert.equal(topFrame(st(10)), 'services/icloud:syncMail');
  assert.equal(topFrame(st(10)), topFrame(st(99)));
  assert.equal(topFrame(''), '');
});

test('fingerprint: same problem same hash, other source or message other hash', () => {
  const st = 'Error: x\n    at f (/app/dist/a.js:1:1)';
  const f1 = fingerprint('backend', 'Timeout after 100 ms', st);
  assert.equal(f1, fingerprint('backend', 'Timeout after 250 ms', st));
  assert.notEqual(f1, fingerprint('connector', 'Timeout after 100 ms', st));
  assert.notEqual(f1, fingerprint('backend', 'Other failure', st));
  assert.equal(f1.length, 20);
});

test('isNoise: 4xx, ZodError, 404 and body errors are not collected; 500 is', () => {
  assert.equal(isNoise(new ZodError([])), true);
  assert.equal(isNoise({ statusCode: 404, message: 'x' }), true);
  assert.equal(isNoise({ status: 400, type: 'entity.parse.failed' }), true);
  assert.equal(isNoise({ statusCode: 502, message: 'Outlook niet bereikbaar' }), false);
  assert.equal(isNoise(new Error('boom')), false);
});

test('scrubSecrets: conversation secrets (extra values), passwords, .env values and tokens in one message', () => {
  process.env.TEST_ERR_JWT_SECRET = 'envSecretValue98765'; resetScrubCache();
  const msg = 'ssh failed with pw Sup3rGeheim! and sshpass -p "Sup3rGeheim!" password=hunter2 Authorization: Bearer abc.def.ghi123456 api_key: "k-12345678" ghp_' + 'abcdefghijklmnopqrstuvwxyz0123 env envSecretValue98765 DB_PASS=opaque';
  const s = scrubSecrets(msg, ['Sup3rGeheim!']);
  for (const bad of ['Sup3rGeheim', 'hunter2', 'abc.def.ghi123456', 'k-12345678', 'ghp_abcdefgh', 'envSecretValue98765', 'opaque']) assert.ok(!s.includes(bad), `${bad} still in: ${s}`);
  assert.ok(!JSON.stringify(scrubContext({ detail: 'x Sup3rGeheim! y' }, 4000, ['Sup3rGeheim!'])).includes('Sup3rGeheim'));
  delete process.env.TEST_ERR_JWT_SECRET; resetScrubCache();
});
