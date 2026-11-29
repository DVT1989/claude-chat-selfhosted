'use strict';
// claude-chat watchdog: tiny HTTP API with fixed actions only (no shell). Runs as its own compose service,
// independent of backend and nginx, so another Claude instance or a script can diagnose and repair a broken app.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const monitor = require('./monitor');
const gmail = require('./gmail');
const herstelPage = require('./page');

const PORT = +process.env.PORT || 8080;
const KEY = process.env.WATCHDOG_KEY || '';
const P = process.env.PROJECT_DIR || '/volume1/docker/claude-chat';
const SERVICES = ['nginx', 'frontend', 'backend', 'postgres', 'redis']; // the watchdog never restarts itself
const PIN = process.env.WATCHDOG_PIN || '';
const DOCTOR = path.join(__dirname, 'doctor.js');
if (KEY.length < 24) { console.error('WATCHDOG_KEY ontbreekt of is korter dan 24 tekens; watchdog start niet.'); process.exit(1); }

// ---------- secret scrubbing for everything that leaves this API
function secretValues() {
  const out = [];
  try {
    for (const l of fs.readFileSync(path.join(P, '.env'), 'utf8').split('\n')) {
      const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (m && /KEY|SECRET|PASSWORD|TOKEN|PRIVATE|PASS$/i.test(m[1])) { const v = m[2].replace(/^["']|["']$/g, ''); if (v.length >= 6) out.push(v); }
    }
  } catch { /* ignore */ }
  return out.sort((a, b) => b.length - a.length);
}
function scrub(text) {
  let t = String(text);
  for (const v of secretValues()) t = t.split(v).join('[verborgen]');
  return t
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[verborgen]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[verborgen]')
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, '$1 [verborgen]')
    .replace(/(:\/\/[^:\/\s@]+:)[^@\s]+@/g, '$1[verborgen]@')
    .replace(/((?:pass(?:word|wd)?|secret|token|api[_-]?key|authorization|x-[a-z-]*key|refresh[_-]?token|access[_-]?token)["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, '$1[verborgen]');
}

// ---------- auth with simple rate limit on failures
const fails = new Map();
function authed(req) {
  const ip = req.socket.remoteAddress || '?';
  const f = fails.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - f.t > 60000) { f.n = 0; f.t = Date.now(); }
  if (f.n >= 10) return 429;
  const given = String(req.headers['x-watchdog-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  const a = crypto.createHash('sha256').update(given).digest(); const b = crypto.createHash('sha256').update(KEY).digest();
  if (crypto.timingSafeEqual(a, b)) return 200;
  f.n++; fails.set(ip, f); return 401;
}

// ---------- doctor via child process (does not block the event loop)
function runDoctor(args, timeout = 120000) {
  return new Promise((resolve) => {
    cp.execFile('node', [DOCTOR, ...args], { env: { ...process.env, PROJECT_DIR: P }, timeout, maxBuffer: 16 * 1024 * 1024, cwd: P }, (err, stdout, stderr) => resolve({ code: err ? (err.code || 1) : 0, out: stdout, err: stderr }));
  });
}

// ---------- jobs: one mutating action at a time, output kept for polling
const jobs = new Map(); let current = null;
function startJob(name, args) {
  if (current && current.status === 'running') return { error: `er loopt al een actie: ${current.name} (${current.id})` };
  const id = crypto.randomBytes(4).toString('hex');
  const job = { id, name, status: 'running', started: new Date().toISOString(), output: '', code: null };
  jobs.set(id, job); current = job;
  while (jobs.size > 20) jobs.delete(jobs.keys().next().value);
  const ch = cp.spawn('node', [DOCTOR, ...args], { env: { ...process.env, PROJECT_DIR: P }, cwd: P });
  const add = (d) => { job.output = (job.output + d).slice(-100000); };
  ch.stdout.on('data', add); ch.stderr.on('data', add);
  ch.on('close', (code) => { job.code = code; job.status = code === 0 || code === 1 ? 'done' : 'failed'; job.finished = new Date().toISOString(); });
  ch.on('error', (e) => { add(String(e)); job.status = 'failed'; });
  return { job };
}

const send = (res, code, body, type) => {
  const isObj = typeof body === 'object';
  res.writeHead(code, { 'Content-Type': type || (isObj ? 'application/json' : 'text/plain; charset=utf-8'), 'Cache-Control': 'no-store' });
  res.end(isObj ? JSON.stringify(body, null, 2) : body);
};
const readBody = (req) => new Promise((resolve) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 10000) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } }); });

// ---------- herstelpagina: token (mail) plus pincode voor acties, globale blokkade na 5 foute pincodes
const pinState = { n: 0, until: 0 };
const eq = (x, y) => { const a = crypto.createHash('sha256').update(String(x)).digest(); const b = crypto.createHash('sha256').update(String(y)).digest(); return crypto.timingSafeEqual(a, b); };
function checkPin(given) {
  if (!PIN) return { code: 403, error: 'knoppen uitgeschakeld: WATCHDOG_PIN is niet ingesteld' };
  if (Date.now() < pinState.until) return { code: 429, error: `te veel foute pincodes, probeer over ${Math.ceil((pinState.until - Date.now()) / 60000)} minuten opnieuw` };
  if (eq(given, PIN)) { pinState.n = 0; return { code: 200 }; }
  if (++pinState.n >= 5) { pinState.n = 0; pinState.until = Date.now() + 15 * 60000; return { code: 429, error: 'te veel foute pincodes, geblokkeerd voor 15 minuten' }; }
  return { code: 401, error: `pincode onjuist (nog ${5 - pinState.n} pogingen)` };
}
const tokFails = new Map();
function tokenOk(t, req) {
  const peer = req.socket.remoteAddress || '?'; const priv = /^(::ffff:)?(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$/.test(peer);
  const ip = (priv && String(req.headers['x-real-ip'] || '').slice(0, 64)) || peer; const f = tokFails.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - f.t > 60000) { f.n = 0; f.t = Date.now(); }
  if (f.n >= 20) return false;
  if (monitor.validToken(t)) return true;
  f.n++; tokFails.set(ip, f); return false;
}
async function jsonDiagnose() { const r = await runDoctor(['--json']); try { return JSON.parse(r.out); } catch { return null; } }
function lastGoodInfo() { try { const j = JSON.parse(fs.readFileSync(path.join(P, 'last-good.json'), 'utf8')); return { commit: ((j.git && j.git.commit) || '?').slice(0, 8), at: j.written_at }; } catch { return null; } }
const securityHeaders = { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'", 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' };
const notFound = (res) => { res.writeHead(404, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); res.end('<html>\r\n<head><title>404 Not Found</title></head>\r\n<body>\r\n<center><h1>404 Not Found</h1></center>\r\n</body>\r\n</html>\r\n'); };
async function herstel(req, res, url, p) {
  const sendJ = (c, o) => send(res, c, o);
  if (p === '/herstel' && req.method === 'GET') {
    if (!tokenOk(url.searchParams.get('t') || '', req)) return notFound(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...securityHeaders });
    return res.end(herstelPage(process.env.WATCHDOG_THEME));
  }
  if (p === '/herstel/api/status' && req.method === 'GET') {
    if (!tokenOk(url.searchParams.get('t') || '', req)) return notFound(res);
    const d = await jsonDiagnose(); if (!d) return sendJ(500, { error: 'diagnose mislukt' });
    return sendJ(200, JSON.parse(scrub(JSON.stringify({ ...d, last_good: lastGoodInfo(), pin_enabled: !!PIN, restart_done: !!monitor.load().restartDone }))));
  }
  if (p === '/herstel/api/job' && req.method === 'GET') {
    if (!tokenOk(url.searchParams.get('t') || '', req)) return notFound(res);
    const j = jobs.get(url.searchParams.get('id') || ''); return j ? sendJ(200, { status: j.status, output: scrub(j.output) }) : sendJ(404, { error: 'onbekende job' });
  }
  if (p === '/herstel/api/actie' && req.method === 'POST') {
    const body = await readBody(req);
    if (!tokenOk(body.t, req)) return notFound(res);
    if (!['restart', 'rollback', 'fix'].includes(body.actie)) return sendJ(400, { error: 'onbekende actie' });
    const c = checkPin(body.pin); if (c.code !== 200) return sendJ(c.code, { error: c.error });
    const r = body.actie === 'restart' ? startJob('herstarten (pagina)', ['--restart-failed']) : body.actie === 'fix' ? startJob('doctor --fix', ['--fix']) : startJob('rollback (pagina)', ['--rollback']);
    if (r.error) return sendJ(409, r);
    return sendJ(202, { job: r.job.id });
  }
  return notFound(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (p === '/health' && req.method === 'GET') return send(res, 200, { status: 'ok', service: 'claude-chat-watchdog' });
    if (p === '/herstel' || p.startsWith('/herstel/')) return await herstel(req, res, url, p);
    const a = authed(req);
    if (a !== 200) return send(res, a, { error: a === 429 ? 'te veel pogingen' : 'sleutel ongeldig (header x-watchdog-key)' });

    if (req.method === 'GET') {
      if (p === '/') return send(res, 200, { endpoints: ['GET /health (zonder sleutel)', 'GET /diagnose[?format=text]', 'GET /logs?service=<naam>&tail=<n>', 'GET /last-good', 'GET /recovery', 'GET /selfupdate-log', 'GET /jobs/<id>', 'POST /restart {"service":"backend"}', 'POST /rollback {"services":["backend"]}', 'POST /doctor-fix'], services: SERVICES });
      if (p === '/diagnose') {
        const text = url.searchParams.get('format') === 'text';
        const r = await runDoctor(text ? [] : ['--json']);
        return send(res, 200, scrub(r.out || r.err), text ? 'text/plain; charset=utf-8' : 'application/json');
      }
      if (p === '/logs') {
        const svc = url.searchParams.get('service') || '';
        if (![...SERVICES, 'watchdog'].includes(svc)) return send(res, 400, { error: 'service moet een van deze zijn: ' + [...SERVICES, 'watchdog'].join(', ') });
        const tail = Math.min(Math.max(parseInt(url.searchParams.get('tail') || '100', 10) || 100, 1), 1000);
        const r = cp.spawnSync('docker', ['logs', '--tail', String(tail), '--timestamps', `claude-chat-${svc}-1`], { encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
        return send(res, 200, scrub((r.stdout || '') + (r.stderr || '')).slice(-200000));
      }
      if (p === '/gmail-status') return send(res, 200, gmail.status());
      if (p === '/last-good') { try { return send(res, 200, scrub(fs.readFileSync(path.join(P, 'last-good.json'), 'utf8')), 'application/json'); } catch { return send(res, 404, { error: 'last-good.json bestaat nog niet' }); } }
      if (p === '/recovery') { try { return send(res, 200, fs.readFileSync(path.join(P, 'RECOVERY.md'), 'utf8'), 'text/markdown; charset=utf-8'); } catch { return send(res, 404, { error: 'RECOVERY.md niet gevonden' }); } }
      if (p === '/selfupdate-log') { try { return send(res, 200, scrub(fs.readFileSync(path.join(P, '.selfupdate.log'), 'utf8').split('\n').slice(-200).join('\n'))); } catch { return send(res, 404, { error: 'geen .selfupdate.log' }); } }
      const m = p.match(/^\/jobs\/([0-9a-f]+)$/);
      if (m) { const j = jobs.get(m[1]); return j ? send(res, 200, { ...j, output: scrub(j.output) }) : send(res, 404, { error: 'onbekende job' }); }
      return send(res, 404, { error: 'onbekend pad' });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      let r;
      if (p === '/restart') {
        if (!SERVICES.includes(body.service)) return send(res, 400, { error: 'service moet een van deze zijn: ' + SERVICES.join(', ') });
        r = startJob(`restart ${body.service}`, ['--restart', body.service]);
      } else if (p === '/rollback') {
        const s = Array.isArray(body.services) ? body.services : [];
        if (s.some((x) => !['backend', 'frontend'].includes(x))) return send(res, 400, { error: 'services mogen alleen backend en frontend zijn (zelf gebouwde images)' });
        r = startJob('rollback', ['--rollback', ...s]);
      } else if (p === '/gmail-token') {
        if (typeof body.token !== 'string' || body.token.length < 20) return send(res, 400, { error: 'token ontbreekt' });
        gmail.storeToken(body.token);
        return send(res, 200, gmail.status());
      } else if (p === '/gmail-clear') {
        gmail.clearToken();
        return send(res, 200, gmail.status());
      } else if (p === '/test-mail') {
        const m = monitor.buildMail('test', { host: process.env.HOST_LABEL || 'claude-chat', time: new Date().toISOString(), checks: [] }, null, {});
        const ok = await monitor.sendMail(m.subject, { text: m.text, html: m.html });
        const c = monitor.alertConfig();
        return send(res, ok ? 200 : 503, { sent: ok, transport: c.transport, configured: c.ok, missing: c.ok ? [] : c.missing });
      } else if (p === '/doctor-fix') r = startJob('doctor --fix', ['--fix']);
      else return send(res, 404, { error: 'onbekend pad' });
      if (r.error) return send(res, 409, r);
      return send(res, 202, { job: r.job.id, status: 'running', poll: `GET /jobs/${r.job.id}` });
    }
    return send(res, 405, { error: 'methode niet toegestaan' });
  } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
});
server.listen(PORT, '0.0.0.0', () => console.log(`claude-chat watchdog luistert op ${PORT}`)); // binnen de container; de host-binding staat in docker-compose.yml
monitor.start({
  diagnose: jsonDiagnose,
  jobRunning: () => !!(current && current.status === 'running'),
  restartFailed: () => new Promise((resolve) => {
    const r = startJob('herstarten (bewaking)', ['--restart-failed']);
    if (r.error) return resolve();
    const t = setInterval(() => { if (r.job.status !== 'running') { clearInterval(t); resolve(); } }, 2000);
  }),
});
