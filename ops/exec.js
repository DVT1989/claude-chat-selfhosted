'use strict';
// Vrije commando's van een gekoppelde watchdog (noodkanaal). Staat standaard UIT (.env: WATCHDOG_REMOTE_EXEC=1 aan beide kanten).
// Alleen via /watchdog/peer (HMAC, tijd- en nonce-controle in peers.js) met een claim van een SSO-gebruiker die in
// WATCHDOG_EXEC_USERS staat. Geen route via de gewone app, de wachtwoordlogin of SSH. Het commando draait niet-interactief
// (sh -c, stdin dicht) in deze container, met een time-out, begrensde uitvoer en een kale omgeving zonder sleutels.
const cp = require('child_process');
const core = require('./core');
const monitor = require('./monitor');

const SKEW = 120000, MAXOUT = 60000, MAXCMD = 2000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const envVal = (k) => { const f = core.readEnvFile()[k]; return f !== undefined ? f : (core.E[k] || ''); };
const enabled = () => String(envVal('WATCHDOG_REMOTE_EXEC')).trim() === '1';
const allowed = () => String(envVal('WATCHDOG_EXEC_USERS')).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const timeoutMs = () => Math.min(Math.max(+core.E.WATCHDOG_EXEC_TIMEOUT_SEC || 120, 1), 120) * 1000;
const short = (c) => core.scrub(String(c)).replace(/\s+/g, ' ').slice(0, 300);
const checkCommand = (c) => (typeof c !== 'string' || !c.trim() ? 'leeg commando' : c.length > MAXCMD ? `commando langer dan ${MAXCMD} tekens` : c.includes('\0') ? 'ongeldig teken in commando' : null);
async function notify(subject, lines) { try { await monitor.sendMail(subject, lines.join('\n')); } catch { /* mail is best effort */ } }

function runShell(command, add) {
  return new Promise((resolve) => {
    let size = 0, cut = false, timedOut = false;
    const env = { PATH: core.E.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', TZ: core.E.TZ || 'UTC', DOCKER_API_VERSION: core.E.DOCKER_API_VERSION || '1.43', PROJECT_DIR: core.P };
    const ch = cp.spawn('sh', ['-c', command], { cwd: core.P, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    const killAll = () => { try { process.kill(-ch.pid, 'SIGKILL'); } catch { try { ch.kill('SIGKILL'); } catch { /* al weg */ } } };
    const feed = (d) => { if (cut) return; const room = MAXOUT - size; const s = d.toString('utf8'); if (s.length > room) { add(s.slice(0, room) + '\n[uitvoer afgekapt]\n'); cut = true; size = MAXOUT; } else { add(s); size += s.length; } };
    ch.stdout.on('data', feed); ch.stderr.on('data', feed);
    const timer = setTimeout(() => { timedOut = true; add('\n[time-out, commando gestopt]\n'); killAll(); }, timeoutMs());
    ch.on('error', (e) => { clearTimeout(timer); add(String(e.message || e)); resolve(127); });
    ch.on('close', (code) => { clearTimeout(timer); killAll(); resolve(timedOut ? 124 : (code === null ? 137 : code)); });
  });
}

// ontvangende kant: peer = { name }, j = { args:{command}, claim }
async function inbound(peer, j, ip) {
  const self = core.E.HOST_LABEL || 'claude-chat';
  const claim = j.claim && typeof j.claim === 'object' ? j.claim : {};
  const cmd = j.args && j.args.command;
  const email = String(claim.email || '').toLowerCase().slice(0, 200);
  const who = (email || '?') + ' via ' + peer.name;
  const reject = (code, why) => {
    core.audit(who, 'peer:' + peer.name, 'exec', { command: short(cmd || '') }, `geweigerd ${code}: ${why}`, ip);
    notify(`[${self}] Vrij commando GEWEIGERD van ${peer.name}`, [`Een vrij commando van de watchdog van ${peer.name} is geweigerd: ${why}.`, `Gebruiker volgens claim: ${email || '-'}`, `Commando: ${short(cmd || '')}`, `Tijd: ${new Date().toISOString()}`, `Adres: ${ip}`]);
    return { code, body: { error: why } };
  };
  if (!enabled()) return reject(403, 'vrije commando’s staan uit op deze installatie (WATCHDOG_REMOTE_EXEC)');
  if (claim.auth !== 'sso') return reject(403, 'geen SSO-claim: alleen een met Microsoft ingelogde beheerder mag dit');
  if (!GUID.test(String(claim.oid || '')) || !GUID.test(String(claim.tid || '')) || !email.includes('@')) return reject(403, 'onvolledige SSO-claim');
  if (!(Math.abs(Date.now() - +claim.iat) <= SKEW)) return reject(403, 'SSO-claim buiten het tijdvenster');
  const list = allowed();
  if (!list.length) return reject(403, 'geen toegestane gebruikers ingesteld (WATCHDOG_EXEC_USERS)');
  if (!list.includes(email)) return reject(403, 'deze gebruiker mag hier geen commando’s sturen');
  const bad = checkCommand(cmd); if (bad) return reject(400, bad);

  let holder = null;
  const t0 = Date.now(), shown = short(cmd);
  const r = core.startJob('commando van ' + peer.name, async (add) => {
    const code = await runShell(cmd, add);
    if (holder) holder.exit = code; add(`\n[exit ${code}]`);
    core.audit(who, 'peer:' + peer.name, 'exec', { command: shown }, `exit ${code} na ${Math.round((Date.now() - t0) / 1000)} s`, ip);
    notify(`[${self}] Vrij commando van ${peer.name} klaar (exit ${code})`, [`Op deze installatie is een vrij commando uitgevoerd.`, `Gebruiker (SSO): ${email}`, `Van installatie: ${peer.name}`, `Commando: ${shown}`, `Exitcode: ${code}`, `Duur: ${Math.round((Date.now() - t0) / 1000)} s`, `Tijd: ${new Date().toISOString()}`, `Adres: ${ip}`]);
    return code === 0 ? 0 : 2;
  });
  if (r.error) return reject(409, r.error);
  holder = r.job;
  core.audit(who, 'peer:' + peer.name, 'exec', { command: shown }, 'gestart job ' + r.job.id, ip);
  notify(`[${self}] Vrij commando van ${peer.name} gestart`, [`Gebruiker (SSO): ${email}`, `Van installatie: ${peer.name}`, `Commando: ${shown}`, `Job: ${r.job.id}`, `Tijd: ${new Date().toISOString()}`, `Adres: ${ip}`]);
  return { code: 202, body: { job: r.job.id, name: r.job.name } };
}
module.exports = { enabled, allowed, inbound, checkCommand, short, notify };
