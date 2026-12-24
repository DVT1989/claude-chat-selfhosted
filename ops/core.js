'use strict';
// Gedeelde kern van de watchdog: omgeving, geheimen-filter, jobs, doctor, statuscache, audit, sync uit postgres.
// Geen afhankelijkheid van backend of frontend; postgres wordt alleen via docker exec gelezen en mag ontbreken.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const E = process.env;
const P = E.PROJECT_DIR || '/opt/claude-chat';
const DATA = E.WATCHDOG_DATA || '/data';
const DOCTOR = path.join(__dirname, 'doctor.js');
const SERVICES = ['nginx', 'frontend', 'backend', 'postgres', 'redis']; // de watchdog herstart zichzelf nooit
const PG = 'claude-chat-postgres-1';
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

// ---------- bestanden in het volume
const dataFile = (n) => path.join(DATA, n);
function readJson(n, dflt) { try { return JSON.parse(fs.readFileSync(dataFile(n), 'utf8')); } catch { return dflt; } }
function writeJson(n, v) {
  try { fs.mkdirSync(DATA, { recursive: true }); const f = dataFile(n); fs.writeFileSync(f + '.tmp', JSON.stringify(v), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); }
  catch (e) { log('opslaan ' + n + ' mislukt: ' + e.message); }
}
function appendLine(n, obj, keep = 2000) {
  try {
    fs.mkdirSync(DATA, { recursive: true }); const f = dataFile(n);
    fs.appendFileSync(f, JSON.stringify(obj) + '\n', { mode: 0o600 });
    if (fs.statSync(f).size > 2e6) { const l = fs.readFileSync(f, 'utf8').trim().split('\n'); fs.writeFileSync(f, l.slice(-keep).join('\n') + '\n', { mode: 0o600 }); }
  } catch (e) { log('log ' + n + ' mislukt: ' + e.message); }
}
function tailLines(n, count) { try { return fs.readFileSync(dataFile(n), 'utf8').trim().split('\n').slice(-count).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } }

// ---------- geheimen weg uit alles wat de watchdog teruggeeft
function readEnvFile() {
  const out = {};
  try { for (const l of fs.readFileSync(path.join(P, '.env'), 'utf8').split('\n')) { const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/); if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, ''); } } catch { /* ignore */ }
  return out;
}
function secretValues() {
  const out = [];
  for (const [k, v] of Object.entries(readEnvFile())) if (/KEY|SECRET|PASSWORD|TOKEN|PRIVATE|PASS$/i.test(k) && v.length >= 6) out.push(v);
  return out.sort((a, b) => b.length - a.length);
}
function scrub(text) {
  let t = String(text);
  for (const v of secretValues()) t = t.split(v).join('[verborgen]');
  return t
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[verborgen]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[verborgen]')
    .replace(/\$2[aby]\$\d\d\$[A-Za-z0-9./]{53}/g, '[verborgen]')
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, '$1 [verborgen]')
    .replace(/(:\/\/[^:\/\s@]+:)[^@\s]+@/g, '$1[verborgen]@')
    .replace(/((?:pass(?:word|wd)?|secret|token|api[_-]?key|authorization|x-[a-z-]*key|refresh[_-]?token|access[_-]?token)["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, '$1[verborgen]');
}

// ---------- docker en doctor
const docker = (args, timeout = 30000) => cp.spawnSync('docker', args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 });
function runDoctor(args, timeout = 120000) {
  return new Promise((resolve) => cp.execFile('node', [DOCTOR, ...args], { env: { ...E, PROJECT_DIR: P }, timeout, maxBuffer: 16 * 1024 * 1024, cwd: P }, (err, stdout, stderr) => resolve({ code: err ? (err.code || 1) : 0, out: stdout, err: stderr })));
}
// postgres via docker exec; SQL gaat via stdin en waarden via -v (psql quote't ze zelf), nooit via string-plakken
function psql(sql, vars = {}, timeout = 15000) {
  const env = readEnvFile();
  const args = ['exec', '-i', PG, 'psql', '-U', env.POSTGRES_USER || 'claudechat', '-d', env.POSTGRES_DB || 'claudechat', '-At', '-F', '\u001f', '-X', '-v', 'ON_ERROR_STOP=1'];
  for (const [k, v] of Object.entries(vars)) args.push('-v', `${k}=${v}`);
  const r = cp.spawnSync('docker', args, { input: sql, encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 });
  if (r.status !== 0) return null;
  return r.stdout.split('\n').filter(Boolean).map((l) => l.split('\u001f'));
}

// ---------- jobs: een mutatieve actie tegelijk
const jobs = new Map(); let current = null;
function jobRunning() { return !!(current && current.status === 'running'); }
// fn(add) mag een promise geven met exitcode; 0/1 = klaar
function startJob(name, fn) {
  if (jobRunning()) return { error: `er loopt al een actie: ${current.name} (${current.id})` };
  const id = crypto.randomBytes(4).toString('hex');
  const job = { id, name, status: 'running', started: new Date().toISOString(), output: '', code: null };
  jobs.set(id, job); current = job;
  while (jobs.size > 20) jobs.delete(jobs.keys().next().value);
  const add = (d) => { job.output = (job.output + d).slice(-100000); };
  const done = (code) => { job.code = code; job.status = code === 0 || code === 1 ? 'done' : 'failed'; job.finished = new Date().toISOString(); };
  Promise.resolve().then(() => fn(add)).then(done, (e) => { add(String(e && e.message || e)); done(2); });
  return { job };
}
function doctorJob(name, args) {
  return startJob(name, (add) => new Promise((resolve) => {
    const ch = cp.spawn('node', [DOCTOR, ...args], { env: { ...E, PROJECT_DIR: P }, cwd: P });
    ch.stdout.on('data', add); ch.stderr.on('data', add);
    ch.on('close', (c) => resolve(c)); ch.on('error', (e) => { add(String(e)); resolve(2); });
  }));
}
function publicJob(j) { return { id: j.id, name: j.name, status: j.status, started: j.started, finished: j.finished || null, code: j.code, exit: j.exit == null ? null : j.exit, output: scrub(j.output) }; }

// ---------- diagnose-cache en "sinds wanneer"
const diagState = { diag: null, at: 0, running: null };
function refreshDiag() {
  if (diagState.running) return diagState.running;
  diagState.running = runDoctor(['--json']).then((r) => {
    let d = null; try { d = JSON.parse(r.out); } catch { /* ignore */ }
    if (d) { diagState.diag = d; diagState.at = Date.now(); trackSince(d); }
    return d;
  }).finally(() => { diagState.running = null; });
  return diagState.running;
}
const worst = (list) => (list.some((c) => c.status === 'fail') ? 'fail' : list.some((c) => c.status === 'warn') ? 'warn' : 'ok');
function tilesFrom(d) {
  const tiles = [];
  const of = (pred) => d.checks.filter(pred);
  const mk = (key, name, list, okMsg) => {
    if (!list.length) return;
    const st = worst(list); const bad = list.find((c) => c.status === st && st !== 'ok');
    tiles.push({ key, name, status: st, msg: bad ? bad.msg : okMsg || list[0].msg });
  };
  const names = { nginx: 'nginx', backend: 'Backend', frontend: 'Frontend', postgres: 'Postgres', redis: 'Redis' };
  for (const s of SERVICES) mk(s, names[s], of((c) => c.service === s && (c.area === 'container' || c.area === 'keten' || c.area === 'last-good')).concat(of((c) => c.area === 'container' && c.msg.startsWith(s + ':') && !c.service)));
  mk('claude', 'Claude CLI', of((c) => c.area === 'claude'));
  mk('oauth', 'OAuth-tokens', of((c) => c.area === 'oauth'));
  const used = new Set(['container', 'claude', 'oauth']);
  const extra = {};
  for (const c of d.checks) { if (c.status === 'ok') continue; if (used.has(c.area) && !(c.area === 'keten' || c.area === 'last-good')) continue; if (c.service && SERVICES.includes(c.service)) continue; (extra[c.area] = extra[c.area] || []).push(c); }
  for (const [a, l] of Object.entries(extra)) mk('x-' + a, a.charAt(0).toUpperCase() + a.slice(1), l);
  return tiles;
}
function trackSince(d) {
  const st = readJson('status-since.json', {}); const now = new Date().toISOString(); const seen = new Set();
  for (const t of tilesFrom(d)) { seen.add(t.key); if (!st[t.key] || st[t.key].status !== t.status) st[t.key] = { status: t.status, since: now }; }
  for (const k of Object.keys(st)) if (!seen.has(k)) delete st[k];
  writeJson('status-since.json', st);
}
function containerStart(svc) {
  const r = docker(['inspect', '-f', '{{.State.StartedAt}}|{{.State.Running}}', `claude-chat-${svc}-1`], 8000);
  if (r.status !== 0) return null; const [t, run] = r.stdout.trim().split('|'); return run === 'true' ? t : null;
}
function statusSnapshot() {
  const d = diagState.diag; if (!d) return null;
  const since = readJson('status-since.json', {});
  const tiles = tilesFrom(d).map((t) => {
    let s = since[t.key] && since[t.key].since;
    if (t.status === 'ok' && SERVICES.includes(t.key)) s = containerStart(t.key) || s;
    return { ...t, since: s || null, msg: scrub(t.msg) };
  });
  return { host: d.host || E.HOST_LABEL || '', time: d.time, checkedAt: new Date(diagState.at).toISOString(), checking: !!diagState.running, overall: d.overall, tiles, problems: d.problems, proposals: (d.proposals || []).map(scrub) };
}

// ---------- schijf en opruimbaar
function parseSize(s) { const m = String(s || '').trim().match(/^([\d.]+)\s*([kMGT]?)B/i); if (!m) return 0; return parseFloat(m[1]) * ({ '': 1, k: 1e3, m: 1e6, g: 1e9, t: 1e12 }[m[2].toLowerCase()]); }
let cleanCache = { at: 0, v: null };
function cleanable() {
  if (Date.now() - cleanCache.at < 60000 && cleanCache.v) return cleanCache.v;
  let images = 0, imgCount = 0, cache = 0;
  const im = docker(['images', '-q', '--no-trunc', '-f', 'dangling=true', '-f', 'label=com.docker.compose.project=claude-chat'], 20000);
  const ids = new Set(im.status === 0 ? im.stdout.split('\n').filter(Boolean) : []);
  if (ids.size) { // UniqueSize telt gedeelde lagen niet mee: een voorzichtige schatting
    const v = docker(['system', 'df', '-v', '--format', '{{json .Images}}'], 30000);
    if (v.status === 0) { try { for (const i of JSON.parse(v.stdout.trim())) if (ids.has(i.ID)) { images += parseSize(i.UniqueSize); imgCount++; } } catch { /* ignore */ } }
  }
  const df = docker(['system', 'df', '--format', '{{json .}}'], 30000);
  if (df.status === 0) for (const l of df.stdout.split('\n').filter(Boolean)) { try { const j = JSON.parse(l); if (/build cache/i.test(j.Type)) cache = parseSize(String(j.Reclaimable).split(' ')[0]); } catch { /* ignore */ } }
  cleanCache = { at: Date.now(), v: { images, imgCount, cache, total: images + cache } };
  return cleanCache.v;
}
function disk() {
  let total = 0, free = 0;
  try { const s = fs.statfsSync(P); total = s.blocks * s.bsize; free = s.bavail * s.bsize; } catch { return null; }
  const used = total - free; const pct = Math.round((used / (used + free)) * 100);
  return { path: P, pct, totalBytes: total, freeBytes: free, cleanable: cleanable() };
}
function cleanupJob() {
  return startJob('veilig opruimen', async (add) => {
    let freed = 0; let code = 0;
    const steps = [['builder', 'prune', '-f', '--filter', 'until=24h'], ['image', 'prune', '-f', '--filter', 'label=com.docker.compose.project=claude-chat']];
    for (const a of steps) {
      add(`$ docker ${a.join(' ')}\n`);
      const r = await new Promise((res) => cp.execFile('docker', a, { timeout: 300000, maxBuffer: 4e6 }, (e, o, er) => res({ e, o, er })));
      add((r.o || '') + (r.er || '') + '\n'); if (r.e) code = 2;
      const m = String(r.o).match(/Total reclaimed space:\s*(.+)/i); if (m) freed += parseSize(m[1]);
    }
    add(`FREED=${Math.round(freed)}\n`); cleanCache = { at: 0, v: null };
    return code;
  });
}

// ---------- versies: huidige, last-good, vorige (backend en frontend), titels uit deploy_queue (kopie als de DB plat ligt)
function imageMeta(ref) { const r = docker(['image', 'inspect', '-f', '{{.Id}}|{{.Created}}', ref], 8000); if (r.status !== 0) return null; const [id, created] = r.stdout.trim().split('|'); return { id, created }; }
function currentImage(svc) { const r = docker(['inspect', '-f', '{{.Image}}', `claude-chat-${svc}-1`], 8000); if (r.status !== 0) return null; const id = r.stdout.trim(); const c = docker(['image', 'inspect', '-f', '{{.Created}}', id], 8000); return { id, created: c.stdout.trim() }; }
function versions() {
  const built = ['backend', 'frontend']; const titles = readJson('deploy-titles.json', []);
  const g = { huidige: [], 'last-good': [], prev: [] };
  for (const s of built) {
    const cur = currentImage(s); if (cur) g.huidige.push({ s, ...cur });
    for (const t of ['last-good', 'prev']) { const m = imageMeta(`claude-chat-${s}:${t}`); if (m) g[t].push({ s, ...m }); }
  }
  const entries = [];
  for (const [kind, list] of Object.entries(g)) {
    if (!list.length) continue;
    const created = list.map((x) => x.created).sort().pop(); const ids = list.map((x) => x.s + x.id).sort().join(',');
    const ct = Date.parse(created); let title = null, queueId = null;
    let best = Infinity;
    for (const q of titles) {
      if (!q.services.some((s) => list.some((x) => x.s === s))) continue;
      const d = Date.parse(q.created) - ct; if (d >= -120000 && d < 20 * 60000 && d < best) { best = d; title = q.title; queueId = q.id; }
    }
    const e = entries.find((x) => x.ids === ids);
    if (e) e.kinds.push(kind); else entries.push({ ids, kinds: [kind], created, title: title || 'Zonder uitrol-titel', queueId, services: list.map((x) => x.s) });
  }
  const order = { huidige: 0, 'last-good': 1, prev: 2 };
  entries.sort((a, b) => Math.min(...a.kinds.map((k) => order[k])) - Math.min(...b.kinds.map((k) => order[k])));
  let commit = ''; try { commit = ((JSON.parse(fs.readFileSync(path.join(P, 'last-good.json'), 'utf8')).git || {}).commit || '').slice(0, 7); } catch { /* ignore */ }
  return entries.map((e) => ({ kinds: e.kinds, created: e.created, title: e.title, queueId: e.queueId, rollbackTag: e.kinds.includes('huidige') ? null : (e.kinds.includes('last-good') ? 'last-good' : 'prev'), commit: e.kinds.includes('last-good') ? commit : '' }));
}

// ---------- audit: bestand in het volume, plus audit_logs als de DB werkt
function audit(who, via, action, args, result, ip) {
  const rec = { at: new Date().toISOString(), who, via, action, args: args || {}, result: String(result || '').slice(0, 300), ip: ip || '' };
  appendLine('audit.jsonl', rec);
  setImmediate(() => {
    try {
      psql("insert into audit_logs (user_id, action, resource_type, ip_address, metadata) values ((select id from users where lower(email) = lower(:'w') limit 1), :'a', 'watchdog', left(:'ip', 100), :'m'::jsonb)", { w: who, a: 'watchdog.' + action, ip: ip || '', m: JSON.stringify({ via, args: rec.args, result: rec.result }) }, 10000);
    } catch { /* DB mag plat liggen */ }
  });
  return rec;
}

// ---------- kopie uit postgres: admins, uitroltitels, federatie (elke paar minuten)
// totp_secret is versleuteld (ENCRYPTION_KEY), net als in de database
const ADMIN_SQL = "select lower(email), password_hash, coalesce(totp_enabled, false), coalesce(totp_secret, '') from users where role = 'admin' and is_active and password_hash like '$2%'";
const toAdmin = ([email, hash, t, sec]) => ({ email, hash, totp: t === 't', totpSec: sec || '' });
function syncFromDb() {
  const a = psql(ADMIN_SQL);
  if (a && a.length) writeJson('admins.json', { at: new Date().toISOString(), admins: a.map(toAdmin) });
  const q = psql('select id, title, services, created_at from deploy_queue order by id desc limit 60');
  if (q) writeJson('deploy-titles.json', q.map(([id, title, services, created]) => ({ id: +id, title, services: services.replace(/[{}]/g, '').split(','), created: new Date(created).toISOString() })));
  const f = psql("select url, status, last_sync_at from federation_peers where enabled");
  const c = psql("select count(*) from federation_conflicts where status = 'open'");
  if (f) writeJson('federation.json', { at: new Date().toISOString(), peers: f.map(([url, status, last]) => ({ url, status, last: last ? new Date(last).toISOString() : null })), conflicts: c && c[0] ? +c[0][0] : null });
}
const loadAdmins = () => (readJson('admins.json', { admins: [] }).admins || []);
// Beheerder voor de login: de database is leidend (wachtwoord of 2FA net gewijzigd in de app); alleen als die
// niet bereikbaar is de kopie van de laatste sync (de watchdog moet ook werken als postgres plat ligt).
function findAdmin(email) {
  if (!email) return null;
  const r = psql(ADMIN_SQL + " and lower(email) = :'e'", { e: email }, 5000);
  if (r) return r[0] ? toAdmin(r[0]) : null;
  return loadAdmins().find((x) => x.email === email) || null;
}

module.exports = { E, P, DATA, SERVICES, log, readJson, writeJson, appendLine, tailLines, readEnvFile, scrub, docker, runDoctor, psql, startJob, doctorJob, cleanupJob, jobs, jobRunning, publicJob,
  refreshDiag, diagState, statusSnapshot, disk, versions, audit, syncFromDb, loadAdmins, findAdmin };
