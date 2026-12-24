/**
 * AgentHub (agent API) as a per-user connector (type 'agenthub'): Bearer agent token, base <url>/api/v1.
 * Claude never sees the token: it gets a per-run token for the loopback proxy in routes/agenthub.ts.
 * The hub is only reachable from here through the internal Traefik, so the connection can be pinned to an IP (config.ip).
 */
import { randomBytes } from 'crypto';
import https from 'https';
import { query } from '../db';
import { redis } from '../redis';
import { decrypt } from './crypto';

export const AGENTHUB_TYPE = 'agenthub';
const TOKEN_TTL_SEC = 24 * 3600;
export const DEFAULT_URL = 'https://hub.example.com';
export const DEFAULT_IP = '172.21.16.55';

export function hubTarget(config: Record<string, unknown>): { base: URL; ip: string } {
  const raw = String(config.url ?? '').trim() || DEFAULT_URL;
  let base: URL;
  try { base = new URL(raw); } catch { throw new Error('Ongeldige AgentHub-URL'); }
  if (base.protocol !== 'https:') throw new Error('AgentHub-URL moet https zijn');
  const ip = String(config.ip ?? '').trim() || DEFAULT_IP;
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) throw new Error('Intern IP-adres ongeldig');
  return { base, ip };
}

/** One request to <base>/api/v1<path>, connecting to the pinned IP with the right SNI/Host. */
export function hubRequest(
  config: Record<string, unknown>, token: string, method: string, path: string,
  headers: Record<string, string> = {}, body?: Buffer, timeoutMs = 60000,
): Promise<{ status: number; contentType: string; retryAfter?: string; body: Buffer }> {
  const { base, ip } = hubTarget(config);
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: base.hostname, port: base.port || 443, method, path: `/api/v1${path}`, timeout: timeoutMs,
      servername: base.hostname,
      lookup: (_h, o, cb) => {
        const c = cb as unknown as (e: null, a: unknown, f?: number) => void;
        if ((o as { all?: boolean })?.all) c(null, [{ address: ip, family: 4 }]);
        else c(null, ip, 4);
      },
      headers: { ...headers, Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Length': String(body.length) } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => { chunks.push(c); if (chunks.reduce((n, x) => n + x.length, 0) > 10 * 1024 * 1024) req.destroy(new Error('Antwoord te groot')); });
      res.on('end', () => resolve({
        status: res.statusCode ?? 502,
        contentType: String(res.headers['content-type'] ?? 'application/json'),
        retryAfter: res.headers['retry-after'] ? String(res.headers['retry-after']) : undefined,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('timeout', () => req.destroy(new Error('Time-out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

export async function testAgentHub(config: Record<string, unknown>, credentials: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const token = String(credentials.token ?? '').trim();
  if (!token) return { ok: false, message: 'Agent-token is verplicht' };
  try { hubTarget(config); } catch (e) { return { ok: false, message: (e as Error).message }; }
  let r;
  try { r = await hubRequest(config, token, 'GET', '/agent/whoami', {}, undefined, 15000); }
  catch { return { ok: false, message: 'AgentHub niet bereikbaar (controleer URL en intern IP-adres)' }; }
  if (r.status === 401) return { ok: false, message: 'AgentHub weigert het token (ongeldig, verlopen of ingetrokken)' };
  if (r.status === 403) return { ok: false, message: 'AgentHub: ontbrekend recht voor dit token' };
  if (r.status !== 200) return { ok: false, message: `AgentHub gaf HTTP ${r.status}` };
  try {
    const j = JSON.parse(r.body.toString('utf8')) as { name?: string; scopes?: string[]; expiresAt?: string };
    const scopes = Array.isArray(j.scopes) ? j.scopes : [];
    if (!scopes.includes('purchase.intake')) return { ok: false, message: `Token "${j.name ?? '?'}" mist de scope purchase.intake (heeft: ${scopes.join(', ') || 'geen'})` };
    return { ok: true, message: `Verbonden met AgentHub als ${j.name ?? 'agent'}${j.expiresAt ? `, token geldig tot ${String(j.expiresAt).slice(0, 10)}` : ''}` };
  } catch { return { ok: false, message: 'Onverwacht antwoord van AgentHub' }; }
}

// per-run proxy token
const tokenKey = (t: string) => `agenthub:claude:${t}`;
export async function issueAgentHubToken(userId: string, connectorId: string): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await redis.set(tokenKey(token), JSON.stringify({ userId, connectorId }), 'EX', TOKEN_TTL_SEC);
  return token;
}
export async function agenthubForToken(token: string): Promise<{ userId: string; connectorId: string } | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const v = await redis.getex(tokenKey(token), "EX", TOKEN_TTL_SEC);
  if (!v) return null;
  try { return JSON.parse(v) as { userId: string; connectorId: string }; } catch { return null; }
}

/** Config + agent token of a stored connector of this user. */
export async function agenthubAuthFor(userId: string, connectorId: string): Promise<{ config: Record<string, unknown>; token: string }> {
  const r = await query<{ credentials_enc: string | null; is_active: boolean; config: Record<string, unknown> | null }>(
    `SELECT credentials_enc, is_active, config FROM connectors WHERE id = $1 AND user_id = $2 AND type = 'agenthub'`, [connectorId, userId]);
  const row = r.rows[0];
  if (!row || !row.is_active || !row.credentials_enc) throw new Error('AgentHub-koppeling niet beschikbaar of uitgeschakeld');
  const c = JSON.parse(decrypt(row.credentials_enc)) as Record<string, unknown>;
  const t = String(c.token ?? '').trim();
  if (!t) throw new Error('AgentHub-koppeling heeft geen token');
  return { config: row.config ?? {}, token: t };
}
