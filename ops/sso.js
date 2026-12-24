'use strict';
// SSO-login (Entra, OIDC) op de watchdog, alleen bedoeld voor vrije commando's naar een gekoppelde installatie.
// Zelfde instelling als de app (app_settings 'entra_sso', versleuteld met ENCRYPTION_KEY uit .env) en dezelfde koppeling
// (sso_identities): alleen een actieve beheerder met een gekoppelde Entra-identiteit komt erdoor. Code flow met PKCE,
// id_token gecontroleerd op handtekening (RS256, JWKS van de tenant), issuer, audience, tenant, nonce en verlooptijd.
// Vereist een lopende database (de instelling staat daar); zonder database is alleen wachtwoordlogin mogelijk.
const crypto = require('crypto');
const core = require('./core');

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const loginBase = () => core.E.M365_LOGIN_BASE || 'https://login.microsoftonline.com';
const b64u = (b) => Buffer.from(b).toString('base64url');
const pending = new Map(); // state -> {nonce, verifier, browser, exp}
const TTL = 10 * 60000;
const safeEq = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };

function decrypt(text, keyHex) {
  const [iv, tag, data] = String(text).split(':').map((x) => Buffer.from(x || '', 'base64'));
  if (!iv.length || !tag.length || !data.length) throw new Error('ongeldig formaat');
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex.slice(0, 64), 'hex'), iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}
let cfgCache = { at: 0, v: null };
function getConfig() {
  if (Date.now() - cfgCache.at < 60000) return cfgCache.v;
  let v = null;
  try {
    const key = core.readEnvFile().ENCRYPTION_KEY || '';
    const r = key.length >= 64 ? core.psql("select value_enc from app_settings where key = 'entra_sso'") : null;
    if (r && r[0] && r[0][0]) {
      const c = JSON.parse(decrypt(r[0][0], key));
      if (c.enabled && c.clientSecret && GUID.test(c.tenantId || '') && GUID.test(c.clientId || '')) v = { tenantId: c.tenantId, clientId: c.clientId, clientSecret: c.clientSecret };
    }
  } catch { v = null; }
  cfgCache = { at: Date.now(), v }; return v;
}
const available = () => !!getConfig();
function redirectUri() {
  const env = { ...core.E, ...core.readEnvFile() };
  return env.WATCHDOG_SSO_REDIRECT || (String(env.APP_URL || '').replace(/\/+$/, '') + '/watchdog/api/sso/callback');
}

// geeft de authorize-URL, of null als SSO niet beschikbaar is
function start(browser) {
  const c = getConfig(); if (!c) return null;
  const now = Date.now(); for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
  if (pending.size > 200) return null;
  const state = b64u(crypto.randomBytes(24)), nonce = b64u(crypto.randomBytes(24)), verifier = b64u(crypto.randomBytes(48));
  pending.set(state, { nonce, verifier, browser, exp: now + TTL });
  const p = new URLSearchParams({ client_id: c.clientId, response_type: 'code', redirect_uri: redirectUri(), response_mode: 'query', scope: 'openid profile email', state, nonce, prompt: 'select_account', code_challenge: b64u(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' });
  return `${loginBase()}/${c.tenantId}/oauth2/v2.0/authorize?${p}`;
}

let jwks = { at: 0, tenant: '', keys: [] };
async function signingKey(tenant, kid) {
  if (jwks.tenant !== tenant || Date.now() - jwks.at > 3600000 || !jwks.keys.some((k) => k.kid === kid)) {
    const r = await fetch(`${loginBase()}/${tenant}/discovery/v2.0/keys`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('sleutels niet op te halen');
    jwks = { at: Date.now(), tenant, keys: (await r.json()).keys || [] };
  }
  const jwk = jwks.keys.find((k) => k.kid === kid); if (!jwk) throw new Error('onbekende sleutel');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}
function verifyIdToken(token, key, c, nonce) {
  const [h, p, s] = String(token).split('.'); if (!h || !p || !s) throw new Error('ongeldig token');
  if (!crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p), key, Buffer.from(s, 'base64url'))) throw new Error('handtekening klopt niet');
  const cl = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')), now = Date.now() / 1000;
  if (cl.iss !== `${loginBase()}/${c.tenantId}/v2.0` || cl.aud !== c.clientId || cl.tid !== c.tenantId) throw new Error('verkeerde uitgever, doelgroep of tenant');
  if (cl.nonce !== nonce) throw new Error('ongeldige nonce');
  if (!(cl.exp > now - 120) || (cl.nbf && cl.nbf > now + 120)) throw new Error('token verlopen');
  return cl;
}

// geeft { email, oid, tid } van een actieve beheerder, of { err }
async function finish(code, state, browser) {
  const p = pending.get(state); pending.delete(state);
  if (!p || p.exp < Date.now() || !browser || !safeEq(p.browser, browser)) return { err: 'mislukt' };
  const c = getConfig(); if (!c) return { err: 'niet_beschikbaar' };
  try {
    const r = await fetch(`${loginBase()}/${c.tenantId}/oauth2/v2.0/token`, { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', client_id: c.clientId, client_secret: c.clientSecret, code, redirect_uri: redirectUri(), code_verifier: p.verifier, scope: 'openid profile email' }) });
    const t = await r.json(); if (!r.ok || !t.id_token) return { err: 'mislukt' };
    const header = JSON.parse(Buffer.from(t.id_token.split('.')[0], 'base64url').toString('utf8'));
    const cl = verifyIdToken(t.id_token, await signingKey(c.tenantId, header.kid), c, p.nonce);
    const oid = String(cl.oid || ''); if (!GUID.test(oid)) return { err: 'mislukt' };
    const u = core.psql("select u.email from sso_identities s join users u on u.id = s.user_id where s.tenant_id = :'t' and s.object_id = :'o' and u.role = 'admin' and u.is_active limit 1", { t: c.tenantId, o: oid });
    if (!u || !u[0]) return { err: 'geen_beheerder' };
    return { email: u[0][0].toLowerCase(), oid, tid: c.tenantId };
  } catch { return { err: 'mislukt' }; }
}
module.exports = { available, start, finish, decrypt };
