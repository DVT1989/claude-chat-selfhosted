'use strict';
// Bewaking in de watchdog: periodieke diagnose, eenmalige herstart, mail via Gmail API of Microsoft Graph (WATCHDOG_MAIL_TRANSPORT), herstelmail.
// Status staat in STATE_FILE (volume), zodat een herstart van de watchdog niet opnieuw mailt.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const E = process.env;
const STATE_DIR = E.WATCHDOG_DATA || '/data';
const STATE_FILE = path.join(STATE_DIR, 'monitor.json');
const INTERVAL = (+E.MONITOR_INTERVAL_SEC || 300) * 1000;
const REDS = +E.MONITOR_REDS_BEFORE_RESTART || 3;
const REMIND = (+E.MONITOR_REMIND_SEC || 4 * 3600) * 1000;
const TOKEN_TTL = 24 * 3600 * 1000;
const gmail = require('./gmail');
const { renderMail } = require('./mail-template');
const { friendly } = require('./names');
const DRY = E.ALERT_DRY_RUN === '1';
const log = (m) => console.log(`${new Date().toISOString()} monitor: ${m}`);

const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function load() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return { redCount: 0, restartDone: false, mailSent: false, lastMailAt: 0, outageStart: 0, tokens: [], lastCheck: null }; }
}
function save(s) {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(s, null, 1), { mode: 0o600 }); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); }
  catch (e) { log('status opslaan mislukt: ' + e.message); }
}

// ---------- tokens (willekeurig, gehasht opgeslagen, 24 uur geldig)
function newToken(s) {
  const t = crypto.randomBytes(24).toString('hex');
  s.tokens = (s.tokens || []).filter((x) => x.exp > Date.now()).slice(-9);
  s.tokens.push({ h: sha(t), exp: Date.now() + TOKEN_TTL });
  return t;
}
function validToken(t) {
  if (!t || typeof t !== 'string' || t.length > 200) return false;
  const h = sha(t);
  return (load().tokens || []).some((x) => x.exp > Date.now() && x.h === h);
}

// ---------- mail
function alertConfig() {
  const transport = String(E.WATCHDOG_MAIL_TRANSPORT || 'gmail').toLowerCase() === 'graph' ? 'graph' : 'gmail';
  const base = (E.RECOVERY_BASE_URL || (E.APP_URL ? E.APP_URL.replace(/\/+$/, '') + '/herstel' : '')).replace(/\/+$/, '');
  const c = { transport, base };
  if (transport === 'graph') {
    Object.assign(c, { tenant: E.ALERT_TENANT_ID, id: E.ALERT_CLIENT_ID, secret: E.ALERT_CLIENT_SECRET, from: E.ALERT_FROM, to: E.ALERT_TO });
    c.ok = !!(c.tenant && c.id && c.secret && c.from && c.to && c.base) && E.ALERT_ENABLED !== '0';
    c.missing = ['ALERT_TENANT_ID', 'ALERT_CLIENT_ID', 'ALERT_CLIENT_SECRET', 'ALERT_FROM', 'ALERT_TO'].filter((k) => !E[k]);
  } else {
    c.to = E.WATCHDOG_MAIL_TO;
    const g = gmail.status();
    c.ok = !!(E.GOOGLE_MAIL_CLIENT_ID && E.GOOGLE_MAIL_CLIENT_SECRET && c.to && g.hasToken && !g.invalid) && E.ALERT_ENABLED !== '0';
    c.missing = [!E.GOOGLE_MAIL_CLIENT_ID && 'GOOGLE_MAIL_CLIENT_ID', !E.GOOGLE_MAIL_CLIENT_SECRET && 'GOOGLE_MAIL_CLIENT_SECRET', !c.to && 'WATCHDOG_MAIL_TO', !g.hasToken && 'token (koppel Gmail onder Admin tools)', g.invalid && 'token ongeldig (invalid_grant, opnieuw koppelen)'].filter(Boolean);
  }
  return c;
}
async function sendMail(subject, body) {
  const text = body.text, html = body.html;
  const c = alertConfig();
  if (!c.ok) { log(`geen mail, alleen loggen (${c.transport}: ${c.missing.length ? c.missing.join(', ') + ' ontbreekt' : 'uitgeschakeld'}): ${subject}`); return false; }
  if (DRY) {
    try { fs.mkdirSync(path.join(STATE_DIR, 'outbox'), { recursive: true, mode: 0o700 }); const id = Date.now(); const o = path.join(STATE_DIR, 'outbox'); fs.writeFileSync(path.join(o, id + '.txt'), `To: ${c.to}\nSubject: ${subject}\n\n${text}\n`, { mode: 0o600 }); if (html) fs.writeFileSync(path.join(o, id + '.html'), html, { mode: 0o600 }); } catch { /* ignore */ }
    log(`dry-run mail aan ${c.to}: ${subject}`);
    return true;
  }
  if (c.transport === 'gmail') {
    try { await gmail.sendGmail(c.to, subject, { text, html }); log('mail verstuurd (gmail)'); return true; }
    catch (e) { log(e && e.code === 'invalid_grant' ? 'gmail: invalid_grant, koppeling verlopen of ingetrokken; opnieuw koppelen onder Admin tools' : 'gmail-mail mislukt: ' + String(e.message || e).slice(0, 200)); return false; }
  }
  try {
    const tr = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(c.tenant)}/oauth2/v2.0/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(20000),
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
    });
    const tj = await tr.json().catch(() => ({}));
    if (!tr.ok || !tj.access_token) { log(`Graph-token mislukt (${tr.status}): ${String(tj.error || '')} ${String(tj.error_description || '').split('\r')[0].slice(0, 160)}`); return false; }
    const mr = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(c.from)}/sendMail`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + tj.access_token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ message: { subject, body: html ? { contentType: 'HTML', content: html } : { contentType: 'Text', content: text }, ...(html && gmail.logoB64() ? { attachments: [{ '@odata.type': '#microsoft.graph.fileAttachment', name: 'logo.png', contentType: 'image/png', contentBytes: gmail.logoB64(), isInline: true, contentId: 'logo' }] } : {}), toRecipients: c.to.split(/[,;]\s*/).filter(Boolean).map((a) => ({ emailAddress: { address: a } })) }, saveToSentItems: false }),
    });
    if (!mr.ok) { const j = await mr.json().catch(() => ({})); log(`sendMail mislukt (${mr.status}): ${j.error && j.error.code || ''}`); return false; }
    log('mail verstuurd');
    return true;
  } catch (e) { log('mail mislukt: ' + String(e.message || e).slice(0, 200)); return false; }
}

// Mail uit het ontwerp van Designer (mail-template.js). s = monitorstatus, extra = losse velden (link, warn).
function buildMail(kind, d, s, extra) {
  const c = alertConfig(), host = (d && d.host) || E.HOST_LABEL || 'claude-chat';
  const since = s && s.outageStart ? new Date(s.outageStart).toISOString() : new Date().toISOString();
  const data = {
    host, time: (d && d.time) || new Date().toISOString(), since, minutes: s && s.outageStart ? Math.max(1, Math.round((Date.now() - s.outageStart) / 60000)) : 0,
    checks: ((d && d.checks) || []).map((x) => ({ ...x, area: friendly(x.area) })),
    restart: { done: !!(s && s.restartDone), services: (s && s.restartServices) || [], at: (s && s.restartAt) || since },
    appUrl: E.APP_URL || '', logoSrc: 'cid:logo', transport: c.transport, to: c.to || '', ...extra,
  };
  return renderMail(kind, data);
}
function sendKind(kind, d, s, extra) { const m = buildMail(kind, d, s, extra); return sendMail(m.subject, { text: m.text, html: m.html }); }

// ---------- tick
let busy = false;
async function tick(api) {
  if (busy) return; busy = true;
  try {
    if (api.jobRunning()) return;
    const s = load();
    const d = await api.diagnose();
    const red = !d || d.overall === 'fail';
    s.lastCheck = { at: new Date().toISOString(), overall: d ? d.overall : 'fail' };
    const host = (d && d.host) || E.HOST_LABEL || 'claude-chat';
    if (!red) {
      if (s.outageStart) {
        if (s.mailSent) {
          await sendKind('hersteld', d, s, { warn: d.checks.filter((c) => c.status === 'warn').length });
        } else log('weer groen voor er een mail nodig was');
      }
      Object.assign(s, { redCount: 0, restartDone: false, mailSent: false, lastMailAt: 0, outageStart: 0, restartAt: 0, restartServices: [] });
      return save(s);
    }
    s.redCount = (s.redCount || 0) + 1;
    if (!s.outageStart) s.outageStart = Date.now();
    log(`rood (${s.redCount}x)`);
    if (!s.restartDone) {
      if (s.redCount >= REDS) {
        s.restartDone = true; s.restartAt = new Date().toISOString();
        s.restartServices = [...new Set(((d && d.checks) || []).filter((c) => c.status === 'fail').map((c) => friendly(c.area)))];
        save(s);
        log('eenmalige herstart van stuk services');
        await api.restartFailed();
        return save(Object.assign(load(), s, { restartDone: true }));
      }
    } else {
      const due = !s.mailSent || Date.now() - s.lastMailAt >= REMIND;
      if (due) {
        const tok = newToken(s);
        const c = alertConfig();
        const link = c.base ? `${c.base}?t=${tok}` : '';
        if (!link) log('RECOVERY_BASE_URL ontbreekt in .env: mail zonder herstellink');
        const first = !s.mailSent;
        const ok = await sendKind(first ? 'storing' : 'herinnering', d, s, { link });
        if (ok || !c.ok) { s.mailSent = true; s.lastMailAt = Date.now(); }
        else { s.lastMailAt = Date.now() - REMIND + 5 * 60000; s.mailSent = s.mailSent; } // mislukt: over 5 minuten opnieuw
      }
    }
    save(s);
  } catch (e) { log('tick-fout: ' + String(e.message || e)); } finally { busy = false; }
}
function start(api) {
  log(`actief: interval ${INTERVAL / 1000}s, herstart na ${REDS}x rood${alertConfig().ok ? '' : ', geen mail, alleen loggen (' + alertConfig().transport + ' niet geconfigureerd)'}${DRY ? ', dry-run' : ''}`);
  setTimeout(() => tick(api), Math.min(INTERVAL, 30000)); setInterval(() => tick(api), INTERVAL);
}
module.exports = { buildMail, sendKind, start, validToken, load, tick, alertConfig, sendMail };
