/**
 * Outlook.com / Hotmail / Live (personal Microsoft account) as a per-user connector (type 'outlook').
 * Basic auth is gone for these accounts, so: device-code login on /consumers with the public Graph CLI client,
 * refresh token encrypted in connectors.credentials_enc, Graph Mail.ReadWrite (+ Mail.Send for logins since 2026-11-29).
 * Claude never sees a Microsoft token: it gets a per-run token for the loopback proxy in routes/outlook.ts.
 * Read, search, move, flag, drafts; sending only when the owner switched it on (config.send_enabled), within the daily limit. No delete.
 */
import { dlTrack, dlFinish } from './deviceLoginRegistry';
import { randomBytes } from 'crypto';
import { query } from '../db';
import { redis } from '../redis';
import { encrypt, decrypt } from './crypto';
import { M365_CLIENT_ID } from './m365';

const READ_SCOPES = 'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/User.Read offline_access';
const SEND_SCOPES = `${READ_SCOPES} https://graph.microsoft.com/Mail.Send`;
// refresh with the scopes that were consented at login: older logins have no Mail.Send and would fail on SEND_SCOPES
const scopesFor = (cred: { send?: boolean }) => (cred.send ? SEND_SCOPES : READ_SCOPES);
export const SEND_LIMIT_DEFAULT = 20;
export const SEND_LIMIT_MAX = 200;
const TOKEN_TTL_SEC = 24 * 3600;
const loginBase = () => `${process.env.M365_LOGIN_BASE ?? 'https://login.microsoftonline.com'}/consumers/oauth2/v2.0`;
export const graphBase = () => process.env.M365_GRAPH_BASE ?? 'https://graph.microsoft.com';

async function form(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body), signal: AbortSignal.timeout(15_000),
  });
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

export interface OutlookLogin { userCode: string; verificationUri: string; expiresAt: string }
type Pending = { status: 'pending' | 'done' | 'error'; message?: string; account?: string; login: OutlookLogin };
const pending = new Map<string, Pending>();

async function me(access: string): Promise<{ mail: string; name: string }> {
  const r = await fetch(`${graphBase()}/v1.0/me?$select=displayName,mail,userPrincipalName`, { headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(10_000) });
  const j = (await r.json().catch(() => ({}))) as { displayName?: string; mail?: string; userPrincipalName?: string };
  return { mail: String(j.mail || j.userPrincipalName || ''), name: String(j.displayName ?? '') };
}

/** Save (or replace) the connector of one mailbox for this user. */
async function saveAccount(userId: string, tokens: Record<string, unknown>): Promise<string> {
  const who = await me(String(tokens.access_token));
  if (!who.mail) throw new Error('Microsoft gaf geen e-mailadres terug');
  const creds = encrypt(JSON.stringify({ refresh_token: tokens.refresh_token, send: true }));
  const upd = await query<{ id: string }>(
    `UPDATE connectors SET config = config || $3::jsonb, credentials_enc = $4, is_active = true, test_status = 'ok', test_message = NULL,
            last_tested_at = now(), updated_at = now()
      WHERE user_id = $1 AND type = 'outlook' AND lower(config->>'account') = lower($2) RETURNING id`,
    [userId, who.mail, JSON.stringify({ account: who.mail, displayName: who.name, send_scope: true }), creds]);
  for (const r of upd.rows) cache.delete(r.id); // a cached token from the old login lacks Mail.Send
  if (!upd.rowCount) {
    await query(
      `INSERT INTO connectors (user_id, name, type, config, credentials_enc, is_active, test_status, last_tested_at)
       VALUES ($1, $2, 'outlook', $3::jsonb, $4, true, 'ok', now())`,
      [userId, `Outlook ${who.mail}`.slice(0, 255), JSON.stringify({ account: who.mail, displayName: who.name, agent_ids: [], send_scope: true, send_enabled: false }), creds]);
  }
  return who.mail;
}

/** Start a device-code login on /consumers; the backend polls until the user signed in (or it expired). */
export async function startOutlookLogin(userId: string): Promise<OutlookLogin> {
  const d = await form(`${loginBase()}/devicecode`, { client_id: M365_CLIENT_ID, scope: SEND_SCOPES });
  if (!d.device_code) throw new Error(String(d.error_description ?? 'Microsoft gaf geen code terug').split('\n')[0]);
  const login: OutlookLogin = {
    userCode: String(d.user_code),
    verificationUri: String(d.verification_uri ?? 'https://microsoft.com/devicelogin'),
    expiresAt: new Date(Date.now() + Number(d.expires_in ?? 900) * 1000).toISOString(),
  };
  const state: Pending = { status: 'pending', login };
  pending.set(userId, state);
  dlTrack(login.userCode);
  const interval = Number(d.interval ?? 5) * 1000;
  void (async () => {
    while (pending.get(userId) === state && Date.now() < Date.parse(login.expiresAt)) {
      await new Promise((r) => setTimeout(r, interval));
      const t = await form(`${loginBase()}/token`, {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: M365_CLIENT_ID, device_code: String(d.device_code),
      }).catch(() => ({ error: 'network' }) as Record<string, unknown>);
      if (t.access_token) {
        try { state.account = await saveAccount(userId, t); state.status = 'done'; dlFinish(login.userCode, true); }
        catch (err) { state.status = 'error'; dlFinish(login.userCode, false); state.message = (err as Error).message; }
        return;
      }
      if (t.error && !['authorization_pending', 'slow_down', 'network'].includes(String(t.error))) {
        state.status = 'error'; dlFinish(login.userCode, false);
        const desc = String(t.error_description ?? t.error).split('\n')[0];
        state.message = /AADSTS50020|AADSTS500200|personal|consumer/i.test(desc)
          ? 'Dit is geen persoonlijk Microsoft-account. Koppel werk- of schoolaccounts als Microsoft 365-tenant.' : desc;
        return;
      }
    }
    if (state.status === 'pending') { state.status = 'error'; dlFinish(login.userCode, false); state.message = 'De code is verlopen. Probeer het opnieuw.'; }
  })();
  return login;
}

export function outlookLoginStatus(userId: string): Pending | null { return pending.get(userId) ?? null; }

/** Fresh Graph access token for a stored connector; stores the rotated refresh token. */
export async function outlookAccessToken(userId: string, connectorId: string): Promise<string> {
  const r = await query<{ credentials_enc: string | null; is_active: boolean }>(
    `SELECT credentials_enc, is_active FROM connectors WHERE id = $1 AND user_id = $2 AND type = 'outlook'`, [connectorId, userId]);
  const row = r.rows[0];
  if (!row || !row.is_active || !row.credentials_enc) throw new Error('Outlook-koppeling niet beschikbaar of uitgeschakeld');
  const cred = JSON.parse(decrypt(row.credentials_enc)) as { refresh_token?: string; send?: boolean };
  const { refresh_token } = cred;
  if (!refresh_token) throw new Error('Outlook-koppeling is onvolledig, log opnieuw in');
  const t = await form(`${loginBase()}/token`, { grant_type: 'refresh_token', client_id: M365_CLIENT_ID, refresh_token, scope: scopesFor(cred) });
  if (!t.access_token) {
    await query(`UPDATE connectors SET test_status = 'error', test_message = $2, last_tested_at = now() WHERE id = $1`,
      [connectorId, 'Opnieuw inloggen nodig: ' + String(t.error_description ?? t.error ?? '').split('\n')[0].slice(0, 200)]);
    throw new Error('Outlook-login verlopen; log opnieuw in onder Instellingen > E-mail');
  }
  if (t.refresh_token && t.refresh_token !== refresh_token) {
    await query(`UPDATE connectors SET credentials_enc = $2, test_status = 'ok', test_message = NULL, last_tested_at = now() WHERE id = $1`,
      [connectorId, encrypt(JSON.stringify({ refresh_token: t.refresh_token, send: cred.send === true }))]);
  }
  return String(t.access_token);
}

// per-run proxy token (same pattern as iCloud); the access token is cached for the run's calls
const tokenKey = (t: string) => `outlook:claude:${t}`;
export async function issueOutlookToken(userId: string, connectorId: string): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await redis.set(tokenKey(token), JSON.stringify({ userId, connectorId }), 'EX', TOKEN_TTL_SEC);
  return token;
}
export async function outlookForToken(token: string): Promise<{ userId: string; connectorId: string } | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const v = await redis.getex(tokenKey(token), "EX", TOKEN_TTL_SEC);
  if (!v) return null;
  try { return JSON.parse(v) as { userId: string; connectorId: string }; } catch { return null; }
}

const cache = new Map<string, { token: string; until: number }>();
export async function cachedOutlookAccess(userId: string, connectorId: string): Promise<string> {
  const c = cache.get(connectorId);
  if (c && c.until > Date.now()) return c.token;
  const token = await outlookAccessToken(userId, connectorId);
  cache.set(connectorId, { token, until: Date.now() + 45 * 60_000 });
  return token;
}
export function dropOutlookCache(connectorId: string): void { cache.delete(connectorId); }

/** Connector test (Settings): refresh the token and read the mailbox address. The rotated token is not stored here. */
export async function testOutlook(credentials: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const refresh_token = String(credentials.refresh_token ?? '');
  if (!refresh_token) return { ok: false, message: 'Niet ingelogd, gebruik Inloggen met Microsoft' };
  const t = await form(`${loginBase()}/token`, { grant_type: 'refresh_token', client_id: M365_CLIENT_ID, refresh_token, scope: scopesFor(credentials as { send?: boolean }) });
  if (!t.access_token) return { ok: false, message: 'Login verlopen, log opnieuw in met Microsoft' };
  const who = await me(String(t.access_token));
  return who.mail ? { ok: true, message: `Verbonden met ${who.mail}` } : { ok: false, message: 'Mailbox niet leesbaar' };
}

export class OutlookSendBlocked extends Error { constructor(public status: number, msg: string, public limitHit = false) { super(msg); } }
const dayKey = (connectorId: string) => `mailsend:${connectorId}:${new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' })}`;
export const outlookSendLimit = (config: Record<string, unknown>) => Math.min(Math.max(Math.floor(Number(config.send_limit) || SEND_LIMIT_DEFAULT), 1), SEND_LIMIT_MAX);

/**
 * Gate + daily counter around one send. Requires the owner's switch (send_enabled) and a login with Mail.Send.
 * The counter is only kept when fn() succeeds.
 */
export async function withOutlookSend<T>(userId: string, connectorId: string, fn: () => Promise<T>): Promise<T & { count: number; limit: number; from: string }> {
  const r = await query<{ name: string; config: Record<string, unknown>; credentials_enc: string | null; is_active: boolean }>(
    `SELECT name, config, credentials_enc, is_active FROM connectors WHERE id = $1 AND user_id = $2 AND type = 'outlook'`, [connectorId, userId]);
  const row = r.rows[0];
  if (!row || !row.is_active || !row.credentials_enc) throw new OutlookSendBlocked(404, 'Outlook-koppeling niet beschikbaar of uitgeschakeld');
  const cfg = row.config ?? {};
  if (cfg.send_enabled !== true) throw new OutlookSendBlocked(403, `Versturen staat uit voor ${row.name}. De eigenaar zet het aan onder Instellingen > E-mail (Versturen toestaan). Maak anders een concept met /draft.`);
  const cred = JSON.parse(decrypt(row.credentials_enc)) as { send?: boolean };
  if (!cred.send) throw new OutlookSendBlocked(403, `${row.name} is ingelogd zonder verstuurrecht. De eigenaar logt opnieuw in onder Instellingen > E-mail. Maak tot dan een concept met /draft.`);
  const limit = outlookSendLimit(cfg);
  const key = dayKey(connectorId);
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 26 * 3600);
  if (count > limit) {
    await redis.decr(key);
    throw new OutlookSendBlocked(429, `Daglimiet bereikt: ${limit} mails per dag voor ${row.name}. Niets verstuurd; maak een concept met /draft of laat de eigenaar de limiet verhogen.`, true);
  }
  try {
    const out = await fn();
    return { ...out, count, limit, from: String(cfg.account ?? '') };
  } catch (e) {
    await redis.decr(key); // nothing sent: do not count it
    throw e;
  }
}
