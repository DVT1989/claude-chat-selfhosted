'use strict';
// claude-chat watchdog: tiny HTTP API with fixed actions only (no shell). Runs as its own compose service,
// independent of backend and nginx, so another Claude instance or a script can diagnose and repair a broken app.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const core = require('./core');
const monitor = require('./monitor');
const web = require('./web');
const { perform } = require('./actions');
const gmail = require('./gmail');

const PORT = +process.env.PORT || 8080;
const KEY = process.env.WATCHDOG_KEY || '';
const P = core.P;
const SERVICES = core.SERVICES;
const { scrub, runDoctor } = core;
if (KEY.length < 24) { console.error('WATCHDOG_KEY ontbreekt of is korter dan 24 tekens; watchdog start niet.'); process.exit(1); }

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

// jobs en doctor staan in core.js (gedeeld met de herstelpagina)
const startJob = (name, args) => core.doctorJob(name, args);
const jobs = core.jobs;

const send = (res, code, body, type) => {
  const isObj = typeof body === 'object';
  res.writeHead(code, { 'Content-Type': type || (isObj ? 'application/json' : 'text/plain; charset=utf-8'), 'Cache-Control': 'no-store' });
  res.end(isObj ? JSON.stringify(body, null, 2) : body);
};
const readBody = (req) => new Promise((resolve) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 10000) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } }); });

const lastGoodFile = () => { try { return fs.readFileSync(path.join(P, 'last-good.json'), 'utf8'); } catch { return null; } };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (p === '/health' && req.method === 'GET') return send(res, 200, { status: 'ok', service: 'claude-chat-watchdog' });
    if (p === '/herstel' || p.startsWith('/herstel/')) { res.writeHead(302, { Location: '/watchdog', 'Cache-Control': 'no-store' }); return res.end(); }
    if (p === '/watchdog' || p.startsWith('/watchdog/')) return await web.handle(req, res, url, p);
    const a = authed(req);
    if (a !== 200) return send(res, a, { error: a === 429 ? 'te veel pogingen' : 'sleutel ongeldig (header x-watchdog-key)' });

    if (req.method === 'GET') {
      if (p === '/peers') return send(res, 200, { self: require('./peers').config().self, peers: require('./peers').list() });
      if (p === '/') return send(res, 200, { endpoints: ['GET /health (zonder sleutel)', 'GET /diagnose[?format=text]', 'GET /logs?service=<naam>&tail=<n>', 'GET /last-good', 'GET /recovery', 'GET /selfupdate-log', 'GET /jobs/<id>', 'POST /restart {"service":"backend"}', 'POST /rollback {"services":["backend"]}', 'POST /doctor-fix', 'POST /cleanup (veilig opruimen)', 'GET /gmail-status', 'POST /gmail-token', 'POST /gmail-clear', 'POST /test-mail', 'Herstelpagina: /watchdog (login met beheerdersaccount)'], services: SERVICES });
      if (p === '/diagnose') {
        const text = url.searchParams.get('format') === 'text';
        const r = await runDoctor(text ? [] : ['--json']);
        return send(res, 200, scrub(r.out || r.err), text ? 'text/plain; charset=utf-8' : 'application/json');
      }
      if (p === '/logs') {
        const svc = url.searchParams.get('service') || '';
        const r = await perform('logs', { service: svc, tail: url.searchParams.get('tail') || '100' }, { who: 'api-key', via: 'api', ip: '', peer: false });
        return r.code === 200 ? send(res, 200, r.body.text) : send(res, r.code, r.body);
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
      else if (p === '/cleanup') r = core.cleanupJob();
      else if (p === '/peer-action') { // actie bij de andere installatie via het noodkanaal (admin-chat: wdpeer); vaste acties uit het register, audit en mail in peers.outbound
        const o = await require('./peers').outbound(String(body.name || ''), String(body.action || ''), body.args, 'admin-chat (api-sleutel)', '');
        return send(res, o.code, o.body);
      }
      else return send(res, 404, { error: 'onbekend pad' });
      if (r.error) return send(res, 409, r);
      return send(res, 202, { job: r.job.id, status: 'running', poll: `GET /jobs/${r.job.id}` });
    }
    return send(res, 405, { error: 'methode niet toegestaan' });
  } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
});
server.listen(PORT, '0.0.0.0', () => console.log(`claude-chat watchdog luistert op ${PORT}`)); // binnen de container; de host-binding staat in docker-compose.yml
web.start();
monitor.start({
  diagnose: core.refreshDiag,
  jobRunning: core.jobRunning,
  restartFailed: () => new Promise((resolve) => {
    const r = startJob('herstarten (bewaking)', ['--restart-failed']);
    if (r.error) return resolve();
    const t = setInterval(() => { if (r.job.status !== 'running') { clearInterval(t); resolve(); } }, 2000);
  }),
});
