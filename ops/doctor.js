#!/usr/bin/env node
// claude-chat doctor: diagnose, last-good manifest, rollback and stepwise repair.
// Runs in a helper container (backend/doctor.sh) or in the watchdog container, so it works when the backend is down.
// Only needs: node, docker CLI (+ compose plugin) and the project dir mounted at the same path as on the host.
'use strict';
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PROJECT = 'claude-chat';
const DOCKER = (process.env.DOCKER_BIN || 'docker').split(/\s+/);
const ORDER = ['postgres', 'redis', 'backend', 'frontend', 'nginx', 'watchdog', 'files']; // files: optioneel, niet in de standaardset (slice 0..5)

function detectDir() {
  if (process.env.PROJECT_DIR) return process.env.PROJECT_DIR;
  for (const d of ['/opt/claude-chat', '/volume1/docker/claude-chat']) if (fs.existsSync(path.join(d, 'docker-compose.yml'))) return d;
  return process.cwd();
}
const P = detectDir();
const MANIFEST = path.join(P, 'last-good.json');

function run(args, o = {}) {
  const r = cp.spawnSync(DOCKER[0], [...DOCKER.slice(1), ...args], {
    encoding: 'utf8', timeout: o.timeout || 30000, cwd: P, input: o.input, env: { ...process.env, ...(o.env || {}) }, maxBuffer: 32 * 1024 * 1024,
  });
  return { ok: r.status === 0, code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || (r.error ? String(r.error.message) : '')).trim() };
}
// Report a failure to the error collector (backend /internal/app-error). Best effort: the backend may be the thing that is down.
function reportApp(message, detail) {
  try {
    const body = JSON.stringify({ source: 'build', where: 'doctor', message, detail: String(detail || '').slice(0, 1500) });
    run(['exec', '-e', `BODY=${body}`, 'claude-chat-backend-1', 'sh', '-c',
      'curl -s -m 5 -X POST -H "x-internal-key: $INTERNAL_API_KEY" -H "Content-Type: application/json" -d "$BODY" http://127.0.0.1:4000/internal/app-error'], { timeout: 10000 });
  } catch { /* ignore */ }
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const now = () => new Date().toISOString();
let QUIET = false;
function log(m) { if (!QUIET) console.log(`${new Date().toTimeString().slice(0, 8)} ${m}`); }

function readEnv() {
  const env = {};
  try {
    for (const l of fs.readFileSync(path.join(P, '.env'), 'utf8').split('\n')) {
      const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env */ }
  return env;
}

function composeConfig() {
  const r = run(['compose', 'config', '--format', 'json'], { timeout: 30000 });
  if (!r.ok) return { error: r.err.split('\n').slice(-2).join(' '), services: {} };
  try { return { services: JSON.parse(r.out).services || {} }; } catch (e) { return { error: 'compose config onleesbaar', services: {} }; }
}

function readManifest() { try { return JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch { return null; } }

function expectedServices(cfg, lg) {
  const set = new Set([...Object.keys(cfg.services), ...Object.keys((lg && lg.services) || {})]);
  const arr = [...set];
  return arr.sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99));
}

function containerName(svc) {
  const r = run(['ps', '-a', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', `label=com.docker.compose.service=${svc}`, '--format', '{{.Names}}']);
  // helper containers started from the backend image inherit its compose labels, so match on the real name too
  return r.out.split('\n').map((x) => x.trim()).find((x) => new RegExp(`^${PROJECT}-${svc}-\\d+$`).test(x)) || `${PROJECT}-${svc}-1`;
}

function inspectContainer(svc) {
  const name = containerName(svc);
  const r = run(['inspect', name]);
  if (!r.ok) return { svc, name, exists: false };
  const j = JSON.parse(r.out)[0];
  return {
    svc, name, exists: true, state: j.State.Status, health: j.State.Health ? j.State.Health.Status : 'none',
    restarts: j.RestartCount, startedAt: j.State.StartedAt, exitCode: j.State.ExitCode, oom: !!j.State.OOMKilled,
    imageId: j.Image, imageRef: j.Config.Image, healthcheck: j.Config.Healthcheck ? j.Config.Healthcheck.Test : null,
    restartPolicy: j.HostConfig.RestartPolicy && j.HostConfig.RestartPolicy.Name,
  };
}

function imageInfo(ref) {
  const r = run(['image', 'inspect', ref, '--format', '{{.Id}}|{{json .RepoDigests}}']);
  if (!r.ok) return null;
  const i = r.out.indexOf('|');
  let digests = []; try { digests = JSON.parse(r.out.slice(i + 1)) || []; } catch { /* none */ }
  return { id: r.out.slice(0, i), digests };
}
const repoOf = (ref) => (ref.lastIndexOf(':') > ref.lastIndexOf('/') ? ref.slice(0, ref.lastIndexOf(':')) : ref);
const tagOf = (ref) => (ref.lastIndexOf(':') > ref.lastIndexOf('/') ? ref.slice(ref.lastIndexOf(':') + 1) : 'latest');

function isHealthy(c) { return c.exists && c.state === 'running' && (c.health === 'healthy' || c.health === 'none'); }

function waitHealthy(svcs, seconds) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const bad = svcs.filter((s) => !isHealthy(inspectContainer(s)));
    if (!bad.length) return { ok: true, bad: [] };
    if (Date.now() > end) return { ok: false, bad };
    sleep(3000);
  }
}

function diagImage() {
  if (process.env.DOCTOR_IMAGE) return process.env.DOCTOR_IMAGE;
  for (const r of ['claude-chat-backend:last-good', 'claude-chat-backend:latest']) if (imageInfo(r)) return r;
  return 'claude-chat-backend:latest';
}

const TOKEN_SCRIPT = `
const fs=require('fs'),p=require('path');const out=[];
function add(h,slot,f){try{const j=JSON.parse(fs.readFileSync(f,'utf8'));const o=j.oauthAccount||{};out.push({home:h,slot,login:!!o.accessToken,expiresAt:o.expiresAt||0,refresh:!!o.refreshToken})}catch{}}
for(const h of fs.readdirSync('/claude-homes')){if(!h.startsWith('user-'))continue;const d=p.join('/claude-homes',h);add(h.slice(0,13),0,p.join(d,'.claude.json'));
try{for(const s of fs.readdirSync(p.join(d,'.accounts')))add(h.slice(0,13),s,p.join(d,'.accounts',s,'.claude.json'))}catch{}}
console.log(JSON.stringify(out));`;

// ---------------------------------------------------------------- diagnose
function diagnose(opts = {}) {
  const checks = [];
  const add = (area, status, msg, extra = {}) => checks.push({ area, status, msg, ...extra });
  const env = readEnv();
  const cfg = composeConfig();
  if (cfg.error) add('compose', 'warn', `docker compose config mislukt: ${cfg.error}`);
  const lg = readManifest();
  const svcs = expectedServices(cfg, lg);
  if (!svcs.length) svcs.push(...ORDER.slice(0, 5));
  const C = {};
  for (const s of svcs) C[s] = inspectContainer(s);

  // containers
  for (const s of svcs) {
    const c = C[s];
    if (!c.exists) { add('container', 'fail', `${s}: container bestaat niet`, { service: s }); continue; }
    if (c.state !== 'running') { add('container', 'fail', `${s}: ${c.state} (exit ${c.exitCode}${c.oom ? ', OOM' : ''})`, { service: s }); continue; }
    if (c.health === 'unhealthy') { add('container', 'fail', `${s}: unhealthy`, { service: s }); continue; }
    if (c.health === 'starting') { add('container', 'warn', `${s}: health nog starting`, { service: s }); continue; }
    if (c.restarts >= 5) add('container', 'warn', `${s}: ${c.restarts} herstarts door Docker`, { service: s });
    else add('container', 'ok', `${s}: running, health ${c.health}`, { service: s });
  }

  // keten nginx -> frontend/backend -> postgres/redis
  const up = (s) => C[s] && isHealthy(C[s]);
  const chain = (label, src, dst, args, test) => {
    if (!C[src] || C[src].state !== 'running') { add('keten', 'warn', `${label}: overgeslagen, ${src} draait niet`); return; }
    const r = run(['exec', ...(args.env || []), C[src].name, ...args.cmd], { timeout: 20000 });
    const good = r.ok && test(r.out);
    // blame the target; if the target looks fine the source (stale connection or DNS) gets restarted instead
    const blame = up(dst) ? src : dst;
    add('keten', good ? 'ok' : 'fail', good ? `${label}: ok` : `${label}: mislukt (${(r.err || r.out || 'geen antwoord').slice(0, 120)})`, good ? {} : { service: blame });
  };
  const pgu = env.POSTGRES_USER || 'claudechat'; const pgd = env.POSTGRES_DB || 'claudechat';
  chain('nginx zelf (/health)', 'nginx', 'nginx', { cmd: ['wget', '-qO-', 'http://127.0.0.1/health'] }, (o) => o.includes('ok'));
  chain('nginx naar backend', 'nginx', 'backend', { cmd: ['wget', '-qO-', 'http://backend:4000/health'] }, (o) => o.includes('"ok"'));
  chain('nginx naar frontend', 'nginx', 'frontend', { cmd: ['wget', '-qO-', 'http://frontend:3000/api/health'] }, (o) => o.length > 0);
  chain('postgres accepteert verbindingen', 'postgres', 'postgres', { cmd: ['psql', '-U', pgu, '-d', pgd, '-Atc', 'select 1'] }, (o) => o === '1');
  chain('redis antwoordt', 'redis', 'redis', { cmd: ['redis-cli', 'ping'], env: ['-e', `REDISCLI_AUTH=${env.REDIS_PASSWORD || ''}`] }, (o) => o.includes('PONG'));
  if (C.backend && C.backend.state === 'running') {
    const r = run(['exec', C.backend.name, 'node', '-e', `const n=require('net');const t=(h,p)=>new Promise(r=>{const s=n.connect(p,h,()=>{s.end();r(1)});s.on('error',()=>r(0));s.setTimeout(4000,()=>{s.destroy();r(0)})});Promise.all([t('postgres',5432),t('redis',6379)]).then(a=>console.log(a.join(',')))`], { timeout: 20000 });
    const [pg, rd] = r.out.split(',');
    add('keten', pg === '1' ? 'ok' : 'fail', `backend naar postgres (netwerk): ${pg === '1' ? 'ok' : 'mislukt'}`, pg === '1' ? {} : { service: up('postgres') ? 'backend' : 'postgres' });
    add('keten', rd === '1' ? 'ok' : 'fail', `backend naar redis (netwerk): ${rd === '1' ? 'ok' : 'mislukt'}`, rd === '1' ? {} : { service: up('redis') ? 'backend' : 'redis' });
  }

  // schijf
  const df = run(['run', '--rm', '--no-healthcheck', '-v', `${P}:/p:ro`, '--entrypoint', 'df', diagImage(), '-Pk', '/p'], { timeout: 60000 });
  let dfl = df.ok ? df.out.split('\n')[1] : null;
  if (!dfl) { const l = cp.spawnSync('df', ['-Pk', P], { encoding: 'utf8' }).stdout; dfl = (l || '').split('\n')[1]; }
  if (dfl) {
    const f = dfl.trim().split(/\s+/); const pct = parseInt(f[4], 10); const freeGb = (parseInt(f[3], 10) / 1048576).toFixed(1);
    add('schijf', pct >= 95 ? 'fail' : pct >= 85 ? 'warn' : 'ok', `projectschijf ${pct}% vol, ${freeGb} GB vrij`);
  } else add('schijf', 'warn', 'schijfruimte niet te lezen');
  try {
    const dirs = fs.readdirSync(path.join(P, 'backups')).filter((d) => !d.startsWith('.')).sort();
    const last = dirs.filter((d) => /^\d{4}-\d\d-\d\d/.test(d)).pop();
    if (last) { const age = (Date.now() - fs.statSync(path.join(P, 'backups', last)).mtimeMs) / 3600000; add('backup', age > 48 ? 'warn' : 'ok', `nieuwste back-up ${last} (${Math.round(age)} uur oud)`); }
    else add('backup', 'warn', 'geen back-ups gevonden in backups/');
  } catch { add('backup', 'warn', 'backups/ niet leesbaar'); }

  // Claude Code CLI en OAuth
  const be = C.backend; const img = (be && be.imageRef) || diagImage();
  const viaExec = be && be.state === 'running';
  const cli = viaExec ? run(['exec', be.name, 'claude', '--version'], { timeout: 40000 }) : run(['run', '--rm', '--no-healthcheck', '--entrypoint', 'claude', diagImage(), '--version'], { timeout: 90000 });
  add('claude', cli.ok ? 'ok' : 'fail', cli.ok ? `Claude Code CLI start: ${cli.out.split('\n')[0]}${viaExec ? '' : ' (via hulpcontainer, backend draait niet)'}` : `Claude Code CLI start niet: ${(cli.err || cli.out).slice(0, 150)}`);
  const tk = viaExec ? run(['exec', be.name, 'node', '-e', TOKEN_SCRIPT], { timeout: 30000 })
    : run(['run', '--rm', '--no-healthcheck', '-v', `${PROJECT}_home_data:/claude-homes:ro`, '--entrypoint', 'node', diagImage(), '-e', TOKEN_SCRIPT], { timeout: 90000 });
  let accounts = null;
  try { accounts = JSON.parse(tk.out); } catch { /* ignore */ }
  if (!accounts) add('oauth', 'warn', `OAuth-tokens niet te lezen: ${(tk.err || tk.out).slice(0, 100)}`);
  else {
    const t = Date.now();
    const logged = accounts.filter((a) => a.login);
    const usable = logged.filter((a) => a.expiresAt > t || a.refresh);
    const valid = logged.filter((a) => a.expiresAt > t).length;
    const bad = logged.length - usable.length;
    const st = !usable.length ? 'fail' : bad ? 'warn' : 'ok';
    add('oauth', st, `${usable.length} van ${accounts.length} Claude-accounts bruikbaar (${valid} met geldig access-token, ${usable.length - valid} vernieuwen automatisch)${bad ? `, ${bad} verlopen zonder refresh-token` : ''}`);
  }

  // selfupdate.log
  try {
    const f = path.join(P, '.selfupdate.log'); const txt = fs.readFileSync(f, 'utf8'); const lines = txt.split('\n');
    const exits = lines.filter((l) => /^exit \d+/.test(l)); const lastExit = exits.length ? exits[exits.length - 1] : '';
    const age = Math.round((Date.now() - fs.statSync(f).mtimeMs) / 3600000);
    const failed = /build mislukt/.test(lines.slice(-12).join('\n'));
    const errs = lines.filter((l) => /\berror\b|ERR!|failed|mislukt/i.test(l)).slice(-3);
    const st = failed || (lastExit && !/^exit 0/.test(lastExit)) ? 'warn' : 'ok';
    add('selfupdate', st, `laatste selfupdate ${age} uur geleden: ${failed ? 'build mislukt (niets herstart)' : lastExit || 'bezig of onbekend'}${errs.length ? ` | ${errs.join(' / ').slice(0, 200)}` : ''}`);
  } catch { add('selfupdate', 'ok', 'geen .selfupdate.log (nog geen selfupdate gedaan)'); }

  // verschil met last-good
  let schema = null;
  if (!opts.skipDiff) {
    if (!lg) add('last-good', 'warn', 'last-good.json ontbreekt: nog geen geslaagde selfupdate sinds invoering. Draai: selfupdate frontend (of doctor --write-last-good)');
    else {
      const age = Math.round((Date.now() - Date.parse(lg.written_at)) / 3600000);
      add('last-good', 'ok', `last-good van ${lg.written_at} (${age} uur oud, commit ${(lg.git && lg.git.commit || '?').slice(0, 8)})`);
      const g = readGit();
      if (g.commit && lg.git && g.commit !== lg.git.commit) {
        const same = codeSameAsCommit(lg.git.commit); // true: gelijk, false: verschil, null: niet te bepalen
        if (same === true) add('last-good', 'ok', `git-commit is veranderd sinds last-good (${lg.git.commit.slice(0, 8)} naar ${g.commit.slice(0, 8)}), maar de code is gelijk`);
        else add('last-good', 'warn', `${same === false ? 'code' : 'git-commit'} is veranderd sinds last-good (${lg.git.commit.slice(0, 8)} naar ${g.commit.slice(0, 8)})${same === null ? ' (inhoud niet te vergelijken)' : ''}; normaal bij nieuw ontwikkelwerk, controleer of dit bedoeld is`);
      }
      for (const [s, m] of Object.entries(lg.services || {})) {
        const c = C[s];
        if (!c || !c.exists) continue;
        if (m.image_id && c.imageId !== m.image_id) add('last-good', 'warn', `${s}: draait ander image dan last-good${m.built ? ' (herstel met doctor --fix of selfupdate --rollback)' : ''}`, m.built ? { service: s, drift: true } : { service: s, drift: true });
      }
      const envNow = readEnv();
      const missing = (lg.env_keys || []).filter((k) => k.set && !envNow[k.name]).map((k) => k.name);
      const extra = Object.keys(envNow).filter((k) => !(lg.env_keys || []).some((x) => x.name === k));
      if (missing.length) add('last-good', 'fail', `.env mist ingevulde sleutels uit last-good: ${missing.join(', ')}`);
      if (extra.length) add('last-good', 'ok', `.env heeft nieuwe sleutels sinds last-good: ${extra.join(', ')}`);
      schema = readSchema(env, C);
      if (schema && lg.schema) {
        const gone = Object.keys(lg.schema.tables).filter((t) => !(t in schema.tables));
        const added = Object.keys(schema.tables).filter((t) => !(t in lg.schema.tables));
        const shrunk = Object.keys(lg.schema.tables).filter((t) => t in schema.tables && schema.tables[t] < lg.schema.tables[t]);
        if (gone.length) add('schema', 'fail', `tabellen weg sinds last-good: ${gone.join(', ')}`);
        if (shrunk.length) add('schema', 'warn', `kolommen verdwenen in: ${shrunk.join(', ')}`);
        if (!gone.length && !shrunk.length) add('schema', 'ok', `schema bevat alle ${Object.keys(lg.schema.tables).length} tabellen van last-good${added.length ? `, nieuw: ${added.join(', ')}` : ''}`);
      }
    }
  }
  // meldingen (watchdog-mail)
  if (env.ALERT_ENABLED !== '0') {
    const graph = String(env.WATCHDOG_MAIL_TRANSPORT || 'gmail').toLowerCase() === 'graph';
    const miss = (graph ? ['ALERT_TENANT_ID', 'ALERT_CLIENT_ID', 'ALERT_CLIENT_SECRET', 'ALERT_FROM', 'ALERT_TO'] : ['GOOGLE_MAIL_CLIENT_ID', 'GOOGLE_MAIL_CLIENT_SECRET', 'WATCHDOG_MAIL_TO']).filter((k) => !env[k]);
    if (graph && !env.RECOVERY_BASE_URL && !env.APP_URL) miss.push('APP_URL of RECOVERY_BASE_URL');
    if (miss.length) add('meldingen', 'warn', `watchdog kan geen mail sturen: .env mist ${miss.join(', ')}`);
    else add('meldingen', 'ok', 'mailmeldingen geconfigureerd');
  }
  const rank = { ok: 0, warn: 1, fail: 2 };
  const overall = checks.reduce((m, c) => (rank[c.status] > rank[m] ? c.status : m), 'ok');
  const problems = [...new Set(checks.filter((c) => c.status === 'fail' && c.service).map((c) => c.service))];
  const proposals = [];
  if (problems.includes('postgres')) {
    let newest = ''; try { newest = fs.readdirSync(path.join(P, 'backups')).filter((d) => /^\d{4}-\d\d-\d\d/.test(d)).sort().pop() || ''; } catch { /* none */ }
    proposals.push(`Database blijft stuk na herstart: terugzetten uit backups/${newest || '<datum>'} is een handmatige keuze (skill claude-chat-backups, RECOVERY.md stap 5). Wordt nooit automatisch gedaan.`);
  }
  return {
    time: now(), project_dir: P, host: env.HOST_LABEL || '', overall, checks, problems, proposals,
    services: svcs.map((s) => { const c = C[s]; return { service: s, container: c.name, exists: c.exists, state: c.state, health: c.health, restarts: c.restarts, image: c.imageId && c.imageId.slice(7, 19) }; }),
    _containers: C, _cfg: cfg, _schema: schema,
  };
}

function readSchema(env, C) {
  if (!C.postgres || C.postgres.state !== 'running') return null;
  const r = run(['exec', C.postgres.name, 'psql', '-U', env.POSTGRES_USER || 'claudechat', '-d', env.POSTGRES_DB || 'claudechat', '-Atc',
    "select table_name||':'||count(*) from information_schema.columns where table_schema='public' group by table_name order by 1"]);
  if (!r.ok) return null;
  const tables = {};
  for (const l of r.out.split('\n')) { const [t, n] = l.split(':'); if (t) tables[t] = +n; }
  let migrations = 0; try { migrations = fs.readdirSync(path.join(P, 'database', 'migrations')).length; } catch { /* none */ }
  return { tables, migration_files: migrations, hash: crypto.createHash('sha256').update(JSON.stringify(tables)).digest('hex').slice(0, 16) };
}

// Vergelijkt de inhoud van de gebouwde mappen met een eerdere commit (niet de commit zelf): alleen committen na een uitrol is geen verschil.
function codeSameAsCommit(commit) {
  const paths = ['backend', 'frontend', 'nginx', 'database', 'services', 'public-overlay', 'shared-skills', 'docker-compose.yml'].filter((x) => fs.existsSync(path.join(P, x)));
  try {
    const r = cp.spawnSync('git', ['-c', 'safe.directory=*', '-C', P, 'diff', '--quiet', commit, '--', ...paths], { timeout: 20000 });
    if (r.error) return null;
    return r.status === 0 ? true : r.status === 1 ? false : null;
  } catch { return null; }
}

function readGit() {
  try {
    const head = fs.readFileSync(path.join(P, '.git', 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref:')) return { commit: head, branch: '(detached)' };
    const ref = head.slice(5).trim(); let commit = '';
    try { commit = fs.readFileSync(path.join(P, '.git', ref), 'utf8').trim(); } catch {
      const pr = fs.readFileSync(path.join(P, '.git', 'packed-refs'), 'utf8').split('\n').find((l) => l.endsWith(' ' + ref));
      commit = pr ? pr.split(' ')[0] : '';
    }
    return { commit, branch: ref.replace('refs/heads/', '') };
  } catch { return { commit: '', branch: '' }; }
}

// ---------------------------------------------------------------- output
function strip(r) { const { _containers, _cfg, _schema, ...rest } = r; return rest; }
function toText(r) {
  const tag = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL' };
  const out = [`claude-chat doctor ${r.time}  (${r.project_dir}${r.host ? ', ' + r.host : ''})`, `Uitkomst: ${r.overall.toUpperCase()}`, ''];
  for (const c of r.checks) out.push(`[${tag[c.status]}] ${c.area}: ${c.msg}`);
  if (r.proposals.length) { out.push('', 'Voorstellen (niet automatisch):'); r.proposals.forEach((p) => out.push(' - ' + p)); }
  if (r.overall !== 'ok') out.push('', r.problems.length ? 'Herstel: doctor --fix  (herstart eerst, daarna rollback naar last-good)' : 'Geen service-problemen om automatisch te herstellen; zie meldingen hierboven.');
  return out.join('\n');
}

// ---------------------------------------------------------------- last-good
function writeLastGood(waitSec) {
  const cfg = composeConfig();
  const lgOld = readManifest();
  const svcs = expectedServices(cfg, null);
  const w = waitHealthy(svcs, waitSec);
  if (!w.ok) { log(`last-good NIET bijgewerkt: niet gezond na ${waitSec}s: ${w.bad.join(', ')}`); return 1; }
  const rep = diagnose({ skipDiff: true });
  const bad = rep.checks.filter((c) => c.status === 'fail' && (c.area === 'container' || c.area === 'keten'));
  if (bad.length) { log('last-good NIET bijgewerkt: ' + bad.map((b) => b.msg).join('; ')); return 1; }
  const env = readEnv(); const C = rep._containers; const services = {};
  for (const s of svcs) {
    const c = C[s]; const built = !!(cfg.services[s] && cfg.services[s].build);
    const info = imageInfo(c.imageId) || { digests: [] };
    const m = { container: c.name, image_ref: c.imageRef, image_id: c.imageId, repo_digests: info.digests, built, expected: c.health === 'none' ? 'running' : 'healthy', healthcheck: c.healthcheck, restart_policy: c.restartPolicy };
    if (built) {
      const repo = repoOf(c.imageRef); const lg = `${repo}:last-good`; const prev = `${repo}:prev`;
      const cur = imageInfo(lg);
      if (cur && cur.id !== c.imageId) run(['tag', cur.id, prev]);
      run(['tag', c.imageId, lg]);
      m.tags = { 'last-good': lg, prev: imageInfo(prev) ? prev : null };
    }
    services[s] = m;
  }
  const published = Object.entries(cfg.services).flatMap(([s, v]) => (v.ports || []).map((p) => `${s}: host ${p.published} -> ${p.target}`));
  const manifest = {
    version: 1, written_at: now(), project_dir: P, host: env.HOST_LABEL || '', git: readGit(), services,
    health_urls: {
      public: `http://localhost:${env.APP_PORT || 15980}/health (nginx, via host-poort)`, via_nginx_api: 'http://nginx/api/health', backend: 'http://backend:4000/health',
      frontend: 'http://frontend:3000/api/health', postgres: 'pg_isready -U <POSTGRES_USER> -d <POSTGRES_DB>', redis: 'redis-cli ping (REDISCLI_AUTH=REDIS_PASSWORD)',
    },
    published_ports: published,
    env_keys: Object.keys(env).map((k) => ({ name: k, set: env[k] !== '' })),
    schema: rep._schema || readSchema(env, C),
  };
  if (lgOld) { try { fs.copyFileSync(MANIFEST, MANIFEST.replace('.json', '.prev.json')); } catch { /* ignore */ } }
  const tmp = MANIFEST + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n'); fs.renameSync(tmp, MANIFEST);
  log(`last-good bijgewerkt: commit ${(manifest.git.commit || '?').slice(0, 8)}, ${Object.keys(services).length} services, images getagd :last-good`);
  return 0;
}

// ---------------------------------------------------------------- herstel
function upService(svc) {
  const r = run(['compose', 'up', '-d', '--no-deps', '--no-build', svc], { timeout: 180000 });
  if (!r.ok) log(`  compose up ${svc} mislukt: ${r.err.split('\n').slice(-2).join(' ')}`);
  return r.ok;
}
function restart(svc) {
  const c = inspectContainer(svc);
  log(`${svc}: ${c.exists ? 'herstarten' : 'aanmaken (container ontbrak)'}`);
  if (c.exists) { const r = run(['restart', c.name], { timeout: 120000 }); if (!r.ok) { log(`  restart mislukt: ${r.err}`); return false; } } else if (!upService(svc)) return false;
  const w = waitHealthy([svc], svc === 'frontend' || svc === 'backend' ? 150 : 90);
  log(`${svc}: ${w.ok ? 'gezond' : 'nog niet gezond'}`);
  return w.ok;
}
function rollback(only, tag = 'last-good') {
  const lg = readManifest(); const cfg = composeConfig();
  const built = Object.keys(cfg.services).filter((s) => cfg.services[s].build);
  let targets = (only && only.length ? only : built).filter((s) => built.includes(s));
  const todo = [];
  for (const s of targets) {
    const c = inspectContainer(s);
    const ref = (c.exists && c.imageRef) || (lg && lg.services[s] && lg.services[s].image_ref) || `${PROJECT}-${s}`;
    const repo = repoOf(ref); const lgImg = imageInfo(`${repo}:${tag}`);
    if (!lgImg) { log(`${s}: geen ${repo}:${tag}, overgeslagen`); continue; }
    if (c.exists && c.imageId === lgImg.id && c.state === 'running') { log(`${s}: draait al op ${tag}`); continue; }
    const cur = imageInfo(`${repo}:${tagOf(ref)}`);
    if (cur && cur.id !== lgImg.id) run(['tag', cur.id, `${repo}:failed`]);
    run(['tag', lgImg.id, `${repo}:${tagOf(ref)}`]);
    log(`${s}: ${repo}:${tagOf(ref)} wijst nu naar ${tag} (${lgImg.id.slice(7, 19)}); de mislukte versie staat als ${repo}:failed`);
    todo.push(s);
  }
  if (!todo.length) { log('rollback: niets te doen'); return true; }
  log(`rollback: ${todo.join(', ')} opnieuw aanmaken met ${tag}-image`);
  const r = run(['compose', 'up', '-d', '--no-deps', '--no-build', ...todo], { timeout: 240000 });
  if (!r.ok) { log('compose up mislukt: ' + r.err.split('\n').slice(-3).join(' ')); return false; }
  const w = waitHealthy(todo, 180);
  log(w.ok ? 'rollback geslaagd, services gezond' : `rollback uitgevoerd maar nog niet gezond: ${w.bad.join(', ')}`);
  reportApp(w.ok ? `doctor: rollback naar ${tag} voor ${todo.join(', ')}` : `doctor: rollback naar ${tag} voor ${todo.join(', ')} niet gezond`, w.ok ? '' : w.bad.join(', '));
  return w.ok;
}

function fix() {
  const self = process.env.WATCHDOG_SELF === '1' ? 'watchdog' : null;
  const problemSet = (r) => r.problems.filter((s) => s !== self).sort((x, y) => (ORDER.indexOf(x) + 1 || 99) - (ORDER.indexOf(y) + 1 || 99));
  let r = diagnose();
  log(`Diagnose: ${r.overall}`);
  let probs = problemSet(r);
  if (!probs.length) {
    const warnSvc = r.checks.filter((c) => c.status === 'warn' && c.service && c.area === 'container' && c.service !== self).map((c) => c.service);
    if (warnSvc.length) { log(`Alleen waarschuwingen (${warnSvc.join(', ')}); niets herstarten, probeer later opnieuw.`); }
    else log('Geen failende services: niets te herstellen.');
    return finish(r);
  }
  log(`Stap 1: herstarten van ${probs.join(', ')}`);
  for (const s of probs) restart(s);
  r = diagnose(); probs = problemSet(r);
  if (!probs.length) { log('Hersteld door herstart.'); return finish(r); }
  const built = Object.keys(r._cfg.services).filter((s) => r._cfg.services[s].build);
  const rb = probs.filter((s) => built.includes(s));
  log(`Nog stuk na herstart: ${probs.join(', ')}`);
  reportApp(`doctor: ${probs.join(', ')} blijft stuk na herstart`, '');
  if (rb.length) {
    log(`Stap 2: rollback naar last-good voor ${rb.join(', ')}`);
    rollback(rb);
    r = diagnose(); probs = problemSet(r);
  } else log('Stap 2: niets terug te draaien (alleen standaard-images: postgres, redis, nginx).');
  if (probs.length) log(`Blijft stuk: ${probs.join(', ')}. Geen verdere automatische stappen.`);
  return finish(r);
}
// Herstart alleen services die falen (volgorde postgres, redis, backend, frontend, nginx); geen rollback.
function restartFailed() {
  const self = process.env.WATCHDOG_SELF === '1' ? 'watchdog' : null;
  let r = diagnose();
  const probs = r.problems.filter((s) => s !== self).sort((x, y) => (ORDER.indexOf(x) + 1 || 99) - (ORDER.indexOf(y) + 1 || 99));
  if (!probs.length) { log('Geen failende services: niets te herstarten.'); return finish(r); }
  log(`Herstarten van ${probs.join(', ')}`);
  for (const s of probs) restart(s);
  r = diagnose();
  return finish(r);
}
function finish(r) {
  console.log('\n' + toText(strip(r)));
  return r.overall === 'fail' ? 2 : r.overall === 'warn' ? 1 : 0;
}

module.exports = { diagnose, toText, strip, rollback, restart, fix, writeLastGood, readManifest, run, readEnv, P, ORDER, setQuiet: (q) => { QUIET = q; } };

// ---------------------------------------------------------------- CLI
if (require.main === module) {
  const a = process.argv.slice(2);
  const has = (f) => a.includes(f);
  if (has('--help') || has('-h')) {
    console.log('doctor [--json]                     diagnose\ndoctor --restart-failed             herstart alleen failende services (geen rollback)\ndoctor --fix                        herstart stuk services, daarna rollback naar last-good\ndoctor --rollback [service...]      zet last-good images terug\ndoctor --restart <service>          herstart een service en wacht op health\ndoctor --write-last-good [--wait N] schrijf last-good.json en tag images (na groene healthchecks)\ndoctor --log                        uitvoer van de laatste --fix/--rollback');
    process.exit(0);
  }
  let code = 0;
  if (has('--write-last-good')) { const i = a.indexOf('--wait'); code = writeLastGood(i >= 0 ? +a[i + 1] || 240 : 240); }
  else if (has('--rollback')) { const t = (a.find((x) => x.startsWith('--tag=')) || '--tag=last-good').slice(6); if (!['last-good', 'prev'].includes(t)) { console.error('tag moet last-good of prev zijn'); process.exit(2); } code = rollback(a.filter((x) => !x.startsWith('--')), t) ? 0 : 2; }
  else if (has('--restart')) { const s = a[a.indexOf('--restart') + 1]; if (!ORDER.includes(s) || s === 'watchdog') { console.error('onbekende service: ' + s); process.exit(2); } code = restart(s) ? 0 : 2; }
  else if (has('--fix')) code = fix();
  else if (has('--restart-failed')) code = restartFailed();
  else {
    if (has('--json')) QUIET = true;
    const r = diagnose();
    console.log(has('--json') ? JSON.stringify(strip(r), null, 2) : toText(strip(r)));
    code = r.overall === 'fail' ? 2 : r.overall === 'warn' ? 1 : 0;
  }
  process.exit(code);
}
