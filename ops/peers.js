'use strict';
// Noodkanaal watchdog naar watchdog. Alleen acties uit het register (peer: true), geen vrije commando's.
// Per peer een eigen sleutel (.env: WATCHDOG_PEER_KEY_<NAAM>), HMAC-SHA256 over afzender, tijdstempel, nonce en body.
// WATCHDOG_PEERS="NAS=https://claude.example.com/watchdog,Peer=https://claude.example.com/watchdog"
// De naam van een peer moet gelijk zijn aan de HOST_LABEL van die installatie (daarmee meldt hij zich bij ons aan).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const core = require('./core');
const monitor = require('./monitor');
const { ACTIONS, perform } = require('./actions');
const rexec = require('./exec');

const SKEW = 120000;
const norm = (n) => String(n).toUpperCase().replace(/[^A-Z0-9]/g, '_');
// Koppelingen uit federatie (backend schrijft <PROJECT_DIR>/.peerlink/peers.json; de watchdog leest het zonder backend of postgres).
// Per peer: inKey = onze eigen sleutel (de ander ondertekent er mee), outKey = sleutel van de ander (wij ondertekenen er mee).
const LINK = path.join(core.P, '.peerlink', 'peers.json');
function linkFile() {
  try { const j = JSON.parse(fs.readFileSync(LINK, 'utf8')); return j && Array.isArray(j.peers) ? j : { peers: [] }; } catch { return { peers: [] }; }
}
function config() {
  const env = { ...core.readEnvFile(), ...core.E };
  const byName = new Map();
  for (const part of String(env.WATCHDOG_PEERS || '').split(',')) {
    const m = part.trim().match(/^([^=]+)=(https?:\/\/.+)$/); if (!m) continue;
    const name = m[1].trim(); const key = env['WATCHDOG_PEER_KEY_' + norm(name)] || '';
    byName.set(name.toLowerCase(), { name, url: m[2].trim().replace(/\/+$/, ''), key, inKeys: key ? [key] : [], envKey: key, source: 'env' });
  }
  for (const f of linkFile().peers) { // federatie: gaat voor op .env voor uitgaand verkeer; de .env-sleutel blijft inkomend geldig
    if (!f || !f.name || !/^https?:\/\//.test(f.url || '') || String(f.outKey || '').length < 32 || String(f.inKey || '').length < 32) continue;
    const cur = byName.get(String(f.name).toLowerCase());
    byName.set(String(f.name).toLowerCase(), { name: cur ? cur.name : String(f.name), url: String(f.url).replace(/\/+$/, ''), key: f.outKey, inKeys: [f.inKey, ...(cur ? cur.inKeys : [])], source: cur ? 'env+federatie' : 'federatie' });
  }
  return { self: env.HOST_LABEL || 'claude-chat', peers: [...byName.values()] };
}
const sign = (key, from, ts, nonce, body) => crypto.createHmac('sha256', key).update([from, ts, nonce, 'POST /watchdog/peer', body].join('\n')).digest('hex');
const safeEq = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(); const y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };

// ---------- inkomend
let nonces = null;
function nonceSeen(from, nonce) {
  if (!nonces) nonces = new Map(Object.entries(core.readJson('nonces.json', {})));
  const now = Date.now();
  for (const [k, t] of nonces) if (now - t > SKEW * 2 + 60000) nonces.delete(k);
  const k = from + ':' + nonce;
  if (nonces.has(k)) return true;
  nonces.set(k, now); core.writeJson('nonces.json', Object.fromEntries(nonces));
  return false;
}
const badSig = new Map();
function throttled(ip) { const f = badSig.get(ip) || { n: 0, t: Date.now() }; if (Date.now() - f.t > 60000) { f.n = 0; f.t = Date.now(); } badSig.set(ip, f); return f.n >= 20; }

async function notify(subject, lines) { try { await monitor.sendMail(subject, lines.join('\n')); } catch { /* mail is best effort */ } }

// body = ruwe string; geeft {code, body}
async function inbound(headers, raw, ip) {
  if (throttled(ip)) return { code: 429, body: { error: 'te veel pogingen' } };
  const from = String(headers['x-wd-from'] || ''), ts = String(headers['x-wd-time'] || ''), nonce = String(headers['x-wd-nonce'] || ''), sig = String(headers['x-wd-sig'] || '');
  const fail = () => { const f = badSig.get(ip); if (f) f.n++; return { code: 401, body: { error: 'ongeldige handtekening' } }; };
  if (!from || from.length > 60 || !/^\d{10,14}$/.test(ts) || !/^[0-9a-f]{16,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) return fail();
  const peer = config().peers.find((p) => p.name.toLowerCase() === from.toLowerCase());
  if (!peer || !peer.inKeys.length) return fail();
  let good = false, viaEnv = false; for (const k of peer.inKeys) if (k.length >= 24 && safeEq(sign(k, from, ts, nonce, raw), sig)) { good = true; if (k === peer.envKey) viaEnv = true; } // geen vroege return: constante tijd per sleutel
  if (!good) return fail();
  if (Math.abs(Date.now() - +ts) > SKEW) return { code: 401, body: { error: 'tijdstempel buiten het venster' } };
  if (nonceSeen(peer.name, nonce)) return { code: 401, body: { error: 'nonce al gebruikt' } };
  let j; try { j = JSON.parse(raw || '{}'); } catch { return { code: 400, body: { error: 'ongeldige JSON' } }; }
  const name = String(j.action || '');
  if (name === 'exec' && !viaEnv) return { code: 403, body: { error: 'vrije commando\u2019s gaan niet over het federatie-noodkanaal' } };
  if (name === 'exec') return rexec.inbound(peer, j, ip); // vrij commando: eigen controles (SSO-claim, schakelaar), staat niet in ACTIONS
  const res = await perform(name, j.args, { who: 'peer:' + peer.name, via: 'peer:' + peer.name, ip, peer: true });
  const act = ACTIONS[name];
  if (act && !act.silent) notify(`[${config().self}] Noodactie van ${peer.name}: ${act.label}`, [`De watchdog van ${peer.name} voerde op deze installatie uit: ${act.label}.`, `Argumenten: ${JSON.stringify(j.args || {})}`, `Uitkomst: ${res.code}`, `Tijd: ${new Date().toISOString()}`, `Adres: ${ip}`]);
  return res;
}

async function post(peer, obj) {
  const self = config().self, raw = JSON.stringify(obj);
  const ts = String(Date.now()), nonce = crypto.randomBytes(16).toString('hex');
  try {
    const r = await fetch(peer.url + '/peer', { method: 'POST', signal: AbortSignal.timeout(40000), headers: { 'Content-Type': 'application/json', 'X-WD-From': self, 'X-WD-Time': ts, 'X-WD-Nonce': nonce, 'X-WD-Sig': sign(peer.key, self, ts, nonce, raw) }, body: raw });
    const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = { error: 'onverwacht antwoord (' + r.status + ')' }; }
    return { code: r.status, body: b };
  } catch (e) { return { code: 504, body: { error: 'niet bereikbaar: ' + String(e.cause && e.cause.code || e.message || e).slice(0, 120) } }; }
}

// vrij commando naar een peer; sso = { email, oid, tid } uit de serverkant-sessie van een met SSO ingelogde admin
async function outboundExec(peerName, command, sso, ip) {
  const peer = config().peers.find((p) => p.name === peerName);
  if (!peer) return { code: 404, body: { error: 'onbekende installatie' } };
  if (!rexec.enabled()) return { code: 403, body: { error: 'vrije commando\u2019s staan uit op deze installatie (WATCHDOG_REMOTE_EXEC)' } };
  if (!sso || !sso.oid || !sso.tid) return { code: 403, body: { error: 'inloggen met Microsoft (SSO) is nodig voor vrije commando\u2019s' } };
  const bad = rexec.checkCommand(command); if (bad) return { code: 400, body: { error: bad } };
  if (peer.key.length < 24) return { code: 503, body: { error: 'geen sleutel ingesteld voor deze installatie (.env)' } };
  const self = config().self;
  const res = await post(peer, { action: 'exec', args: { command }, claim: { auth: 'sso', email: sso.email, oid: sso.oid, tid: sso.tid, iat: Date.now() } });
  const shown = rexec.short(command);
  core.audit(sso.email, 'naar:' + peer.name, 'exec', { command: shown }, String(res.code) + (res.body && res.body.error ? ' ' + res.body.error : ''), ip);
  rexec.notify(`[${self}] Vrij commando naar ${peer.name} verstuurd`, [`${sso.email} (SSO) stuurde vanaf ${self} een vrij commando naar ${peer.name}.`, `Commando: ${shown}`, `Uitkomst aanvraag: ${res.code}${res.body && res.body.error ? ' ' + res.body.error : ''}`, `Tijd: ${new Date().toISOString()}`, `Adres: ${ip}`]);
  return res;
}

// ---------- uitgaand (aangeroepen door een ingelogde admin op de pagina)
async function outbound(peerName, action, args, admin, ip) {
  const peer = config().peers.find((p) => p.name === peerName);
  if (!peer) return { code: 404, body: { error: 'onbekende installatie' } };
  const act = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
  if (!act || !act.peer) return { code: 403, body: { error: 'actie niet toegestaan voor een gekoppelde installatie' } };
  if (peer.key.length < 24) return { code: 503, body: { error: 'geen sleutel ingesteld voor deze installatie (.env)' } };
  const self = config().self;
  const res = await post(peer, { action, args: args || {} });
  if (!act.silent) {
    core.audit(admin, 'naar:' + peer.name, action, args, String(res.code), ip);
    notify(`[${self}] Noodactie naar ${peer.name}: ${act.label}`, [`${admin} liet de watchdog van ${self} op ${peer.name} uitvoeren: ${act.label}.`, `Argumenten: ${JSON.stringify(args || {})}`, `Uitkomst: ${res.code}`, `Tijd: ${new Date().toISOString()}`]);
  }
  return res;
}
const list = () => config().peers.map((p) => ({ name: p.name, url: p.url, hasKey: p.key.length >= 24, source: p.source }));

// melding als een noodkanaal via federatie erbij komt of verdwijnt (een nieuw herstelkanaal is een beveiligingsgebeurtenis)
function watchLinks() {
  const now = linkFile().peers.map((p) => String(p.name)).sort();
  const seen = core.readJson('peerlink-seen.json', null);
  core.writeJson('peerlink-seen.json', now);
  if (!seen) return;
  const self = config().self;
  for (const n of now.filter((x) => !seen.includes(x))) { core.audit('federatie', 'link', 'noodkanaal-erbij', { peer: n }, '200', ''); notify(`[${self}] Noodkanaal met ${n} ingesteld`, [`Via de federatiekoppeling is een watchdog-noodkanaal met ${n} ingesteld: ${n} kan op deze installatie vaste herstelacties uitvoeren (status, diagnose, logs, herstart, terugzetten, doctor --fix, opruimen).`, `Tijd: ${new Date().toISOString()}`]); }
  for (const n of seen.filter((x) => !now.includes(x))) { core.audit('federatie', 'link', 'noodkanaal-weg', { peer: n }, '200', ''); notify(`[${self}] Noodkanaal met ${n} ingetrokken`, [`Het watchdog-noodkanaal met ${n} is ingetrokken.`, `Tijd: ${new Date().toISOString()}`]); }
}
function start() { try { watchLinks(); } catch { /* best effort */ } setInterval(() => { try { watchLinks(); } catch { /* best effort */ } }, 30000); }
module.exports = { inbound, outbound, outboundExec, list, config, start, sign };
