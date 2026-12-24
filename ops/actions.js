'use strict';
// Register van vaste acties. Elke actie staat hier met een argumentcontrole; er is geen vrij commando.
// Een extra actie toevoegen = een regel in ACTIONS (peer: true als de andere installatie hem mag aanroepen).
const core = require('./core');
const { SERVICES } = core;

const TAGS = ['last-good', 'prev'];
const ACTIONS = {
  status: { label: 'Status', peer: true, silent: true, run: async () => ({ ...(core.statusSnapshot() || { overall: 'unknown', tiles: [] }), disk: core.disk(), versions: core.versions(), federation: core.readJson('federation.json', null), execReceive: require('./exec').enabled() }) },
  job: { label: 'Voortgang', peer: true, silent: true, check: (a) => (/^[0-9a-f]{8}$/.test(String(a.id || '')) ? null : 'ongeldig job-id'), run: async (a) => { const j = core.jobs.get(a.id); return j ? { code: 200, body: core.publicJob(j) } : { code: 404, body: { error: 'onbekende job' } }; } },
  diagnose: { label: 'Diagnose', peer: true, run: async () => { await core.refreshDiag(); return core.statusSnapshot(); } },
  logs: {
    label: 'Logs', peer: true,
    check: (a) => (![...SERVICES, 'watchdog'].includes(a.service) ? 'service moet een van deze zijn: ' + [...SERVICES, 'watchdog'].join(', ') : null),
    run: async (a) => {
      const tail = Math.min(Math.max(parseInt(a.tail || '100', 10) || 100, 1), 1000);
      const r = core.docker(['logs', '--tail', String(tail), '--timestamps', `claude-chat-${a.service}-1`], 20000);
      return { text: core.scrub((r.stdout || '') + (r.stderr || '')).slice(-200000) };
    },
  },
  restart: {
    label: 'Herstarten', peer: true, job: true,
    check: (a) => (a.service && !SERVICES.includes(a.service) ? 'service moet een van deze zijn: ' + SERVICES.join(', ') : null),
    run: async (a) => (a.service ? core.doctorJob(`herstart ${a.service}`, ['--restart', a.service]) : core.doctorJob('herstart stuk services', ['--restart-failed'])),
  },
  rollback: {
    label: 'Terugzetten', peer: true, job: true,
    check: (a) => (a.tag && !TAGS.includes(a.tag) ? 'tag moet last-good of prev zijn' : null),
    peerCheck: (a) => (a.tag && a.tag !== 'last-good' ? 'andere installatie: alleen last-good' : null),
    // alleen zelf gebouwde backend en frontend; de watchdog zet zichzelf niet terug
    run: async (a) => core.doctorJob(`terugzetten naar ${a.tag || 'last-good'}`, ['--rollback', `--tag=${a.tag || 'last-good'}`, 'backend', 'frontend']),
  },
  'doctor-fix': { label: 'Doctor --fix', peer: true, job: true, run: async () => core.doctorJob('doctor --fix', ['--fix']) },
  cleanup: { label: 'Veilig opruimen', peer: true, job: true, run: async () => core.cleanupJob() },
};

// ctx: { who, via ('ui' of 'peer:<naam>'), ip, peer (bool) }
async function perform(name, args, ctx) {
  const act = Object.prototype.hasOwnProperty.call(ACTIONS, name) ? ACTIONS[name] : null;
  if (!act) return { code: 404, body: { error: 'onbekende actie' } };
  if (ctx.peer && !act.peer) return { code: 403, body: { error: 'actie niet toegestaan voor een gekoppelde installatie' } };
  args = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const bad = (act.check && act.check(args)) || (ctx.peer && act.peerCheck && act.peerCheck(args));
  if (bad) return { code: 400, body: { error: bad } };
  let out;
  try { out = await act.run(args); } catch (e) { out = { code: 500, body: { error: String(e.message || e) } }; }
  let res;
  if (out && out.job) res = { code: 202, body: { job: out.job.id, name: out.job.name } };
  else if (out && out.error) res = { code: 409, body: { error: out.error } };
  else if (out && out.code && out.body) res = out;
  else res = { code: 200, body: out };
  if (!act.silent) core.audit(ctx.who, ctx.via, name, args, `${res.code}${res.body && res.body.job ? ' job ' + res.body.job : ''}${res.body && res.body.error ? ' ' + res.body.error : ''}`, ctx.ip);
  return res;
}
module.exports = { ACTIONS, perform };
