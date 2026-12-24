'use strict';
// Unit-check van het HMAC-pad van het noodkanaal: node ops/peers.test.js (geen docker nodig)
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), assert = require('assert');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wdtest-'));
fs.mkdirSync(path.join(tmp, '.peerlink'));
process.env.PROJECT_DIR = tmp; process.env.WATCHDOG_DATA = path.join(tmp, 'data'); process.env.HOST_LABEL = 'Hier';
process.env.WATCHDOG_PEERS = 'Oud=https://oud.example/watchdog'; process.env.WATCHDOG_PEER_KEY_OUD = 'e'.repeat(40);
const IN = 'a'.repeat(64), OUT = 'b'.repeat(64);
fs.writeFileSync(path.join(tmp, '.peerlink', 'peers.json'), JSON.stringify({ peers: [{ name: 'Daar', url: 'https://daar.example/watchdog', inKey: IN, outKey: OUT }] }));
const peers = require('./peers');
const hdr = (from, key, body, over = {}) => { const ts = String(over.ts || Date.now()), nonce = over.nonce || crypto.randomBytes(16).toString('hex');
  return { 'x-wd-from': from, 'x-wd-time': ts, 'x-wd-nonce': nonce, 'x-wd-sig': over.sig || peers.sign(key, from, ts, nonce, body) }; };
(async () => {
  const body = JSON.stringify({ action: 'status', args: {} });
  const c = peers.config(); const daar = c.peers.find((p) => p.name === 'Daar'), oud = c.peers.find((p) => p.name === 'Oud');
  assert.strictEqual(daar.key, OUT); assert.deepStrictEqual(daar.inKeys, [IN]); assert.strictEqual(oud.source, 'env'); // samengevoegd
  assert.strictEqual((await peers.inbound(hdr('Daar', IN, body), body, '1.1.1.1')).code, 200, 'eigen sleutel geldig');
  assert.strictEqual((await peers.inbound(hdr('Oud', 'e'.repeat(40), body), body, '1.1.1.2')).code, 200, '.env-peer blijft werken');
  assert.strictEqual((await peers.inbound(hdr('Daar', OUT, body), body, '1.1.1.3')).code, 401, 'sleutel van de andere kant is niet onze inkomende sleutel');
  assert.strictEqual((await peers.inbound(hdr('Daar', IN, body + ' '), body, '1.1.1.4')).code, 401, 'gewijzigde body');
  assert.strictEqual((await peers.inbound(hdr('Daar', IN, body, { ts: Date.now() - 300000 }), body, '1.1.1.5')).code, 401, 'verlopen tijdstempel');
  const n = crypto.randomBytes(16).toString('hex'); const h = hdr('Daar', IN, body, { nonce: n });
  assert.strictEqual((await peers.inbound(h, body, '1.1.1.6')).code, 200); assert.strictEqual((await peers.inbound(h, body, '1.1.1.6')).code, 401, 'replay (nonce)');
  const ex = JSON.stringify({ action: 'exec', args: { command: 'id' } });
  assert.strictEqual((await peers.inbound(hdr('Daar', IN, ex), ex, '1.1.1.7')).code, 403, 'exec niet via federatie');
  const un = JSON.stringify({ action: 'bash', args: {} });
  assert.strictEqual((await peers.inbound(hdr('Daar', IN, un), un, '1.1.1.8')).code, 404, 'onbekende actie');
  assert.strictEqual((await peers.inbound(hdr('Onbekend', IN, body), body, '1.1.1.9')).code, 401, 'onbekende afzender');
  console.log('peers.test: alles ok'); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
