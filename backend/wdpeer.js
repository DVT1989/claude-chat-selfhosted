#!/usr/bin/env node
'use strict';
// wdpeer: noodherstel bij de gekoppelde installatie via de lokale watchdog (vaste acties, geen vrije commando's).
// De lokale watchdog ondertekent het verzoek met de noodsleutel van de koppeling en schrijft audit en mail.
const fs = require('fs');
const ACTIONS = ['status', 'diagnose', 'logs', 'restart', 'rollback', 'doctor-fix', 'cleanup', 'job'];
const CONFIRM = ['restart', 'rollback', 'doctor-fix', 'cleanup'];
const SERVICES = ['nginx', 'frontend', 'backend', 'postgres', 'redis'];
const usage = () => { console.log(`gebruik:
  wdpeer list                                   gekoppelde installaties met noodkanaal
  wdpeer <installatie> status|diagnose
  wdpeer <installatie> logs <service|watchdog> [tail]
  wdpeer <installatie> job <id>
  wdpeer <installatie> restart [service] --bevestigd
  wdpeer <installatie> rollback|doctor-fix|cleanup --bevestigd
services: ${SERVICES.join(', ')}. Ingrijpende acties (--bevestigd) pas na akkoord van de gebruiker. Geen database-restore, geen vrije commando's.`); process.exit(2); };
function envKey() {
  if (process.env.WATCHDOG_KEY) return process.env.WATCHDOG_KEY;
  const dir = (process.env.PROJECT_DIR || '/opt/claude-chat').replace(/\/+$/, '');
  try { const m = fs.readFileSync(dir + '/.env', 'utf8').match(/^\s*WATCHDOG_KEY=(.*)$/m); if (m) return m[1].trim().replace(/^["']|["']$/g, ''); } catch { /* geen toegang */ }
  return '';
}
const BASE = process.env.WATCHDOG_URL || 'http://watchdog:8080';
async function call(path, body) {
  const key = envKey(); if (!key) { console.error('WATCHDOG_KEY niet gevonden (alleen de admin-chat kan .env lezen).'); process.exit(1); }
  let r; try { r = await fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { 'x-watchdog-key': key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000) }); }
  catch (e) { console.error('lokale watchdog niet bereikbaar: ' + (e.cause && e.cause.code || e.message)); process.exit(1); }
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  return { code: r.status, body: j };
}
const show = (o) => console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2));
(async () => {
  const argv = process.argv.slice(2), ok = argv.includes('--bevestigd'), a = argv.filter((x) => !x.startsWith('--'));
  if (!a.length) usage();
  if (a[0] === 'list') { const r = await call('/peers'); return show(r.body); }
  const [name, action, ...rest] = a;
  if (!action || !ACTIONS.includes(action)) usage();
  if (CONFIRM.includes(action) && !ok) { console.error(`"${action}" grijpt in op de andere installatie: vraag eerst akkoord aan de gebruiker en voeg dan --bevestigd toe.`); process.exit(3); }
  const args = {};
  if (action === 'logs') { if (!rest[0]) usage(); args.service = rest[0]; if (rest[1]) args.tail = rest[1]; }
  if (action === 'restart' && rest[0]) { if (!SERVICES.includes(rest[0])) usage(); args.service = rest[0]; }
  if (action === 'job') { if (!rest[0]) usage(); args.id = rest[0]; }
  if (action === 'rollback') args.tag = 'last-good';
  const r = await call('/peer-action', { name, action, args });
  if (r.code >= 400) { console.error(`fout ${r.code}: ${r.body.error || JSON.stringify(r.body)}`); process.exit(1); }
  if (action === 'logs' && r.body.text) return console.log(r.body.text);
  if (r.code === 202 && r.body.job) { // job: volg tot klaar (max ca. 3 min), anders het job-id tonen
    console.error(`job ${r.body.job} gestart op ${name}`);
    for (let i = 0; i < 60; i++) {
      await new Promise((s) => setTimeout(s, 3000));
      const j = await call('/peer-action', { name, action: 'job', args: { id: r.body.job } });
      if (j.code !== 200) continue;
      if (j.body.status && j.body.status !== 'running') return show(j.body);
    }
    return console.error(`nog bezig; volg met: wdpeer ${name} job ${r.body.job}`);
  }
  show(r.body);
})();
