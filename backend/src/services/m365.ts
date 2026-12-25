/**
 * Microsoft 365 / Entra ID tenants as connectors, via the OAuth device-code flow.
 * Client: "Microsoft Graph Command Line Tools" (a Microsoft public client, the same one Graph PowerShell
 * uses), so no app registration is needed. Delegated Graph scopes: tenant data read-only; the account's own
 * mail, shared mailboxes, OneDrive/SharePoint and calendar can be managed (only what the account itself may);
 * Intune apps can be added and assigned. One connector per tenant.
 */
import { dlTrack, dlFinish } from './deviceLoginRegistry';
import { query } from '../db';
import { encrypt, decrypt } from './crypto';

export const M365_CLIENT_ID = '14d82eec-204b-4c2f-b7e8-296a70dab67e';
const BASE_SCOPES = [
  'offline_access', 'User.Read', 'User.Read.All', 'Group.Read.All', 'Directory.Read.All', 'Organization.Read.All',
  'AuditLog.Read.All', 'Reports.Read.All', 'Policy.Read.All',
  'DeviceManagementManagedDevices.Read.All', 'DeviceManagementConfiguration.Read.All',
  'DeviceManagementApps.ReadWrite.All', // add + assign Intune apps (only after the user confirms)
];
const toScope = (list: string[]) => list.map((s) => (s === 'offline_access' ? s : `https://graph.microsoft.com/${s}`)).join(' ');
/** Read rights: what an agent set to "Lezen" gets (a token with only these, so it cannot write). */
const READ_ONLY = [
  'offline_access', 'User.Read', 'User.Read.All', 'Group.Read.All', 'Directory.Read.All', 'Organization.Read.All',
  'AuditLog.Read.All', 'Reports.Read.All', 'Policy.Read.All',
  'DeviceManagementManagedDevices.Read.All', 'DeviceManagementConfiguration.Read.All', 'DeviceManagementApps.Read.All',
  'Mail.Read', 'Mail.Read.Shared', 'Files.Read.All', 'Sites.Read.All', 'Calendars.Read', 'Calendars.Read.Shared', 'Contacts.Read',
];
export const M365_READ_SCOPES = toScope(READ_ONLY);
/** The set before Tasks.ReadWrite (2026-11-25 .. 2026-12-02): kept as fallback so a tenant that has not linked again yet keeps these rights. */
const WRITE_SET_BEFORE_TASKS = [...new Set([...BASE_SCOPES, ...READ_ONLY,
  'Mail.ReadWrite', 'Mail.ReadWrite.Shared', // manage own mailbox + shared mailboxes this account may open
  'Mail.Send', 'Mail.Send.Shared', // send (also as/on behalf of a shared mailbox where the account may)
  'Files.ReadWrite.All', // OneDrive and SharePoint files this account can open, and write where it may edit
  'Sites.ReadWrite.All', // SharePoint sites and lists this account can open
  'Calendars.ReadWrite', 'Calendars.ReadWrite.Shared', // own and shared calendars
  'Contacts.ReadWrite',
])];
/** Full set the user consents to when linking (also the read rights, so a read-only token can be asked for later). */
const WRITE_SET_BEFORE_TEAMS = [...WRITE_SET_BEFORE_TASKS,
  'Tasks.ReadWrite', // Microsoft To Do (/me/todo/lists and tasks) of this account
];
export const M365_SCOPES = toScope([...WRITE_SET_BEFORE_TEAMS,
  'Team.ReadBasic.All', 'Channel.ReadBasic.All', // list joined teams and their channels
  'ChannelMessage.Send', // post a channel message as this account (only after the user confirms); no edit/delete
]);
/** Earlier scope sets, newest first: a tenant linked before keeps working with what it consented to until it links again. */
const OLDER_SCOPES = [
  toScope(WRITE_SET_BEFORE_TEAMS), // 2026-12-02 (Tasks, no Teams)
  toScope(WRITE_SET_BEFORE_TASKS), // 2026-11-25 .. 2026-12-02
  toScope([...BASE_SCOPES, 'Mail.Read', 'Mail.Read.Shared', 'Files.ReadWrite.All', 'Calendars.Read']), // 2026-11-20 .. 2026-11-25
  toScope([...BASE_SCOPES, 'Mail.Read', 'Mail.Read.Shared', 'Files.Read.All']), // before 2026-11-20
];
const consentMissing = (t: Record<string, unknown>) =>
  !t.access_token && /AADSTS65001|consent|invalid_scope|AADSTS70000/i.test(String(t.error_description ?? t.error ?? ''));

export const loginBase = () => process.env.M365_LOGIN_BASE ?? 'https://login.microsoftonline.com';
export const graphBase = () => process.env.M365_GRAPH_BASE ?? 'https://graph.microsoft.com';

export interface DeviceLogin { userCode: string; verificationUri: string; expiresAt: string }
type Pending = { status: 'pending' | 'done' | 'error'; message?: string; tenantName?: string; login: DeviceLogin };
const pending = new Map<string, Pending>();

export async function form(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(15_000),
  });
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

export function jwtClaims(token: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function tenantName(accessToken: string): Promise<string | null> {
  try {
    const res = await fetch(`${graphBase()}/v1.0/organization?$select=displayName`, {
      headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10_000),
    });
    const j = (await res.json()) as { value?: Array<{ displayName?: string }> };
    return j.value?.[0]?.displayName ?? null;
  } catch {
    return null;
  }
}

/** Save (or replace) the connector of one tenant for this user. */
async function saveTenant(userId: string, tokens: Record<string, unknown>): Promise<string> {
  const access = String(tokens.access_token ?? '');
  const claims = jwtClaims(access);
  const tenantId = String(claims.tid ?? '');
  const account = String(claims.upn ?? claims.unique_name ?? claims.preferred_username ?? '');
  const name = (await tenantName(access)) ?? tenantId;
  const creds = encrypt(JSON.stringify({ refresh_token: tokens.refresh_token }));
  const config = { tenantId, tenantName: name, account };
  const upd = await query(
    `UPDATE connectors SET config = $3::jsonb, credentials_enc = $4, is_active = true, test_status = 'ok',
            last_tested_at = now(), updated_at = now()
      WHERE user_id = $1 AND type = 'm365' AND config->>'tenantId' = $2`,
    [userId, tenantId, JSON.stringify(config), creds]);
  if (!upd.rowCount) {
    await query(
      `INSERT INTO connectors (user_id, name, type, config, credentials_enc, is_active, test_status, last_tested_at)
       VALUES ($1, $2, 'm365', $3::jsonb, $4, true, 'ok', now())`,
      [userId, `M365 ${name}`.slice(0, 255), JSON.stringify(config), creds]);
  }
  return name;
}

/** Start a device-code login; the backend keeps polling until the user signed in (or it expired). */
export async function startDeviceLogin(userId: string, pollMs?: number, save?: (tokens: Record<string, unknown>) => Promise<string>, scope: string = M365_SCOPES, tenant: string = 'organizations'): Promise<DeviceLogin> {
  const d = await form(`${loginBase()}/${encodeURIComponent(tenant)}/oauth2/v2.0/devicecode`, { client_id: M365_CLIENT_ID, scope });
  if (!d.device_code) throw new Error(String(d.error_description ?? 'Microsoft gaf geen code terug'));
  const login: DeviceLogin = {
    userCode: String(d.user_code),
    verificationUri: String(d.verification_uri ?? 'https://microsoft.com/devicelogin'),
    expiresAt: new Date(Date.now() + Number(d.expires_in ?? 900) * 1000).toISOString(),
  };
  const state: Pending = { status: 'pending', login };
  pending.set(userId, state);
  dlTrack(login.userCode);
  const interval = pollMs ?? Number(d.interval ?? 5) * 1000;
  void (async () => {
    while (pending.get(userId) === state && Date.now() < Date.parse(login.expiresAt)) {
      await new Promise((r) => setTimeout(r, interval));
      const t = await form(`${loginBase()}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: M365_CLIENT_ID, device_code: String(d.device_code),
      }).catch(() => ({ error: 'network' }) as Record<string, unknown>);
      if (t.access_token) {
        try {
          state.tenantName = await (save ?? ((tk) => saveTenant(userId, tk)))(t);
          state.status = 'done'; dlFinish(login.userCode, true);
        } catch (err) {
          state.status = 'error'; dlFinish(login.userCode, false); state.message = (err as Error).message;
        }
        return;
      }
      if (t.error && !['authorization_pending', 'slow_down', 'network'].includes(String(t.error))) {
        state.status = 'error'; dlFinish(login.userCode, false);
        state.message = String(t.error_description ?? t.error).split('\n')[0];
        return;
      }
    }
    if (state.status === 'pending') { state.status = 'error'; dlFinish(login.userCode, false); state.message = 'De code is verlopen. Probeer het opnieuw.'; }
  })();
  return login;
}

export function deviceLoginStatus(userId: string): Pending | null {
  return pending.get(userId) ?? null;
}

/**
 * Fresh Graph access token for a tenant connector (called at the start of every Claude run).
 * Stores the rotated refresh token so the 90-day sliding window keeps going.
 */
export async function graphAccessToken(userId: string, tenantId: string, credentialsEnc: string, mode: 'write' | 'read' = 'write'): Promise<string> {
  const { refresh_token } = JSON.parse(decrypt(credentialsEnc)) as { refresh_token?: string };
  if (!refresh_token) throw new Error('geen refresh token');
  // Our own scope list, never ".default": that returns every right ever consented to this public client in the
  // tenant (e.g. Application.ReadWrite.All from earlier Graph PowerShell use), far more than Claude may have.
  const refresh = (scope: string) => form(`${loginBase()}/${tenantId}/oauth2/v2.0/token`, {
    grant_type: 'refresh_token', client_id: M365_CLIENT_ID, refresh_token, scope,
  });
  if (mode === 'read') {
    // read-only run (an agent set to "Lezen"): never fall back to a set with write rights
    const r = await refresh(M365_READ_SCOPES);
    if (!r.access_token) {
      throw new Error(consentMissing(r)
        ? 'Alleen-lezen vraagt een nieuwe koppeling van de tenant (Instellingen > Microsoft 365)'
        : 'Microsoft 365-login verlopen; koppel de tenant opnieuw');
    }
    if (r.refresh_token && r.refresh_token !== refresh_token) {
      await query(`UPDATE connectors SET credentials_enc = $3, last_tested_at = now()
                    WHERE user_id = $1 AND type = 'm365' AND config->>'tenantId' = $2`,
        [userId, tenantId, encrypt(JSON.stringify({ refresh_token: r.refresh_token }))]);
    }
    return String(r.access_token);
  }
  let t = await refresh(M365_SCOPES);
  // linked before the new rights existed: no consent for them yet, so keep an older set until the user links again
  let limited = false;
  for (const older of OLDER_SCOPES) {
    if (!consentMissing(t)) break;
    t = await refresh(older);
    limited = true;
  }
  if (!t.access_token) {
    await query(`UPDATE connectors SET test_status = 'error', test_message = $3, last_tested_at = now()
                  WHERE user_id = $1 AND type = 'm365' AND config->>'tenantId' = $2`,
      [userId, tenantId, 'Opnieuw inloggen nodig: ' + String(t.error_description ?? t.error ?? '').split('\n')[0].slice(0, 200)]);
    throw new Error('Microsoft 365-login verlopen; koppel de tenant opnieuw');
  }
  if (t.refresh_token && t.refresh_token !== refresh_token) {
    await query(`UPDATE connectors SET credentials_enc = $3, test_status = 'ok', last_tested_at = now()
                  WHERE user_id = $1 AND type = 'm365' AND config->>'tenantId' = $2`,
      [userId, tenantId, encrypt(JSON.stringify({ refresh_token: t.refresh_token }))]);
  }
  await query(`UPDATE connectors SET test_message = $3 WHERE user_id = $1 AND type = 'm365' AND config->>'tenantId' = $2`,
    [userId, tenantId, limited ? 'Beperkte rechten: koppel opnieuw om mail, agenda en SharePoint te beheren' : null]).catch(() => { /* optional */ });
  return String(t.access_token);
}

/**
 * Microsoft 365 is opt-in per agent: config.agent_access maps agent id -> 'read' | 'write'; no entry = no access.
 * A run without agents (the owner's own main Claude) gets 'write'. With several agents in the run the lowest
 * level counts; null = leave the tenant out of this run.
 */
export function m365RunMode(accessRaw: unknown, agentIds: string[]): 'read' | 'write' | null {
  if (!agentIds.length) return 'write';
  const access = (accessRaw ?? {}) as Record<string, string>;
  let mode: 'read' | 'write' = 'write';
  for (const id of agentIds) {
    if (access[id] === 'read') mode = 'read';
    else if (access[id] !== 'write') return null;
  }
  return mode;
}
