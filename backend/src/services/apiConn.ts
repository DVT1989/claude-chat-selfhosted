/**
 * Algemene REST-API als koppeling (type 'api', met o.a. een UniFi-preset).
 * Claude krijgt per run alleen een token voor de loopback-proxy (routes/apiProxy.ts); het geheim blijft in de backend.
 * config: preset, variant, base_url, auth_type (header|bearer|basic|query|oauth2), auth_name, access (read|readwrite),
 *         blocked (regels), docs_url, allow_self_signed, agent_ids. credentials_enc: value | username+password | client_id+client_secret(+token_url, scope).
 */
import { randomBytes } from 'crypto';
import http from 'http';
import https from 'https';
import { query } from '../db';
import { redis } from '../redis';
import { decrypt } from './crypto';
import { AppError } from '../middleware/errorHandler';

export const API_TYPE = 'api';
export const MAX_RESPONSE = 25 * 1024 * 1024;
export const NOTES_MAX = 4000;
const TOKEN_TTL_SEC = 6 * 3600;
export const AUTH_TYPES = ['header', 'bearer', 'basic', 'query', 'oauth2'] as const;
type AuthType = (typeof AUTH_TYPES)[number];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export const UNIFI_DOCS = 'https://developer.ui.com/';
export const UNIFI_NOTES = `UniFi API (bekende endpoints; controleer en vul aan na een test).
Cloud (Site Manager, https://api.ui.com, header X-API-KEY):
- GET v1/hosts            consoles/hosts
- GET v1/sites            sites met statistieken
- GET v1/devices          apparaten per host
Lokale console (Network Integration API, basis .../proxy/network/integration):
- GET v1/info             versie van de Network-applicatie
- GET v1/sites            sites (neem het siteId over)
- GET v1/sites/{siteId}/devices            apparaten (access points, switches)
- GET v1/sites/{siteId}/devices/{deviceId}/statistics/latest   live statistieken
- GET v1/sites/{siteId}/clients            verbonden clients
Lijsten gebruiken ?limit= en ?offset=. Schrijven (POST/PUT/DELETE) kan alleen als de koppeling op lezen en schrijven staat.`;

export const SNIPEIT_DOCS = 'https://snipe-it.readme.io/reference/api-overview';
export const SNIPEIT_NOTES = `Snipe-IT API (basis https://<server>/api/v1, Bearer-token = persoonlijke API-sleutel; controleer en vul aan na een test).
- GET hardware?limit=50&offset=0&search=...   assets (ook ?status=, ?company_id=, ?location_id=)
- GET hardware/{id}                  een asset; GET hardware/bytag/{tag} en hardware/byserial/{serial}
- GET users?search=...               gebruikers; GET users/{id}/assets voor uitgegeven assets
- GET licenses, accessories, consumables, components   overige voorraad
- GET models, categories, manufacturers, locations, companies, statuslabels   stamgegevens (id's voor filters)
- POST hardware/{id}/checkout (checkout_to_type=user, assigned_user=ID) en POST hardware/{id}/checkin
- PATCH hardware/{id}                velden wijzigen (alleen bij lezen en schrijven)
Antwoord: {"total":N,"rows":[...]}. Fouten komen als HTTP 200 met "status":"error" en "messages": controleer dat veld altijd.`;

const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);

/** Validates and completes the config (also applies the UniFi preset). Throws AppError(400) on bad input. */
export function normalizeApiConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const c: Record<string, unknown> = { ...raw };
  const preset = ['unifi', 'snipeit'].includes(str(c.preset, 20)) ? str(c.preset, 20) : '';
  c.preset = preset;
  if (preset === 'unifi') {
    const variant = str(c.variant, 10) === 'local' ? 'local' : 'cloud';
    c.variant = variant;
    c.auth_type = 'header'; c.auth_name = 'X-API-KEY'; c.docs_url = str(c.docs_url, 500) || UNIFI_DOCS;
    if (variant === 'cloud') { c.base_url = 'https://api.ui.com'; c.allow_self_signed = false; }
    else {
      const m = str(c.host ?? '', 255).match(/^(?:https?:\/\/)?([A-Za-z0-9.-]+(?::\d{1,5})?)/);
      if (!m) throw new AppError(400, 'Vul het IP-adres of de hostnaam van de console in');
      c.host = m[1]; c.base_url = `https://${m[1]}/proxy/network/integration`; c.allow_self_signed = true;
    }
  } else if (preset === 'snipeit') {
    delete c.variant;
    const raw = str(c.host ?? c.base_url ?? '', 500).replace(/\/+$/, '').replace(/\/api\/v1$/i, '');
    if (!/^https?:\/\/[^\s/]+/i.test(raw)) throw new AppError(400, 'Vul het adres van Snipe-IT in, bijv. https://assets.voorbeeld.nl');
    c.host = raw; c.base_url = `${raw}/api/v1`;
    c.auth_type = 'bearer'; delete c.auth_name; c.docs_url = str(c.docs_url, 500) || SNIPEIT_DOCS;
  } else { delete c.variant; delete c.host; }
  const base = apiBase(c);
  if (!base) throw new AppError(400, 'Ongeldige basis-URL (http of https, zonder gebruikersnaam)');
  c.base_url = base.href.replace(/\/+$/, '');
  const auth = str(c.auth_type, 10) as AuthType;
  if (!AUTH_TYPES.includes(auth)) throw new AppError(400, 'Kies een geldig authenticatietype');
  c.auth_type = auth;
  if (auth === 'header' || auth === 'query') {
    c.auth_name = str(c.auth_name, 64);
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(c.auth_name))) throw new AppError(400, `Geef een geldige ${auth === 'header' ? 'headernaam' : 'parameternaam'} op`);
  } else delete c.auth_name;
  c.access = str(c.access, 10) === 'readwrite' ? 'readwrite' : 'read';
  c.blocked = String(c.blocked ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 50).join('\n').slice(0, 2000);
  const docs = str(c.docs_url, 500);
  if (docs && !/^https?:\/\/[^\s]+$/i.test(docs)) throw new AppError(400, 'Ongeldige docs-URL');
  c.docs_url = docs;
  c.allow_self_signed = c.allow_self_signed === true || c.allow_self_signed === 'true';
  return c;
}

/** Parsed base URL: http(s) only, no credentials, no link-local (metadata) addresses. */
export function apiBase(config: Record<string, unknown>): URL | null {
  try {
    const u = new URL(String(config.base_url ?? '').trim());
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) return null;
    if (/^169\.254\./.test(u.hostname)) return null;
    return u;
  } catch { return null; }
}

// ── blocked paths and methods ───────────────────────────────
/** Rule per line: "DELETE" (method), "/path/prefix" (every method) or "POST /path/prefix". A trailing * is allowed. */
export function isBlocked(blocked: unknown, method: string, path: string): boolean {
  const p = '/' + path.replace(/^\/+/, '').toLowerCase();
  for (const line of String(blocked ?? '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const first = parts[0].toUpperCase();
    if (METHODS.includes(first) || first === 'HEAD') {
      if (first !== method) continue;
      if (parts.length === 1) return true;
      parts.shift();
    }
    const prefix = '/' + parts[0].replace(/\*+$/, '').replace(/^\/+/, '').toLowerCase();
    if (p === prefix || p.startsWith(prefix.endsWith('/') ? prefix : prefix + '/') || (parts[0].endsWith('*') && p.startsWith(prefix))) return true;
  }
  return false;
}

// ── HTTP with optional self-signed certificate, response cap, no redirects ──
interface RawResult { status: number; headers: http.IncomingHttpHeaders; body: Buffer }
export function rawRequest(url: URL, method: string, headers: Record<string, string>, body: Buffer | undefined, selfSigned: boolean, timeoutMs = 60000): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, {
      method, headers: { ...headers, ...(body ? { 'Content-Length': String(body.length) } : {}) }, timeout: timeoutMs,
      ...(url.protocol === 'https:' ? { rejectUnauthorized: !selfSigned } : {}),
    }, (res) => {
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (d: Buffer) => {
        size += d.length;
        if (size > MAX_RESPONSE) { req.destroy(); reject(new AppError(502, 'Respons groter dan 25 MB: vraag minder op (bijv. met limit of een filter)')); return; }
        chunks.push(d);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('time-out')));
    req.on('error', (e) => reject(new AppError(502, `API niet bereikbaar (${(e as NodeJS.ErrnoException).code ?? e.message})`)));
    if (body) req.write(body);
    req.end();
  });
}

// ── OAuth2 client credentials (token cached until it expires) ──
const oauthCache = new Map<string, { token: string; exp: number }>();
async function oauthToken(base: URL, config: Record<string, unknown>, cred: Record<string, unknown>): Promise<string> {
  const tokenUrl = String(cred.token_url ?? config.token_url ?? '').trim() || `${base.origin}/oauth/token`;
  const tu = new URL(tokenUrl);
  if (!['http:', 'https:'].includes(tu.protocol)) throw new AppError(400, 'Ongeldige token-URL');
  const id = String(cred.client_id ?? ''), secret = String(cred.client_secret ?? '');
  const key = `${tokenUrl}|${id}|${secret.slice(-6)}`;
  const hit = oauthCache.get(key);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret });
  const scope = String(cred.scope ?? config.scope ?? '').trim();
  if (scope) form.set('scope', scope);
  const r = await rawRequest(tu, 'POST', { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, Buffer.from(form.toString()), config.allow_self_signed === true, 15000);
  if (r.status < 200 || r.status >= 300) throw new AppError(502, `OAuth2-token ophalen mislukt (HTTP ${r.status})`);
  const j = JSON.parse(r.body.toString('utf8') || '{}') as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new AppError(502, 'OAuth2-server gaf geen access_token terug');
  oauthCache.set(key, { token: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

/** Headers and query parameter that carry the secret. Throws if the credentials are incomplete. */
export async function authParts(config: Record<string, unknown>, cred: Record<string, unknown>): Promise<{ headers: Record<string, string>; query?: [string, string] }> {
  const clean = (v: unknown) => { const s = String(v ?? ''); if (!s || /[\r\n\0]/.test(s)) throw new AppError(400, 'Credentials ontbreken of bevatten ongeldige tekens'); return s; };
  switch (config.auth_type as AuthType) {
    case 'header': return { headers: { [String(config.auth_name)]: clean(cred.value) } };
    case 'bearer': return { headers: { Authorization: `Bearer ${clean(cred.value)}` } };
    case 'basic': return { headers: { Authorization: `Basic ${Buffer.from(`${clean(cred.username)}:${String(cred.password ?? '')}`).toString('base64')}` } };
    case 'query': return { headers: {}, query: [String(config.auth_name), clean(cred.value)] };
    case 'oauth2': return { headers: { Authorization: `Bearer ${await oauthToken(apiBase(config)!, config, cred)}` } };
    default: throw new AppError(400, 'Onbekend authenticatietype');
  }
}

/** Final upstream URL: base + path + query. Always the host of the base URL, else 400. */
export function buildUrl(base: URL, sub: string, qs: string, dropParam?: string): URL {
  let decoded = sub;
  try { decoded = decodeURIComponent(sub); } catch { throw new AppError(400, 'Ongeldig pad'); }
  for (const s of [sub, decoded]) if (s.includes('..') || s.includes('\\') || /[\r\n\0]/.test(s)) throw new AppError(400, 'Ongeldig pad');
  if (/[\r\n]/.test(qs)) throw new AppError(400, 'Ongeldig pad');
  const u = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}/${sub.replace(/^\/+/, '')}`);
  if (u.host !== base.host || u.protocol !== base.protocol) throw new AppError(400, 'Alleen de host van de basis-URL is toegestaan');
  const sp = new URLSearchParams(qs.replace(/^\?/, ''));
  if (dropParam) sp.delete(dropParam);
  u.search = sp.toString();
  return u;
}

// ── test ────────────────────────────────────────────────────
export async function testApi(config: Record<string, unknown>, credentials: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  let cfg: Record<string, unknown>;
  try { cfg = normalizeApiConfig(config); } catch (e) { return { ok: false, message: (e as Error).message }; }
  const base = apiBase(cfg)!;
  try {
    const a = await authParts(cfg, credentials);
    const probe = cfg.preset === 'unifi' ? (cfg.variant === 'local' ? 'v1/info' : 'v1/hosts') : cfg.preset === 'snipeit' ? 'hardware' : '';
    const url = buildUrl(base, probe, cfg.preset === 'snipeit' ? 'limit=1' : '', a.query?.[0]);
    if (a.query) url.searchParams.set(a.query[0], a.query[1]);
    const r = await rawRequest(url, 'GET', { Accept: 'application/json', ...a.headers }, undefined, cfg.allow_self_signed === true, 15000);
    const host = base.host;
    if (r.status === 401 || r.status === 403) return { ok: false, message: `${host} weigert de toegang (HTTP ${r.status}). Controleer de sleutel of het wachtwoord.` };
    if (r.status >= 200 && r.status < 300) return { ok: true, message: `Verbonden met ${host} (HTTP ${r.status}, ${cfg.access === 'readwrite' ? 'lezen en schrijven' : 'alleen lezen'})` };
    if (r.status < 500) return { ok: true, message: `${host} bereikbaar, HTTP ${r.status} op ${probe ? '/' + probe : 'de basis-URL'}; inloggegevens zijn niet gecontroleerd` };
    return { ok: false, message: `${host} gaf HTTP ${r.status}` };
  } catch (e) {
    const m = (e as Error).message;
    return { ok: false, message: /self.signed|certificate|CERT/i.test(m) ? 'Certificaat niet vertrouwd: zet "self-signed certificaat toestaan" aan' : m };
  }
}

// ── per-run proxy token ─────────────────────────────────────
const tokenKey = (t: string) => `apiconn:claude:${t}`;
export async function issueApiToken(userId: string, connectorId: string): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await redis.set(tokenKey(token), JSON.stringify({ userId, connectorId }), 'EX', TOKEN_TTL_SEC);
  return token;
}
export async function apiForToken(token: string): Promise<{ userId: string; connectorId: string } | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const v = await redis.get(tokenKey(token));
  if (!v) return null;
  try { return JSON.parse(v) as { userId: string; connectorId: string }; } catch { return null; }
}

export interface ApiConn { config: Record<string, unknown>; credentials: Record<string, unknown>; notes: string }
export async function apiConnFor(userId: string, connectorId: string): Promise<ApiConn> {
  const r = await query<{ config: Record<string, unknown>; credentials_enc: string | null; is_active: boolean; notes: string | null }>(
    `SELECT config, credentials_enc, is_active, notes FROM connectors WHERE id = $1 AND user_id = $2 AND type = 'api'`, [connectorId, userId]);
  const row = r.rows[0];
  if (!row || !row.is_active) throw new AppError(404, 'API-koppeling niet beschikbaar of uitgeschakeld');
  let credentials: Record<string, unknown> = {};
  if (row.credentials_enc) { try { credentials = JSON.parse(decrypt(row.credentials_enc)); } catch { /* leeg */ } }
  return { config: row.config ?? {}, credentials, notes: row.notes ?? '' };
}
export async function saveNotes(userId: string, connectorId: string, notes: string): Promise<void> {
  await query(`UPDATE connectors SET notes = $3, updated_at = now() WHERE id = $1 AND user_id = $2 AND type = 'api'`, [connectorId, userId, notes]);
}
