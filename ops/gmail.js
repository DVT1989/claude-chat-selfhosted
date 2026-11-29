'use strict';
// Gmail API transport for the watchdog (scope gmail.send only). The refresh token is pushed by the backend after the
// one-time admin link flow and kept encrypted (same AES-256-GCM format as the app's credentials_enc) in the watchdog
// volume, so mail keeps working when the backend is down. GOOGLE_REFRESH_TOKEN in .env stays as fallback.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const E = process.env;
const DIR = E.WATCHDOG_DATA || '/data';
const TOKEN_FILE = path.join(DIR, 'gmail-token.enc');
const STATUS_FILE = path.join(DIR, 'gmail-status.json');
const P = E.PROJECT_DIR || '/volume1/docker/claude-chat';

function encKey() {
  let k = E.ENCRYPTION_KEY || '';
  if (!k) {
    try { const m = fs.readFileSync(path.join(P, '.env'), 'utf8').match(/^\s*ENCRYPTION_KEY=(.*)$/m); if (m) k = m[1].replace(/^["']|["']$/g, '').trim(); } catch { /* ignore */ }
  }
  if (k.length < 64) throw new Error('ENCRYPTION_KEY niet beschikbaar voor de watchdog');
  return Buffer.from(k.slice(0, 64), 'hex');
}
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`;
}
function decrypt(blob) {
  const [i, t, d] = blob.split(':');
  const dc = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(i, 'base64'));
  dc.setAuthTag(Buffer.from(t, 'base64'));
  return dc.update(Buffer.from(d, 'base64')) + dc.final('utf8');
}
const fp = (t) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 16);

function loadToken() {
  try { const t = decrypt(fs.readFileSync(TOKEN_FILE, 'utf8').trim()); if (t) return { token: t, source: 'app' }; } catch { /* none or unreadable */ }
  if (E.GOOGLE_REFRESH_TOKEN) return { token: E.GOOGLE_REFRESH_TOKEN, source: 'env' };
  return null;
}
function storeToken(token) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(TOKEN_FILE, encrypt(token), { mode: 0o600 });
  try { fs.unlinkSync(STATUS_FILE); } catch { /* ignore */ }
}
function clearToken() { for (const f of [TOKEN_FILE, STATUS_FILE]) try { fs.unlinkSync(f); } catch { /* ignore */ } }
function markInvalid(token) {
  try { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); fs.writeFileSync(STATUS_FILE, JSON.stringify({ invalid: true, at: new Date().toISOString(), fp: fp(token) }), { mode: 0o600 }); } catch { /* ignore */ }
}
function status() {
  const t = loadToken();
  let invalid = false; let at = null;
  try { const s = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); if (t && s.fp === fp(t.token)) { invalid = true; at = s.at; } } catch { /* none */ }
  return { hasToken: !!t, source: t ? t.source : null, invalid, invalidAt: at, clientConfigured: !!(E.GOOGLE_MAIL_CLIENT_ID && E.GOOGLE_MAIL_CLIENT_SECRET) };
}

let cached = { fp: '', access: '', exp: 0 };
async function accessToken(t) {
  if (cached.fp === fp(t) && cached.exp > Date.now() + 60000) return cached.access;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(20000),
    body: new URLSearchParams({ client_id: E.GOOGLE_MAIL_CLIENT_ID, client_secret: E.GOOGLE_MAIL_CLIENT_SECRET, refresh_token: t, grant_type: 'refresh_token' }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    if (j.error === 'invalid_grant') { markInvalid(t); const e = new Error('invalid_grant'); e.code = 'invalid_grant'; throw e; }
    throw new Error(`token-verversing mislukt (${r.status}): ${String(j.error || '').slice(0, 60)}`);
  }
  cached = { fp: fp(t), access: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return cached.access;
}

// Logo voor de mail: eenmalig ingelezen, als inline bijlage (Content-ID <logo>).
let LOGO = null;
try { LOGO = fs.readFileSync(path.join(__dirname, 'logo.png')); } catch { /* geen logo: mail blijft leesbaar */ }

// body: tekst (oud) of { text, html }. Met html: multipart/related > multipart/alternative (text + html) + logo.
function rfc822(to, subject, body) {
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const wrap = (s) => s.replace(/(.{76})/g, '$1\r\n');
  const clean = (s) => String(s).replace(/[\r\n]+/g, ' ');
  const m = typeof body === 'string' ? { text: body } : (body || {});
  const head = [`To: ${clean(to)}`, `Subject: =?UTF-8?B?${b64(clean(subject))}?=`, 'MIME-Version: 1.0'];
  const textPart = (ct, s) => [`Content-Type: ${ct}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', wrap(b64(String(s)))];
  if (!m.html) return [...head, ...textPart('text/plain', m.text || ''), ''].join('\r\n');
  const id = crypto.randomBytes(12).toString('hex'), A = `alt_${id}`, R = `rel_${id}`;
  const alt = [`--${A}`, ...textPart('text/plain', m.text || ''), `--${A}`, ...textPart('text/html', m.html), `--${A}--`];
  const lines = [...head, `Content-Type: multipart/related; type="multipart/alternative"; boundary="${R}"`, '', `--${R}`, `Content-Type: multipart/alternative; boundary="${A}"`, '', ...alt];
  if (LOGO) lines.push(`--${R}`, 'Content-Type: image/png; name="logo.png"', 'Content-Transfer-Encoding: base64', 'Content-ID: <logo>', 'Content-Disposition: inline; filename="logo.png"', '', wrap(LOGO.toString('base64')));
  lines.push(`--${R}--`, '');
  return lines.join('\r\n');
}

async function sendGmail(to, subject, body) {
  const t = loadToken();
  if (!t) throw new Error('geen token');
  const access = await accessToken(t.token);
  const raw = Buffer.from(rfc822(to, subject, body), 'utf8').toString('base64url');
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST', headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ raw }),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(`gmail send mislukt (${r.status}): ${String(j.error && (j.error.status || j.error.message) || '').slice(0, 100)}`); }
  return true;
}
module.exports = { sendGmail, storeToken, clearToken, status, loadToken, rfc822, logoB64: () => (LOGO ? LOGO.toString('base64') : null) };
