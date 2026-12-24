/**
 * Microsoft 365 (app) as a per-user connector (type 'm365app'): app-only Graph access (client credentials) for ONE mailbox.
 * Config: tenantId, clientId, mailbox. Credentials: client_secret.
 * Claude never sees the secret: it gets a per-run token for the loopback proxy in routes/m365app.ts,
 * which only passes mail paths of the configured mailbox. (Limit the Entra app itself too, with an ApplicationAccessPolicy.)
 */
import { randomBytes } from 'crypto';
import https from 'https';
import { query } from '../db';
import { redis } from '../redis';
import { decrypt } from './crypto';

export const M365APP_TYPE = 'm365app';
const TOKEN_TTL_SEC = 24 * 3600;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAIL = /^[^\s@/\\?#%]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export interface AppSettings {
  tenantId: string; clientId: string; target: 'mailbox' | 'drive'; mailbox: string;
  siteId: string; driveId: string; pathPrefix: string; allowWrite: boolean;
}
const REF = /^[\w.,!~$-]{3,300}$/;

export function appSettings(config: Record<string, unknown>): AppSettings {
  const tenantId = String(config.tenantId ?? '').trim();
  const clientId = String(config.clientId ?? '').trim();
  const target = String(config.target ?? 'mailbox') === 'drive' ? 'drive' : 'mailbox';
  const mailbox = String(config.mailbox ?? '').trim();
  const siteId = String(config.siteId ?? '').trim();
  const driveId = String(config.driveId ?? '').trim();
  const pathPrefix = String(config.pathPrefix ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!GUID.test(tenantId)) throw new Error('Tenant-ID ongeldig (verwacht een GUID)');
  if (!GUID.test(clientId)) throw new Error('Client-ID ongeldig (verwacht een GUID)');
  if (target === 'mailbox') {
    if (!MAIL.test(mailbox)) throw new Error('Mailbox ongeldig (verwacht een e-mailadres)');
  } else {
    if (!siteId && !driveId) throw new Error('Site-ID of Drive-ID is verplicht voor OneDrive/SharePoint');
    if (siteId && !REF.test(siteId)) throw new Error('Site-ID ongeldig');
    if (driveId && !REF.test(driveId)) throw new Error('Drive-ID ongeldig');
    if (!pathPrefix) throw new Error('Padbeperking is verplicht (bijv. Pocket/Conversations)');
    if (/[:?#\\<>|*"\x00-\x1f]/.test(pathPrefix) || pathPrefix.split('/').some((x) => x === '..' || x === '.' || x === '')) throw new Error('Padbeperking ongeldig');
  }
  return { tenantId, clientId, target, mailbox, siteId, driveId, pathPrefix, allowWrite: target === 'drive' && String(config.allowWrite ?? '') === 'ja' };
}

/** Graph base path of the configured drive (path-based addressing only). */
export function driveBase(s: AppSettings): string {
  return s.siteId ? `/sites/${encodeURIComponent(s.siteId)}/drive` : `/drives/${encodeURIComponent(s.driveId)}`;
}

function httpsJson(opts: https.RequestOptions, body?: Buffer, maxBytes = 30 * 1024 * 1024, timeoutMs = 60000):
  Promise<{ status: number; contentType: string; body: Buffer; location?: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request({ ...opts, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = []; let n = 0;
      res.on('data', (c: Buffer) => { n += c.length; if (n > maxBytes) req.destroy(new Error('Antwoord te groot')); else chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode ?? 502, contentType: String(res.headers['content-type'] ?? 'application/json'), body: Buffer.concat(chunks), location: res.headers.location ? String(res.headers.location) : undefined }));
    });
    req.on('timeout', () => req.destroy(new Error('Time-out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** Follow a Graph download redirect (pre-authenticated URL, no Authorization header). */
export function fetchUrl(url: string, maxBytes = 200 * 1024 * 1024): Promise<{ status: number; contentType: string; body: Buffer; location?: string }> {
  const u = new URL(url);
  if (u.protocol !== 'https:' || /^(localhost|\d+\.\d+\.\d+\.\d+|\[)/.test(u.hostname)) return Promise.reject(new Error('Ongeldige downloadlink'));
  return httpsJson({ host: u.hostname, method: 'GET', path: u.pathname + u.search }, undefined, maxBytes, 120000);
}

const cache = new Map<string, { token: string; exp: number }>();

/** App-only Graph token (cached until shortly before expiry). */
export async function appToken(tenantId: string, clientId: string, secret: string): Promise<string> {
  const key = `${tenantId}:${clientId}:${secret.length}:${secret.slice(-4)}`;
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const form = Buffer.from(new URLSearchParams({
    grant_type: 'client_credentials', client_id: clientId, client_secret: secret, scope: 'https://graph.microsoft.com/.default',
  }).toString());
  const r = await httpsJson({
    host: 'login.microsoftonline.com', method: 'POST', path: `/${tenantId}/oauth2/v2.0/token`,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(form.length) },
  }, form, 1024 * 1024, 20000);
  let j: { access_token?: string; expires_in?: number; error_description?: string; error?: string } = {};
  try { j = JSON.parse(r.body.toString('utf8')); } catch { /* handled below */ }
  if (r.status !== 200 || !j.access_token) {
    throw new Error('Inloggen bij Microsoft mislukt: ' + String(j.error_description ?? j.error ?? `HTTP ${r.status}`).split('\n')[0].slice(0, 200));
  }
  cache.set(key, { token: j.access_token, exp: Date.now() + (j.expires_in ?? 3000) * 1000 });
  return j.access_token;
}

/** One Graph request (v1.0). `path` starts with / and may contain a query string. */
export function graphRequest(token: string, method: string, path: string, headers: Record<string, string> = {}, body?: Buffer):
  Promise<{ status: number; contentType: string; body: Buffer; location?: string }> {
  return httpsJson({
    host: 'graph.microsoft.com', method, path: `/v1.0${path}`,
    headers: { ...headers, Authorization: `Bearer ${token}`, ...(body ? { 'Content-Length': String(body.length) } : {}) },
  }, body);
}

export async function testM365app(config: Record<string, unknown>, credentials: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const secret = String(credentials.client_secret ?? '').trim();
  if (!secret) return { ok: false, message: 'Client secret is verplicht' };
  let s; try { s = appSettings(config); } catch (e) { return { ok: false, message: (e as Error).message }; }
  let token: string;
  try { token = await appToken(s.tenantId, s.clientId, secret); } catch (e) { return { ok: false, message: (e as Error).message }; }
  if (s.target === 'drive') {
    try {
      const r = await graphRequest(token, 'GET', `${driveBase(s)}/root:/${s.pathPrefix.split('/').map(encodeURIComponent).join('/')}?$select=name,folder,size`);
      if (r.status === 200) {
        const j = JSON.parse(r.body.toString('utf8')) as { name?: string; folder?: { childCount?: number } };
        return { ok: true, message: `Verbonden met ${s.pathPrefix} (${j.folder?.childCount ?? '?'} items, alleen lezen${s.allowWrite ? ' + schrijven' : ''})` };
      }
      if (r.status === 403) return { ok: false, message: 'Token geldig, maar geen toegang: geef de app Sites.Selected (Application, admin consent) en een rol (read) op deze site' };
      if (r.status === 404) return { ok: false, message: `Pad ${s.pathPrefix} of site/drive niet gevonden` };
      return { ok: false, message: `Graph gaf HTTP ${r.status}` };
    } catch { return { ok: false, message: 'Microsoft Graph niet bereikbaar' }; }
  }
  try {
    const r = await graphRequest(token, 'GET', `/users/${encodeURIComponent(s.mailbox)}/mailFolders/inbox?$select=displayName,totalItemCount,unreadItemCount`);
    if (r.status === 200) {
      const j = JSON.parse(r.body.toString('utf8')) as { totalItemCount?: number; unreadItemCount?: number };
      return { ok: true, message: `Verbonden met ${s.mailbox} (${j.totalItemCount ?? '?'} berichten in Postvak IN, ${j.unreadItemCount ?? '?'} ongelezen)` };
    }
    if (r.status === 403) return { ok: false, message: `Token geldig, maar geen toegang tot ${s.mailbox}: geef de app Mail.ReadWrite (Application, met admin consent) en controleer de ApplicationAccessPolicy` };
    if (r.status === 404) return { ok: false, message: `Mailbox ${s.mailbox} niet gevonden` };
    return { ok: false, message: `Graph gaf HTTP ${r.status}` };
  } catch { return { ok: false, message: 'Microsoft Graph niet bereikbaar' }; }
}

// per-run proxy token
const tokenKey = (t: string) => `m365app:claude:${t}`;
export async function issueM365appToken(userId: string, connectorId: string): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await redis.set(tokenKey(token), JSON.stringify({ userId, connectorId }), 'EX', TOKEN_TTL_SEC);
  return token;
}
export async function m365appForToken(token: string): Promise<{ userId: string; connectorId: string } | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const v = await redis.getex(tokenKey(token), "EX", TOKEN_TTL_SEC);
  if (!v) return null;
  try { return JSON.parse(v) as { userId: string; connectorId: string }; } catch { return null; }
}

/** Settings + Graph token of a stored connector of this user. */
export async function m365appAuthFor(userId: string, connectorId: string): Promise<AppSettings & { token: string }> {
  const r = await query<{ credentials_enc: string | null; is_active: boolean; config: Record<string, unknown> | null }>(
    `SELECT credentials_enc, is_active, config FROM connectors WHERE id = $1 AND user_id = $2 AND type = 'm365app'`, [connectorId, userId]);
  const row = r.rows[0];
  if (!row || !row.is_active || !row.credentials_enc) throw new Error('Microsoft 365 (app)-koppeling niet beschikbaar of uitgeschakeld');
  const c = JSON.parse(decrypt(row.credentials_enc)) as Record<string, unknown>;
  const secret = String(c.client_secret ?? '').trim();
  if (!secret) throw new Error('Koppeling heeft geen client secret');
  const s = appSettings(row.config ?? {});
  return { ...s, token: await appToken(s.tenantId, s.clientId, secret) };
}

/** Roles (application permissions) in the Graph token; the token itself is never exposed. */
export function tokenRoles(token: string): string[] {
  try { const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { roles?: string[] }; return p.roles ?? []; } catch { return []; }
}
