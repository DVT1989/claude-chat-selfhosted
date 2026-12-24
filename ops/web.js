'use strict';
// Herstelpagina /watchdog: inloggen met claude-chat-admins (kopie van e-mail en bcrypt-hash in het volume),
// sessiecookie httpOnly/Secure/SameSite=Strict, rate limit op login, elke actie gelogd.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const core = require('./core');
const monitor = require('./monitor');
const peers = require('./peers');
const sso = require('./sso');
const totp = require('./totp');
const rexec = require('./exec');
const { perform } = require('./actions');

const COOKIE = 'wd_s', TTL = 8 * 3600 * 1000;
const HTML = () => fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
const DUMMY = bcrypt.hashSync('niet-een-wachtwoord', 12);
const headers = { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' };
const json = (res, code, body, extra) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers, ...(extra || {}) }); res.end(JSON.stringify(body)); };

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
let sessions = null;
function loadSessions() { if (!sessions) sessions = new Map(Object.entries(core.readJson('sessions.json', {}))); const n = Date.now(); for (const [k, v] of sessions) if (v.exp < n) sessions.delete(k); return sessions; }
const saveSessions = () => core.writeJson('sessions.json', Object.fromEntries(sessions));
function cookieOf(req) { const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([0-9a-f]{64})')); return m ? m[1] : null; }
const setCookie = (v, maxAge) => `${COOKIE}=${v}; HttpOnly; Secure; SameSite=Strict; Path=/watchdog; Max-Age=${maxAge}`;
function session(req) {
  const t = cookieOf(req); if (!t) return { none: true };
  const s = loadSessions().get(sha(t));
  if (!s) return { expired: true };
  if (!core.loadAdmins().some((a) => a.email === s.email)) { sessions.delete(sha(t)); saveSessions(); return { expired: true }; } // niet meer actief of geen admin
  return { email: s.email, token: t, sso: !!s.sso, oid: s.oid, tid: s.tid };
}
function clientIp(req) {
  const peer = req.socket.remoteAddress || '?'; const priv = /^(::ffff:)?(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$/.test(peer);
  return (priv && String(req.headers['x-real-ip'] || '').slice(0, 64)) || peer;
}
const readRaw = (req) => new Promise((resolve) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 20000) req.destroy(); }); req.on('end', () => resolve(d)); req.on('error', () => resolve('')); });
const parse = (raw) => { try { return JSON.parse(raw || '{}'); } catch { return {}; } };
function sameOrigin(req) { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } }

// ---------- rate limit op login: 5 fouten per IP per 15 minuten, 40 totaal
const WIN = 15 * 60000; const loginFails = new Map(); let globalFails = [];
function limited(ip) { const f = (loginFails.get(ip) || []).filter((t) => Date.now() - t < WIN); loginFails.set(ip, f); globalFails = globalFails.filter((t) => Date.now() - t < WIN); return f.length >= 5 || globalFails.length >= 40; }
function failed(ip) { const f = loginFails.get(ip) || []; f.push(Date.now()); loginFails.set(ip, f); globalFails.push(Date.now()); }

// ---------- SSO (alleen voor vrije commando's); cookie wd_o bindt de aanmelding aan deze browser
const SSO_COOKIE = 'wd_o';
const ssoCookie = (v, maxAge) => `${SSO_COOKIE}=${v}; HttpOnly; Secure; SameSite=Lax; Path=/watchdog/api/sso; Max-Age=${maxAge}`;
const ssoBrowser = (req) => { const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + SSO_COOKIE + '=([0-9a-f]{32})')); return m ? m[1] : null; };
function ssoDone(res, err, cookies) { // 200 met JS-redirect: een redirect na de cross-site terugkeer zou de SameSite=Strict-sessiecookie niet meesturen
  const to = '/watchdog' + (err ? '?sso=' + err : '');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers, 'Set-Cookie': cookies });
  res.end(`<!doctype html><meta charset="utf-8"><title>Watchdog</title><noscript><a href="${to}">Verder naar de watchdog</a></noscript><script>location.replace(${JSON.stringify(to)})</script>`);
}
async function ssoCallback(req, res, url, ip) {
  const clear = ssoCookie('', 0);
  const code = url.searchParams.get('code'), state = url.searchParams.get('state');
  if (!code || !state || url.searchParams.get('error') || code.length > 4096 || state.length > 200) return ssoDone(res, 'mislukt', [clear]);
  const r = await sso.finish(code, state, ssoBrowser(req));
  if (!r.email) { core.audit('?', 'login', 'login-sso-mislukt', { reden: r.err }, '401', ip); return ssoDone(res, r.err || 'mislukt', [clear]); }
  const token = crypto.randomBytes(32).toString('hex');
  loadSessions().set(sha(token), { email: r.email, exp: Date.now() + TTL, sso: true, oid: r.oid, tid: r.tid }); saveSessions();
  core.audit(r.email, 'login', 'login-sso', {}, '200', ip);
  return ssoDone(res, '', [setCookie(token, TTL / 1000), clear]);
}
function execInfo(s) {
  const on = rexec.enabled();
  return { on, sso: !!s.sso, ssoAvail: on ? sso.available() : false, canSend: on && !!s.sso && peers.list().length > 0 };
}

// 2FA: geheim zit versleuteld in de database (ENCRYPTION_KEY); een code geldt maar een keer (geen replay)
const totpUsed = new Map();
function checkTotp(admin, code) {
  let secret = admin.totpSec;
  try { secret = sso.decrypt(admin.totpSec, core.readEnvFile().ENCRYPTION_KEY || ''); } catch { /* oud: onversleuteld, zoals de app */ }
  const step = totp.verify(code, secret);
  return step >= 0 && step <= (totpUsed.get(admin.email) ?? -1) ? -1 : step;
}

async function login(req, res, ip) {
  if (limited(ip)) { core.audit('?', 'login', 'login-geblokkeerd', {}, '429', ip); return json(res, 429, { error: 'Te veel pogingen. Probeer het over 15 minuten opnieuw.' }); }
  const b = parse(await readRaw(req)); const email = String(b.email || '').trim().toLowerCase().slice(0, 200), pw = String(b.password || '').slice(0, 200);
  const code = String(b.totp_code || '').trim().slice(0, 20);
  const admin = core.findAdmin(email);
  let ok = false;
  try { ok = await bcrypt.compare(pw, admin ? admin.hash : DUMMY); } catch { ok = false; }
  if (admin && ok && admin.totp) { // 2FA zoals in de app: pas na een goed wachtwoord vragen
    if (!code) return json(res, 401, { requires_totp: true });
    const step = checkTotp(admin, code);
    if (step < 0) { failed(ip); core.audit(email, 'login', 'login-2fa-mislukt', {}, '401', ip); return json(res, 401, { error: 'De code klopt niet. Probeer de nieuwste code uit je authenticator-app.', requires_totp: true }); }
    totpUsed.set(email, step);
  }
  if (admin && ok) {
    const token = crypto.randomBytes(32).toString('hex');
    loadSessions().set(sha(token), { email, exp: Date.now() + TTL }); saveSessions();
    loginFails.delete(ip);
    core.audit(email, 'login', 'login', {}, '200', ip);
    return json(res, 200, { email }, { 'Set-Cookie': setCookie(token, TTL / 1000) });
  }
  if (!admin && email && pw) { // geldig wachtwoord van een gewone gebruiker? Dan "geen beheerder" (alleen als de database werkt)
    const r = core.psql("select password_hash from users where lower(email) = :'e' and is_active", { e: email });
    if (r && r[0] && r[0][0] && /^\$2/.test(r[0][0])) { let good = false; try { good = await bcrypt.compare(pw, r[0][0]); } catch { /* ignore */ } if (good) { core.audit(email, 'login', 'login-geen-beheerder', {}, '403', ip); return json(res, 403, { error: 'Dit account is geen beheerder.' }); } }
  }
  failed(ip); core.audit(email || '?', 'login', 'login-mislukt', {}, '401', ip);
  return json(res, 401, { error: 'E-mailadres of wachtwoord klopt niet.' });
}

// ---------- gecachte statuspayload (docker-aanroepen zijn niet gratis)
let payload = { at: 0, v: null };
async function statusPayload() {
  if (Date.now() - payload.at < 8000 && payload.v) return payload.v;
  if (!core.diagState.diag && !core.diagState.running) core.refreshDiag();
  const snap = core.statusSnapshot();
  const cfg = peers.config();
  const v = {
    status: snap, disk: core.disk(), versions: core.versions(), host: cfg.self, intervalSec: +core.E.MONITOR_INTERVAL_SEC || 300,
    peers: peers.list(), federation: core.readJson('federation.json', null),
    mails: core.tailLines('mails.jsonl', 3).reverse(), mailConfigured: monitor.alertConfig().ok,
  };
  payload = { at: Date.now(), v }; return v;
}

async function handle(req, res, url, p) {
  const ip = clientIp(req);
  if (p === '/watchdog' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); return res.end(HTML()); }
  if (p === '/watchdog/peer' && req.method === 'POST') { const raw = await readRaw(req); const r = await peers.inbound(req.headers, raw, ip); return json(res, r.code, r.body); }
  if (p === '/watchdog/api/sso/info' && req.method === 'GET') return json(res, 200, { available: rexec.enabled() && sso.available() });
  if (p === '/watchdog/api/sso/start' && req.method === 'GET') {
    const b = crypto.randomBytes(16).toString('hex'); const to = sso.start(b);
    if (!to) { res.writeHead(302, { Location: '/watchdog?sso=niet_beschikbaar', ...headers }); return res.end(); }
    res.writeHead(302, { Location: to, 'Set-Cookie': ssoCookie(b, 600), ...headers }); return res.end();
  }
  if (p === '/watchdog/api/sso/callback' && req.method === 'GET') return ssoCallback(req, res, url, ip);
  if (req.method === 'POST' && (!sameOrigin(req) || !String(req.headers['content-type'] || '').startsWith('application/json'))) return json(res, 400, { error: 'ongeldig verzoek' });
  if (p === '/watchdog/api/login' && req.method === 'POST') return login(req, res, ip);
  const s = session(req);
  if (p === '/watchdog/api/me' && req.method === 'GET') return s.email ? json(res, 200, { email: s.email, host: peers.config().self, exec: execInfo(s) }) : json(res, 401, { expired: !!s.expired }, s.expired ? { 'Set-Cookie': setCookie('', 0) } : {});
  if (!s.email) return json(res, 401, { expired: !!s.expired });
  const me = s.email;
  if (p === '/watchdog/api/logout' && req.method === 'POST') { loadSessions().delete(sha(s.token)); saveSessions(); core.audit(me, 'login', 'logout', {}, '200', ip); return json(res, 200, { ok: true }, { 'Set-Cookie': setCookie('', 0) }); }
  if (p === '/watchdog/api/status' && req.method === 'GET') return json(res, 200, { ...(await statusPayload()), exec: execInfo(s) });
  if (p === '/watchdog/api/check' && req.method === 'POST') { core.audit(me, 'ui', 'controleren', {}, '200', ip); core.syncFromDb(); await core.refreshDiag(); payload.at = 0; return json(res, 200, { ...(await statusPayload()), exec: execInfo(s) }); }
  if (p === '/watchdog/api/action' && req.method === 'POST') {
    const b = parse(await readRaw(req)); const r = await perform(String(b.action || ''), b.args, { who: me, via: 'ui', ip, peer: false }); payload.at = 0; return json(res, r.code, r.body);
  }
  if (p === '/watchdog/api/peer' && req.method === 'POST') {
    const b = parse(await readRaw(req)); const r = await peers.outbound(String(b.name || ''), String(b.action || ''), b.args, me, ip); return json(res, r.code, r.body);
  }
  if (p === '/watchdog/api/peer-exec' && req.method === 'POST') {
    const b = parse(await readRaw(req));
    if (b.confirm !== true) return json(res, 400, { error: 'bevestiging ontbreekt' });
    if (!s.sso) return json(res, 403, { error: 'inloggen met Microsoft (SSO) is nodig voor vrije commando\u2019s' });
    const r = await peers.outboundExec(String(b.name || ''), b.command, { email: me, oid: s.oid, tid: s.tid }, ip); return json(res, r.code, r.body);
  }
  return json(res, 404, { error: 'onbekend pad' });
}

function start() {
  core.syncFromDb(); setInterval(core.syncFromDb, 5 * 60000);
  peers.start();
  loadSessions();
}
module.exports = { handle, start };
