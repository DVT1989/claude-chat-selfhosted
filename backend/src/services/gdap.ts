/**
 * GDAP helpdesk link (Example Co as CSP partner): helpdesk actions in customer tenants.
 * Entra app "Example Helpdesk" (multi-tenant public client). One device-code login (Partner Center user_impersonation)
 * gives a refresh token that is stored encrypted; with it we get a Graph token per customer tenant (consent per
 * customer is granted through the Partner Center API on first use).
 * Claude never gets a token: only a per-run token for the loopback proxy in routes/gdap.ts. Reading is free; every
 * change is first a proposal that the owner approves (button in chat or Telegram). Only fixed Graph calls exist
 * (allowlist in graphCallAllowed), so delete, roles, Conditional Access and tenant settings are impossible in code.
 */
import { dlTrack, dlFinish } from './deviceLoginRegistry';
import { randomBytes, randomInt } from 'crypto';
import { query } from '../db';
import { redis } from '../redis';
import { encrypt, decrypt } from './crypto';
import { auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { sendPushToUser } from './pushNotifications';
import * as tg from './telegram/api';

export const GDAP_APP_ID = process.env.GDAP_APP_ID ?? '';
export const GDAP_HOME_TENANT = process.env.GDAP_HOME_TENANT ?? '';
const OWNER_EMAILS = () => (process.env.GDAP_OWNER_EMAILS ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
const loginBase = () => process.env.GDAP_LOGIN_BASE ?? 'https://login.microsoftonline.com';
const graphBase = () => process.env.GDAP_GRAPH_BASE ?? 'https://graph.microsoft.com';
const pcBase = () => process.env.GDAP_PARTNER_BASE ?? 'https://api.partnercenter.microsoft.com';
const PC_SCOPE = 'https://api.partnercenter.microsoft.com/user_impersonation offline_access';
const GRAPH_GRANTS = ['User.Read', 'User.ReadWrite.All', 'Group.ReadWrite.All', 'Directory.Read.All', 'Organization.Read.All', 'User-PasswordProfile.ReadWrite.All'];
const GRAPH_SCOPE = GRAPH_GRANTS.map((s) => `https://graph.microsoft.com/${s}`).join(' ');
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const enc = encodeURIComponent;
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------- who may use it
export async function isGdapOwner(userId: string): Promise<boolean> {
  const r = await query<{ email: string; is_active: boolean }>('SELECT email, is_active FROM users WHERE id = $1', [userId]);
  const u = r.rows[0];
  return !!u && u.is_active && OWNER_EMAILS().includes(String(u.email).toLowerCase());
}

// ---------- device-code login
export interface GdapLogin { userCode: string; verificationUri: string; expiresAt: string }
type Pending = { status: 'pending' | 'done' | 'error'; message?: string; account?: string; login: GdapLogin };
const pending = new Map<string, Pending>();

async function form(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body), signal: AbortSignal.timeout(20_000) });
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}
function claims(token: string): Record<string, unknown> {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>; } catch { return {}; }
}

async function saveAccount(userId: string, t: Record<string, unknown>): Promise<string> {
  const c = claims(String(t.access_token));
  const account = String(c.upn ?? c.unique_name ?? c.preferred_username ?? '').toLowerCase();
  if (String(c.tid ?? '') !== GDAP_HOME_TENANT) throw new Error('Log in met je Example-account (verkeerde tenant).');
  if (!OWNER_EMAILS().includes(account)) throw new Error('Alleen het account van de eigenaar mag deze koppeling gebruiken.');
  if (!t.refresh_token) throw new Error('Microsoft gaf geen refresh token terug.');
  const creds = encrypt(JSON.stringify({ refresh_token: t.refresh_token }));
  const config = { tenantId: GDAP_HOME_TENANT, account };
  const upd = await query(`UPDATE connectors SET config = $2::jsonb, credentials_enc = $3, is_active = true, test_status = 'ok', test_message = NULL, last_tested_at = now(), updated_at = now()
                            WHERE user_id = $1 AND type = 'gdap'`, [userId, JSON.stringify(config), creds]);
  if (!upd.rowCount) {
    await query(`INSERT INTO connectors (user_id, name, type, config, credentials_enc, is_active, test_status, last_tested_at)
                 VALUES ($1, 'GDAP Helpdesk', 'gdap', $2::jsonb, $3, true, 'ok', now())`, [userId, JSON.stringify(config), creds]);
  }
  dropCaches();
  return account;
}

export async function startGdapLogin(userId: string): Promise<GdapLogin> {
  if (!(await isGdapOwner(userId))) throw new AppError(403, 'Alleen de eigenaar kan deze koppeling maken');
  const d = await form(`${loginBase()}/${GDAP_HOME_TENANT}/oauth2/v2.0/devicecode`, { client_id: GDAP_APP_ID, scope: PC_SCOPE });
  if (!d.device_code) throw new AppError(502, String(d.error_description ?? 'Microsoft gaf geen code terug').split('\n')[0]);
  const login: GdapLogin = {
    userCode: String(d.user_code), verificationUri: String(d.verification_uri ?? 'https://microsoft.com/devicelogin'),
    expiresAt: new Date(Date.now() + Number(d.expires_in ?? 900) * 1000).toISOString(),
  };
  const state: Pending = { status: 'pending', login };
  pending.set(userId, state);
  dlTrack(login.userCode);
  const interval = Number(d.interval ?? 5) * 1000;
  void (async () => {
    while (pending.get(userId) === state && Date.now() < Date.parse(login.expiresAt)) {
      await sleep(interval);
      const t = await form(`${loginBase()}/${GDAP_HOME_TENANT}/oauth2/v2.0/token`, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: GDAP_APP_ID, device_code: String(d.device_code) })
        .catch(() => ({ error: 'network' }) as Record<string, unknown>);
      if (t.access_token) {
        try { state.account = await saveAccount(userId, t); state.status = 'done'; dlFinish(login.userCode, true); } catch (e) { state.status = 'error'; dlFinish(login.userCode, false); state.message = (e as Error).message; }
        return;
      }
      if (t.error && !['authorization_pending', 'slow_down', 'network'].includes(String(t.error))) {
        state.status = 'error'; dlFinish(login.userCode, false); state.message = String(t.error_description ?? t.error).split('\n')[0]; return;
      }
    }
    if (state.status === 'pending') { state.status = 'error'; dlFinish(login.userCode, false); state.message = 'De code is verlopen. Probeer het opnieuw.'; }
  })();
  return login;
}
export const gdapLoginStatus = (userId: string) => pending.get(userId) ?? null;

// ---------- tokens (never leave this file)
const locks = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  locks.set(key, next);
  void next.finally(() => { if (locks.get(key) === next) locks.delete(key); }).catch(() => undefined);
  return next;
}
const tokenCache = new Map<string, { token: string; until: number }>();
const customerCache = new Map<string, { at: number; list: Customer[] }>();
export function dropCaches(): void { tokenCache.clear(); customerCache.clear(); }

/** Redeem the stored refresh token (serial per connector: Microsoft rotates it) and store the new one. */
function redeem(connectorId: string, tenant: string, scope: string): Promise<Record<string, unknown>> {
  return serial(`rt:${connectorId}`, async () => {
    const row = (await query<{ credentials_enc: string | null; is_active: boolean }>(`SELECT credentials_enc, is_active FROM connectors WHERE id = $1 AND type = 'gdap'`, [connectorId])).rows[0];
    if (!row?.credentials_enc || !row.is_active) throw new AppError(409, 'GDAP-koppeling is niet actief; log opnieuw in (Instellingen > Koppelingen)');
    const { refresh_token } = JSON.parse(decrypt(row.credentials_enc)) as { refresh_token?: string };
    if (!refresh_token) throw new AppError(409, 'GDAP-koppeling is onvolledig; log opnieuw in');
    const t = await form(`${loginBase()}/${tenant}/oauth2/v2.0/token`, { grant_type: 'refresh_token', client_id: GDAP_APP_ID, refresh_token, scope });
    if (t.refresh_token && t.refresh_token !== refresh_token) {
      await query('UPDATE connectors SET credentials_enc = $2, last_tested_at = now(), updated_at = now() WHERE id = $1', [connectorId, encrypt(JSON.stringify({ refresh_token: t.refresh_token }))]);
    }
    return t;
  });
}
const LOGIN_EXPIRED = /AADSTS(70000|70008|700082|50173|50076|50079|54005)|invalid_grant/i;
const CONSENT_NEEDED = /AADSTS(65001|650051|650052|650056|700016|500011|90094|65004)|consent|not found in the directory/i;
const errText = (t: Record<string, unknown>) => String(t.error_description ?? t.error ?? '').split('\n')[0];

async function partnerToken(connectorId: string): Promise<string> {
  const k = `pc:${connectorId}`, c = tokenCache.get(k);
  if (c && c.until > Date.now()) return c.token;
  const t = await redeem(connectorId, GDAP_HOME_TENANT, PC_SCOPE);
  if (!t.access_token) {
    await query(`UPDATE connectors SET test_status = 'error', test_message = $2 WHERE id = $1`, [connectorId, 'Opnieuw inloggen nodig: ' + errText(t).slice(0, 200)]).catch(() => undefined);
    throw new AppError(409, 'GDAP-login verlopen; log opnieuw in (Instellingen > Koppelingen)');
  }
  tokenCache.set(k, { token: String(t.access_token), until: Date.now() + 45 * 60_000 });
  return String(t.access_token);
}

async function grantConsent(connectorId: string, tenant: string): Promise<void> {
  const r = await fetch(`${pcBase()}/v1/customers/${tenant}/applicationconsents`, {
    method: 'POST', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${await partnerToken(connectorId)}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ applicationId: GDAP_APP_ID, displayName: 'Example Helpdesk', applicationGrants: [{ enterpriseApplicationId: '00000003-0000-0000-c000-000000000000', scope: GRAPH_GRANTS.join(',') }] }),
  });
  if (r.status !== 201 && r.status !== 200 && r.status !== 409) throw new AppError(502, `Toestemming bij de klant instellen mislukt (Partner Center ${r.status}): ${(await r.text()).slice(0, 200)}`);
}

/** Graph access token for one customer tenant; grants consent on first use. */
async function customerToken(connectorId: string, tenant: string): Promise<string> {
  if (!GUID_RE.test(tenant) || tenant.toLowerCase() === GDAP_HOME_TENANT) throw new AppError(400, 'Ongeldige klanttenant');
  const k = `${connectorId}:${tenant}`, c = tokenCache.get(k);
  if (c && c.until > Date.now()) return c.token;
  let t = await redeem(connectorId, tenant, GRAPH_SCOPE);
  if (!t.access_token && !LOGIN_EXPIRED.test(errText(t)) && CONSENT_NEEDED.test(errText(t))) {
    await grantConsent(connectorId, tenant);
    for (let i = 0; i < 9 && !t.access_token; i++) { await sleep(8000); t = await redeem(connectorId, tenant, GRAPH_SCOPE); }
  }
  if (!t.access_token) {
    const expired = LOGIN_EXPIRED.test(errText(t));
    throw new AppError(expired ? 409 : 502, expired ? 'GDAP-login verlopen; log opnieuw in (Instellingen > Koppelingen)' : `Geen toegang tot deze klant: ${errText(t).slice(0, 200)}`);
  }
  tokenCache.set(k, { token: String(t.access_token), until: Date.now() + 45 * 60_000 });
  return String(t.access_token);
}

// ---------- customers
export interface Customer { tenantId: string; name: string; domain: string | null }
export async function listCustomers(connectorId: string): Promise<Customer[]> {
  const c = customerCache.get(connectorId);
  if (c && Date.now() - c.at < 10 * 60_000) return c.list;
  const out: Customer[] = [];
  let url: string | null = `${pcBase()}/v1/customers?size=200`;
  let headers: Record<string, string> = {};
  for (let page = 0; url && page < 10; page++) {
    const r: Response = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${await partnerToken(connectorId)}`, Accept: 'application/json', ...headers } });
    if (!r.ok) throw new AppError(502, `Klantenlijst ophalen mislukt (Partner Center ${r.status}): ${(await r.text()).slice(0, 200)}`);
    const j = (await r.json()) as { items?: Array<{ id?: string; companyProfile?: { tenantId?: string; companyName?: string; domain?: string } }>; links?: { next?: { uri?: string; headers?: Array<{ key: string; value: string }> } } };
    for (const it of j.items ?? []) {
      const tid = String(it.companyProfile?.tenantId ?? it.id ?? '');
      if (GUID_RE.test(tid)) out.push({ tenantId: tid.toLowerCase(), name: it.companyProfile?.companyName ?? tid, domain: it.companyProfile?.domain ?? null });
    }
    const nx = j.links?.next;
    url = nx?.uri ? (nx.uri.startsWith('http') ? nx.uri : `${pcBase()}/${nx.uri.replace(/^\//, '')}`) : null;
    headers = Object.fromEntries((nx?.headers ?? []).map((h) => [h.key, h.value]));
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'nl'));
  customerCache.set(connectorId, { at: Date.now(), list: out });
  return out;
}

/** GUID, domain or (part of) the company name -> one customer. Own tenant and unknown tenants are refused. */
export async function resolveTenant(connectorId: string, ref: unknown): Promise<Customer> {
  const r = String(ref ?? '').trim().toLowerCase();
  if (!r) throw new AppError(400, 'tenantId ontbreekt (gebruik /customers)');
  const list = await listCustomers(connectorId);
  const hit = list.filter((c) => c.tenantId === r || (c.domain ?? '').toLowerCase() === r);
  const found = hit.length ? hit : list.filter((c) => c.name.toLowerCase().includes(r));
  if (found.length === 1) return found[0];
  throw new AppError(found.length ? 409 : 404, found.length ? `Meerdere klanten passen bij "${r}": ${found.slice(0, 6).map((c) => c.name).join(', ')}` : `Klant "${r}" staat niet in je klantenlijst (/customers)`);
}

// ---------- Graph: fixed calls only
const G = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ALLOW: Array<[string, RegExp]> = [
  ['GET', /^\/organization(\?[^#]*)?$/],
  ['GET', /^\/subscribedSkus(\?[^#]*)?$/],
  ['GET', /^\/users(\?[^#]*)?$/],
  ['GET', /^\/users\/[^/?#]+(\?[^#]*)?$/],
  ['GET', new RegExp(`^/users/${G}/(memberOf|transitiveMemberOf)(/microsoft\\.graph\\.(group|directoryRole))?(\\?[^#]*)?$`, 'i')],
  ['GET', /^\/groups(\?[^#]*)?$/],
  ['GET', new RegExp(`^/groups/${G}(\\?[^#]*)?$`, 'i')],
  ['GET', new RegExp(`^/groups/${G}/members(\\?[^#]*)?$`, 'i')],
  ['POST', /^\/users$/],
  ['PATCH', new RegExp(`^/users/${G}$`, 'i')],
  ['POST', new RegExp(`^/users/${G}/revokeSignInSessions$`, 'i')],
  ['POST', new RegExp(`^/users/${G}/assignLicense$`, 'i')],
  ['POST', new RegExp(`^/groups/${G}/members/\\$ref$`, 'i')],
];
const CREATE_KEYS = new Set(['accountEnabled', 'displayName', 'givenName', 'surname', 'mailNickname', 'userPrincipalName', 'passwordProfile', 'usageLocation', 'jobTitle', 'department', 'companyName', 'officeLocation']);
function checkBody(method: string, path: string, body: unknown): void {
  const b = (body ?? {}) as Record<string, unknown>;
  const keys = Object.keys(b);
  if (method === 'PATCH') {
    const ok = (keys.length === 1 && keys[0] === 'passwordProfile') || (keys.length === 1 && keys[0] === 'usageLocation' && /^[A-Z]{2}$/.test(String(b.usageLocation)));
    if (!ok) throw new Error('Geblokkeerd: alleen wachtwoord en gebruikslocatie mogen gewijzigd worden');
  } else if (method === 'POST' && path === '/users') {
    if (keys.some((k) => !CREATE_KEYS.has(k))) throw new Error('Geblokkeerd: onbekend veld bij aanmaken account');
  } else if (path.endsWith('/assignLicense')) {
    const add = b.addLicenses as Array<{ skuId?: string }> | undefined;
    if (keys.some((k) => k !== 'addLicenses' && k !== 'removeLicenses') || !Array.isArray(add) || (b.removeLicenses as unknown[] | undefined)?.length || add.some((a) => !GUID_RE.test(String(a.skuId)) || Object.keys(a).length !== 1)) throw new Error('Geblokkeerd: alleen licenties toevoegen');
  } else if (path.endsWith('/members/$ref')) {
    if (keys.length !== 1 || !new RegExp(`^${reEsc(graphBase())}/v1\\.0/directoryObjects/${G}$`, 'i').test(String(b['@odata.id']))) throw new Error('Geblokkeerd: ongeldige groepslidmaatschap-aanvraag');
  }
}
export function graphCallAllowed(method: string, path: string, body?: unknown): boolean {
  if (path.includes('..') || path.includes('//') || path.includes('\\')) return false;
  if (!ALLOW.some(([m, re]) => m === method && re.test(path))) return false;
  try { checkBody(method, path, body); return true; } catch { return false; }
}

type GJson = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
async function gcall(connectorId: string, tenant: string, method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<GJson> {
  if (!graphCallAllowed(method, path, body)) throw new AppError(403, `Geblokkeerd: ${method} ${path.split('?')[0]} is niet toegestaan`);
  const call = async () => fetch(`${graphBase()}/v1.0${path}`, {
    method, signal: AbortSignal.timeout(40_000), body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${await customerToken(connectorId, tenant)}`, 'Content-Type': 'application/json', ConsistencyLevel: 'eventual' },
  });
  let r = await call();
  if (r.status === 401) { tokenCache.delete(`${connectorId}:${tenant}`); r = await call(); }
  const j = (r.status === 204 ? {} : await r.json().catch(() => ({}))) as GJson;
  if (!r.ok) throw new AppError(r.status === 404 ? 404 : r.status === 403 ? 403 : r.status === 400 ? 400 : 502, `Graph: ${String(j.error?.message ?? `HTTP ${r.status}`).slice(0, 300)}`);
  return j;
}
async function gall(connectorId: string, tenant: string, path: string, max = 500): Promise<GJson[]> {
  const out: GJson[] = [];
  let next: string | null = path;
  while (next && out.length < max) {
    const j: GJson = await gcall(connectorId, tenant, 'GET', next);
    out.push(...((j.value as GJson[]) ?? []));
    next = j['@odata.nextLink'] ? String(j['@odata.nextLink']).replace(new RegExp(`^${reEsc(graphBase())}/v1\\.0`), '') : null;
  }
  return out.slice(0, max);
}

// ---------- reads (free)
const USER_SEL = 'id,displayName,userPrincipalName,mail,accountEnabled,userType,jobTitle,department,companyName,officeLocation,usageLocation,assignedLicenses,licenseAssignmentStates,onPremisesSyncEnabled,createdDateTime';
const userRow = (u: GJson) => ({ id: u.id, displayName: u.displayName, upn: u.userPrincipalName, mail: u.mail ?? null, enabled: u.accountEnabled, type: u.userType, jobTitle: u.jobTitle ?? null, department: u.department ?? null, usageLocation: u.usageLocation ?? null, licenses: (u.assignedLicenses ?? []).map((l: GJson) => l.skuId), synced: !!u.onPremisesSyncEnabled, created: u.createdDateTime });
const lit = (s: string) => s.replace(/'/g, "''");
const noQuote = (s: string) => s.replace(/["\\]/g, ' ').trim();

export async function readUsers(cid: string, tenant: string, search?: string, top = 50) {
  const q = (search ?? '').trim();
  const sel = `$select=${USER_SEL}&$top=${Math.min(Math.max(top, 1), 100)}&$count=true`;
  const path = q ? `/users?${sel}&$search=${enc(`"displayName:${noQuote(q)}" OR "userPrincipalName:${noQuote(q)}" OR "mail:${noQuote(q)}"`)}` : `/users?${sel}&$orderby=displayName`;
  const j = await gcall(cid, tenant, 'GET', path);
  return ((j.value as GJson[]) ?? []).map(userRow);
}
export async function readUser(cid: string, tenant: string, ref: string) {
  const u = await getUser(cid, tenant, ref);
  const groups = await gall(cid, tenant, `/users/${u.id}/memberOf/microsoft.graph.group?$select=id,displayName,groupTypes,securityEnabled,mailEnabled,isAssignableToRole,membershipRule&$top=200`);
  const blocked = await roleBlock(cid, tenant, u.id);
  return {
    ...userRow(u), hasDirectoryRole: !!blocked, roleNote: blocked,
    directLicenses: directSkus(u), groups: groups.map((g) => ({ id: g.id, name: g.displayName, dynamic: (g.groupTypes ?? []).includes('DynamicMembership'), roleGroup: !!g.isAssignableToRole })),
  };
}
export async function readGroups(cid: string, tenant: string, search?: string) {
  const q = (search ?? '').trim();
  const path = `/groups?$select=id,displayName,description,groupTypes,securityEnabled,mailEnabled,isAssignableToRole,membershipRule&$top=100&$count=true${q ? `&$search=${enc(`"displayName:${noQuote(q)}"`)}` : '&$orderby=displayName'}`;
  const j = await gcall(cid, tenant, 'GET', path);
  return ((j.value as GJson[]) ?? []).map((g) => ({ id: g.id, name: g.displayName, description: g.description ?? null, dynamic: (g.groupTypes ?? []).includes('DynamicMembership'), m365: (g.groupTypes ?? []).includes('Unified'), security: !!g.securityEnabled, mail: !!g.mailEnabled, roleGroup: !!g.isAssignableToRole }));
}
export async function readGroupMembers(cid: string, tenant: string, id: string) {
  if (!GUID_RE.test(id)) throw new AppError(400, 'Groep-id moet een GUID zijn (zie /groups)');
  const m = await gall(cid, tenant, `/groups/${id}/members?$select=id,displayName,userPrincipalName&$top=100`, 300);
  return m.map((x) => ({ id: x.id, name: x.displayName, upn: x.userPrincipalName ?? null }));
}
export async function readLicenses(cid: string, tenant: string) {
  const j = await gcall(cid, tenant, 'GET', '/subscribedSkus?$select=skuId,skuPartNumber,consumedUnits,prepaidUnits,capabilityStatus');
  return ((j.value as GJson[]) ?? []).map((s) => ({ skuId: String(s.skuId), name: String(s.skuPartNumber), used: s.consumedUnits as number, total: (s.prepaidUnits?.enabled ?? 0) as number, free: (s.prepaidUnits?.enabled ?? 0) - (s.consumedUnits ?? 0), status: s.capabilityStatus }));
}

// ---------- guards
async function getUser(cid: string, tenant: string, ref: string): Promise<GJson> {
  const r = String(ref ?? '').trim();
  if (!r || r.length > 254 || /[\s/\\?#]/.test(r)) throw new AppError(400, 'Gebruiker ontbreekt of is ongeldig (UPN of id)');
  return gcall(cid, tenant, 'GET', `/users/${enc(r)}?$select=${USER_SEL}`);
}
/** Reason string when the account holds a directory role (directly or through a role group); null = no role. Fails closed. */
async function roleBlock(cid: string, tenant: string, userId: string): Promise<string | null> {
  try {
    const roles = await gall(cid, tenant, `/users/${userId}/transitiveMemberOf/microsoft.graph.directoryRole?$select=id,displayName`, 100);
    if (roles.length) return `heeft een beheerdersrol (${roles.slice(0, 3).map((r) => r.displayName).join(', ')})`;
    const groups = await gall(cid, tenant, `/users/${userId}/transitiveMemberOf/microsoft.graph.group?$select=id,displayName,isAssignableToRole&$top=200`, 1000);
    const rg = groups.find((g) => g.isAssignableToRole === true);
    if (rg) return `is lid van een rolgroep (${rg.displayName})`;
    return null;
  } catch (e) { return `rol-controle mislukt (${(e as Error).message.slice(0, 120)})`; }
}
const directSkus = (u: GJson): string[] => [...new Set(((u.licenseAssignmentStates ?? []) as GJson[]).filter((s) => !s.assignedByGroup).map((s) => String(s.skuId)))];

// ---------- proposals
export type GdapAction = 'reset_password' | 'revoke_sessions' | 'create_user_copy' | 'add_group' | 'assign_license';
export const GDAP_ACTIONS: GdapAction[] = ['reset_password', 'revoke_sessions', 'create_user_copy', 'add_group', 'assign_license'];
export interface Proposal {
  id: string; user_id: string; connector_id: string; conversation_id: string | null; action: GdapAction; tenant_id: string; tenant_name: string;
  summary: string; details: string[]; payload: GJson; status: 'pending' | 'running' | 'done' | 'failed' | 'rejected' | 'expired';
  result: string | null; created_at: string; expires_at: string;
}
const EXPIRE_HOURS = 12;

export async function ensureGdapSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS gdap_proposals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connector_id UUID NOT NULL, conversation_id UUID,
    action TEXT NOT NULL, tenant_id TEXT NOT NULL, tenant_name TEXT NOT NULL,
    summary TEXT NOT NULL, details JSONB NOT NULL DEFAULT '[]'::jsonb, payload JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', result TEXT, decided_at TIMESTAMPTZ,
    notices JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '${EXPIRE_HOURS} hours')`);
  await query('CREATE INDEX IF NOT EXISTS gdap_proposals_user_idx ON gdap_proposals (user_id, created_at DESC)');
  await query("UPDATE gdap_proposals SET status = 'failed', result = 'Onderbroken door een herstart; controleer de klant voordat je het opnieuw voorstelt' WHERE status = 'running'");
}

function genPassword(): string {
  const sets = ['ABCDEFGHJKMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!#$%&*+-=?@'];
  const all = sets.join('');
  const chars = sets.map((s) => s[randomInt(s.length)]);
  while (chars.length < 16) chars.push(all[randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

async function requireNoRole(cid: string, tenant: string, u: GJson, what = 'Dit account'): Promise<void> {
  const why = await roleBlock(cid, tenant, String(u.id));
  if (why) throw new AppError(403, `Geblokkeerd: ${what} (${u.userPrincipalName}) ${why}. Acties op beheerdersaccounts doe je niet via deze koppeling.`);
}

export interface Plan { summary: string; details: string[]; payload: GJson }
/** Validate and resolve everything; nothing is changed. Throws AppError when blocked or unclear. */
export async function prepareAction(cid: string, tenant: Customer, action: GdapAction, p: GJson): Promise<Plan> {
  const t = tenant.tenantId;
  const who = (u: GJson) => `${u.displayName} (${u.userPrincipalName})`;
  switch (action) {
    case 'reset_password': {
      const u = await getUser(cid, t, p.user); await requireNoRole(cid, t, u);
      return { summary: `Wachtwoord resetten voor ${who(u)}`, details: ['Er komt een tijdelijk wachtwoord dat jij na goedkeuring in beeld krijgt', 'De gebruiker moet het bij de volgende login wijzigen'], payload: { userId: u.id, upn: u.userPrincipalName, name: u.displayName } };
    }
    case 'revoke_sessions': {
      const u = await getUser(cid, t, p.user); await requireNoRole(cid, t, u);
      return { summary: `Sessies intrekken voor ${who(u)}`, details: ['Alle aangemelde sessies worden beëindigd; de gebruiker moet opnieuw inloggen'], payload: { userId: u.id, upn: u.userPrincipalName, name: u.displayName } };
    }
    case 'add_group': {
      const u = await getUser(cid, t, p.user); await requireNoRole(cid, t, u);
      const g = await resolveGroup(cid, t, p.group);
      return { summary: `${who(u)} toevoegen aan groep "${g.displayName}"`, details: [], payload: { userId: u.id, upn: u.userPrincipalName, name: u.displayName, groupId: g.id, groupName: g.displayName } };
    }
    case 'assign_license': {
      const u = await getUser(cid, t, p.user); await requireNoRole(cid, t, u);
      const sku = await resolveSku(cid, t, p.sku);
      if ((u.assignedLicenses ?? []).some((l: GJson) => String(l.skuId).toLowerCase() === sku.skuId.toLowerCase())) throw new AppError(409, `${u.userPrincipalName} heeft deze licentie al`);
      const loc = u.usageLocation ? null : String(p.usageLocation ?? 'NL').toUpperCase();
      if (loc && !/^[A-Z]{2}$/.test(loc)) throw new AppError(400, 'usageLocation moet een landcode van 2 letters zijn (bijv. NL)');
      return { summary: `Licentie ${sku.name} toewijzen aan ${who(u)}`, details: [`Vrij: ${sku.free} van ${sku.total}`, ...(loc ? [`Gebruikslocatie ontbreekt en wordt ingesteld op ${loc}`] : [])], payload: { userId: u.id, upn: u.userPrincipalName, name: u.displayName, skuId: sku.skuId, skuName: sku.name, setLocation: loc } };
    }
    case 'create_user_copy': {
      const src = await getUser(cid, t, p.from);
      await requireNoRole(cid, t, src, 'Het voorbeeldaccount');
      const displayName = String(p.displayName ?? '').trim();
      const upn = String(p.userPrincipalName ?? '').trim().toLowerCase();
      if (displayName.length < 2 || displayName.length > 120) throw new AppError(400, 'displayName ontbreekt');
      if (!/^[a-z0-9._-]{1,64}@[a-z0-9.-]+\.[a-z]{2,}$/.test(upn)) throw new AppError(400, 'userPrincipalName is ongeldig (naam@domein)');
      const org = await gcall(cid, t, 'GET', '/organization?$select=verifiedDomains');
      const domains = ((org.value?.[0]?.verifiedDomains ?? []) as GJson[]).map((d) => String(d.name).toLowerCase());
      if (!domains.includes(upn.split('@')[1])) throw new AppError(400, `Domein ${upn.split('@')[1]} is niet geverifieerd bij deze klant (kies uit: ${domains.slice(0, 6).join(', ')})`);
      const exists = await gcall(cid, t, 'GET', `/users/${enc(upn)}?$select=id`).then(() => true).catch((e: AppError) => (e.statusCode === 404 ? false : Promise.reject(e)));
      if (exists) throw new AppError(409, `${upn} bestaat al`);
      const memberOf = await gall(cid, t, `/users/${src.id}/memberOf/microsoft.graph.group?$select=id,displayName,groupTypes,securityEnabled,mailEnabled,isAssignableToRole,membershipRule,onPremisesSyncEnabled&$top=200`);
      const groups: Array<{ id: string; name: string }> = []; const skipped: string[] = [];
      for (const g of memberOf) {
        const why = groupBlock(g);
        if (why) skipped.push(`${g.displayName} (${why})`); else groups.push({ id: g.id, name: g.displayName });
      }
      const skus = await readLicenses(cid, t);
      const licenses: Array<{ skuId: string; name: string }> = [];
      for (const id of directSkus(src)) {
        const s = skus.find((x) => x.skuId.toLowerCase() === id.toLowerCase());
        if (!s) skipped.push(`licentie ${id} (onbekend)`);
        else if (s.free < 1) skipped.push(`licentie ${s.name} (geen vrije licenties)`);
        else licenses.push({ skuId: s.skuId, name: s.name });
      }
      const usageLocation = src.usageLocation ?? 'NL';
      const profile: GJson = {}; for (const k of ['jobTitle', 'department', 'companyName', 'officeLocation']) if (src[k]) profile[k] = src[k];
      const parts = displayName.split(/\s+/);
      return {
        summary: `Account ${upn} aanmaken als kopie van ${who(src)}`,
        details: [`Naam: ${displayName}`, `Groepen (${groups.length}): ${groups.map((g) => g.name).join(', ') || 'geen'}`, `Licenties (${licenses.length}): ${licenses.map((l) => l.name).join(', ') || 'geen'}`, `Gebruikslocatie: ${usageLocation}`, 'Geen beheerdersrollen; tijdelijk wachtwoord (wijzigen bij eerste login)', ...(skipped.length ? [`Overgeslagen: ${skipped.join('; ')}`] : [])],
        payload: { sourceId: src.id, sourceUpn: src.userPrincipalName, displayName, upn, givenName: parts.length > 1 ? parts[0] : undefined, surname: parts.length > 1 ? parts.slice(1).join(' ') : undefined, usageLocation, profile, groups, licenses, skipped },
      };
    }
    default: throw new AppError(400, `Onbekende actie. Kies uit: ${GDAP_ACTIONS.join(', ')}`);
  }
}
/** Why a group may not be touched (role groups, dynamic, synced, mail-only lists); null = fine. */
function groupBlock(g: GJson): string | null {
  if (g.isAssignableToRole === true) return 'rolgroep';
  if ((g.groupTypes ?? []).includes('DynamicMembership') || g.membershipRule) return 'dynamisch lidmaatschap';
  if (g.onPremisesSyncEnabled === true) return 'gesynchroniseerd vanaf on-premises';
  if (!g.securityEnabled && !(g.groupTypes ?? []).includes('Unified')) return 'distributielijst, via Exchange';
  return null;
}
async function resolveGroup(cid: string, t: string, ref: unknown): Promise<GJson> {
  const r = String(ref ?? '').trim();
  if (!r || r.length > 256) throw new AppError(400, 'Groep ontbreekt (naam of id)');
  const sel = 'id,displayName,groupTypes,securityEnabled,mailEnabled,isAssignableToRole,membershipRule,onPremisesSyncEnabled';
  const found = GUID_RE.test(r) ? [await gcall(cid, t, 'GET', `/groups/${r}?$select=${sel}`)] : ((await gcall(cid, t, 'GET', `/groups?$select=${sel}&$filter=${enc(`displayName eq '${lit(r)}'`)}&$count=true`)).value as GJson[]);
  if (found.length !== 1) throw new AppError(found.length ? 409 : 404, found.length ? `Meerdere groepen met de naam "${r}"; gebruik het id` : `Groep "${r}" niet gevonden`);
  const why = groupBlock(found[0]);
  if (why) throw new AppError(403, `Geblokkeerd: groep "${found[0].displayName}" is ${why}`);
  return found[0];
}
async function resolveSku(cid: string, t: string, ref: unknown) {
  const r = String(ref ?? '').trim().toLowerCase();
  const all = await readLicenses(cid, t);
  const hit = all.filter((s) => s.skuId.toLowerCase() === r || s.name.toLowerCase() === r);
  if (hit.length !== 1) throw new AppError(hit.length ? 409 : 404, `Licentie "${r}" niet gevonden; kies uit /licenses`);
  if (hit[0].free < 1) throw new AppError(409, `Geen vrije licenties voor ${hit[0].name}`);
  return hit[0];
}

export async function createProposal(o: { userId: string; connectorId: string; conversationId: string | null }, tenant: Customer, action: GdapAction, params: GJson): Promise<Proposal> {
  const pend = Number((await query<{ n: string }>("SELECT count(*) AS n FROM gdap_proposals WHERE user_id = $1 AND status = 'pending' AND expires_at > now()", [o.userId])).rows[0].n);
  if (pend >= 10) throw new AppError(429, 'Er staan al 10 voorstellen te wachten op goedkeuring');
  const hour = Number((await query<{ n: string }>("SELECT count(*) AS n FROM gdap_proposals WHERE user_id = $1 AND created_at > now() - interval '1 hour'", [o.userId])).rows[0].n);
  if (hour >= 30) throw new AppError(429, 'Te veel voorstellen in het afgelopen uur');
  const plan = await prepareAction(o.connectorId, tenant, action, params);
  const conv = o.conversationId && /^[0-9a-f-]{36}$/i.test(o.conversationId) ? o.conversationId : null;
  const ins = await query<{ id: string }>(
    `INSERT INTO gdap_proposals (user_id, connector_id, conversation_id, action, tenant_id, tenant_name, summary, details, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) RETURNING id`,
    [o.userId, o.connectorId, conv, action, tenant.tenantId, tenant.name, plan.summary, JSON.stringify(plan.details), JSON.stringify(plan.payload)]);
  const prop = await getProposal(ins.rows[0].id);
  await auditLog(o.userId, 'gdap.propose', 'gdap_proposal', prop.id, '127.0.0.1', { action, tenant: tenant.tenantId, customer: tenant.name, summary: plan.summary });
  void notifyOwner(prop).catch((e) => console.error('[gdap] notify failed:', (e as Error).message));
  return prop;
}

export async function getProposal(id: string, userId?: string): Promise<Proposal> {
  if (!GUID_RE.test(id)) throw new AppError(404, 'Voorstel niet gevonden');
  const r = await query<Proposal>('SELECT id, user_id, connector_id, conversation_id, action, tenant_id, tenant_name, summary, details, payload, status, result, created_at, expires_at FROM gdap_proposals WHERE id = $1' + (userId ? ' AND user_id = $2' : ''), userId ? [id, userId] : [id]);
  if (!r.rows[0]) throw new AppError(404, 'Voorstel niet gevonden');
  const p = r.rows[0];
  if (p.status === 'pending' && Date.parse(p.expires_at) <= Date.now()) { await query("UPDATE gdap_proposals SET status = 'expired' WHERE id = $1 AND status = 'pending'", [id]); p.status = 'expired'; }
  return p;
}
/** View for the card and for Claude: no payload, never a password. */
export const publicProposal = (p: Proposal) => ({ id: p.id, action: p.action, tenantId: p.tenant_id, customer: p.tenant_name, summary: p.summary, details: p.details, status: p.status, result: p.result, expiresAt: p.expires_at });

// ---------- Telegram (owner's own linked chat only) + push
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
async function ownerLink(userId: string): Promise<{ token: string; chatId: number } | null> {
  const l = (await query<{ bot_token_enc: string | null; chat_id: string | null }>(
    'SELECT bot_token_enc, chat_id FROM telegram_links WHERE user_id = $1 AND enabled = true AND bot_token_enc IS NOT NULL AND chat_id IS NOT NULL AND migrated_at IS NULL', [userId])).rows[0];
  return l?.bot_token_enc && l.chat_id ? { token: decrypt(l.bot_token_enc), chatId: Number(l.chat_id) } : null;
}
async function notifyOwner(p: Proposal): Promise<void> {
  await sendPushToUser(p.user_id, { title: 'Helpdeskactie wacht op goedkeuring', body: `${p.tenant_name}: ${p.summary}`.slice(0, 140), url: p.conversation_id ? `/chat/${p.conversation_id}` : '/', conversationId: p.conversation_id ?? undefined, tag: `gdap-${p.id}` }).catch(() => undefined);
  const link = await ownerLink(p.user_id);
  if (!link) return;
  const text = `<b>Helpdeskactie voor ${esc(p.tenant_name)}</b>\n${esc(p.summary)}${p.details.length ? '\n\n' + p.details.map((d) => '• ' + esc(d)).join('\n') : ''}`;
  const m = await tg.sendMessageKeyboard(link.token, link.chatId, text, [[{ text: '✅ Goedkeuren', callback_data: `gd:a:${p.id}` }, { text: '❌ Afwijzen', callback_data: `gd:r:${p.id}` }]]);
  await query('UPDATE gdap_proposals SET notices = $2::jsonb WHERE id = $1', [p.id, JSON.stringify([{ chatId: link.chatId, messageId: m.message_id }])]);
}
async function closeNotices(p: Proposal, line: string, extraHtml = ''): Promise<void> {
  const row = (await query<{ notices: Array<{ messageId: number }> }>('SELECT notices FROM gdap_proposals WHERE id = $1', [p.id])).rows[0];
  const link = await ownerLink(p.user_id);
  if (!row?.notices?.length || !link) return;
  for (const n of row.notices) await tg.editMessageText(link.token, link.chatId, n.messageId, `${esc(p.summary)}\n\n${esc(line)}${extraHtml}`).catch(() => undefined);
}

// ---------- decide + execute
export interface Decision { status: 'done' | 'failed' | 'rejected'; result: string; secret?: { label: string; value: string } }

export async function rejectProposal(id: string, userId: string, ip: string): Promise<Decision> {
  if (!(await isGdapOwner(userId))) throw new AppError(403, 'Alleen de eigenaar mag beslissen');
  const u = await query("UPDATE gdap_proposals SET status = 'rejected', decided_at = now(), result = 'Afgewezen' WHERE id = $1 AND user_id = $2 AND status = 'pending'", [id, userId]);
  const p = await getProposal(id, userId);
  if (!u.rowCount) throw new AppError(409, `Dit voorstel is al afgehandeld (${p.status})`);
  await auditLog(userId, 'gdap.reject', 'gdap_proposal', id, ip, { action: p.action, tenant: p.tenant_id });
  void closeNotices(p, '❌ Afgewezen');
  return { status: 'rejected', result: 'Afgewezen' };
}

export async function approveProposal(id: string, userId: string, ip: string, via: 'app' | 'telegram' = 'app'): Promise<Decision> {
  if (!(await isGdapOwner(userId))) throw new AppError(403, 'Alleen de eigenaar mag goedkeuren');
  const claim = await query("UPDATE gdap_proposals SET status = 'running', decided_at = now() WHERE id = $1 AND user_id = $2 AND status = 'pending' AND expires_at > now() RETURNING id", [id, userId]);
  const p = await getProposal(id, userId);
  if (!claim.rows[0]) throw new AppError(409, p.status === 'expired' ? 'Dit voorstel is verlopen; vraag Claude het opnieuw voor te stellen' : `Dit voorstel is al afgehandeld (${p.status})`);
  await auditLog(userId, 'gdap.approve', 'gdap_proposal', id, ip, { action: p.action, tenant: p.tenant_id, customer: p.tenant_name, via });
  let d: Decision;
  try {
    const r = await executeAction(p);
    d = { status: 'done', result: r.result, secret: r.secret };
    await auditLog(userId, `gdap.${p.action}`, 'gdap_proposal', id, ip, { tenant: p.tenant_id, customer: p.tenant_name, summary: p.summary, result: r.result, ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'onbekende fout';
    d = { status: 'failed', result: msg.slice(0, 600) };
    await auditLog(userId, `gdap.${p.action}`, 'gdap_proposal', id, ip, { tenant: p.tenant_id, customer: p.tenant_name, summary: p.summary, error: msg.slice(0, 300), ok: false });
  }
  await query('UPDATE gdap_proposals SET status = $2, result = $3 WHERE id = $1', [id, d.status, d.result]);
  void closeNotices(p, d.status === 'done' ? `✅ Uitgevoerd: ${d.result}` : `⚠️ Mislukt: ${d.result}`, d.secret && via === 'telegram' ? `\n${esc(d.secret.label)}: <tg-spoiler>${esc(d.secret.value)}</tg-spoiler>` : '');
  return d;
}

async function executeAction(p: Proposal): Promise<{ result: string; secret?: { label: string; value: string } }> {
  const cid = p.connector_id, t = p.tenant_id, pl = p.payload;
  if (!(await listCustomers(cid)).some((c) => c.tenantId === t)) throw new AppError(403, 'Deze tenant staat niet meer in de klantenlijst');
  // re-check at the moment of execution (state may have changed since the proposal)
  const target = pl.userId ?? pl.sourceId;
  const tu = await gcall(cid, t, 'GET', `/users/${target}?$select=id,userPrincipalName`);
  await requireNoRole(cid, t, tu, pl.userId ? 'Dit account' : 'Het voorbeeldaccount');
  switch (p.action) {
    case 'reset_password': {
      const password = genPassword();
      await gcall(cid, t, 'PATCH', `/users/${pl.userId}`, { passwordProfile: { forceChangePasswordNextSignIn: true, password } });
      return { result: `Wachtwoord van ${pl.upn} is gereset; wijzigen bij volgende login`, secret: { label: `Tijdelijk wachtwoord voor ${pl.upn}`, value: password } };
    }
    case 'revoke_sessions':
      await gcall(cid, t, 'POST', `/users/${pl.userId}/revokeSignInSessions`, {});
      return { result: `Sessies van ${pl.upn} zijn ingetrokken` };
    case 'add_group': {
      const g = await resolveGroup(cid, t, pl.groupId);
      try { await gcall(cid, t, 'POST', `/groups/${g.id}/members/$ref`, { '@odata.id': `${graphBase()}/v1.0/directoryObjects/${pl.userId}` }); }
      catch (e) { if (/already exist/i.test((e as Error).message)) return { result: `${pl.upn} zat al in "${g.displayName}"` }; throw e; }
      return { result: `${pl.upn} is toegevoegd aan "${g.displayName}"` };
    }
    case 'assign_license': {
      if (pl.setLocation) await gcall(cid, t, 'PATCH', `/users/${pl.userId}`, { usageLocation: pl.setLocation });
      const sku = await resolveSku(cid, t, pl.skuId);
      await gcall(cid, t, 'POST', `/users/${pl.userId}/assignLicense`, { addLicenses: [{ skuId: sku.skuId }], removeLicenses: [] });
      return { result: `Licentie ${sku.name} is toegewezen aan ${pl.upn}` };
    }
    case 'create_user_copy': {
      const password = genPassword();
      const body: GJson = {
        accountEnabled: true, displayName: pl.displayName, mailNickname: String(pl.upn).split('@')[0].replace(/[^a-z0-9._-]/g, ''), userPrincipalName: pl.upn,
        passwordProfile: { forceChangePasswordNextSignIn: true, password }, usageLocation: pl.usageLocation, ...pl.profile,
      };
      if (pl.givenName) { body.givenName = pl.givenName; body.surname = pl.surname; }
      const nu = await gcall(cid, t, 'POST', '/users', body);
      const done: string[] = [`account ${pl.upn} aangemaakt`], failed: string[] = [];
      for (const g of pl.groups as Array<{ id: string; name: string }>) {
        let ok = false, last = '';
        for (let i = 0; i < 5 && !ok; i++) {
          try { await gcall(cid, t, 'POST', `/groups/${g.id}/members/$ref`, { '@odata.id': `${graphBase()}/v1.0/directoryObjects/${nu.id}` }); ok = true; }
          catch (e) { last = (e as Error).message; if (/already exist/i.test(last)) ok = true; else await sleep(3000); }
        }
        if (ok) done.push(`groep ${g.name}`); else failed.push(`groep ${g.name}: ${last.slice(0, 80)}`);
      }
      const lic = pl.licenses as Array<{ skuId: string; name: string }>;
      if (lic.length) {
        let ok = false, last = '';
        for (let i = 0; i < 5 && !ok; i++) {
          try { await gcall(cid, t, 'POST', `/users/${nu.id}/assignLicense`, { addLicenses: lic.map((l) => ({ skuId: l.skuId })), removeLicenses: [] }); ok = true; }
          catch (e) { last = (e as Error).message; await sleep(3000); }
        }
        if (ok) done.push(`licenties ${lic.map((l) => l.name).join(', ')}`); else failed.push(`licenties: ${last.slice(0, 80)}`);
      }
      return { result: `Gedaan: ${done.join('; ')}.${failed.length ? ` Mislukt: ${failed.join('; ')}.` : ''}${(pl.skipped as string[]).length ? ` Overgeslagen: ${(pl.skipped as string[]).join('; ')}.` : ''}`, secret: { label: `Tijdelijk wachtwoord voor ${pl.upn}`, value: password } };
    }
  }
}

/** Telegram buttons "gd:a:<id>" / "gd:r:<id>" in the owner's linked chat. Returns the toast text. */
export async function handleGdapTelegram(userId: string, data: string): Promise<string> {
  const m = /^gd:([ar]):([0-9a-f-]{36})$/i.exec(data);
  if (!m) return 'Onbekende knop';
  try {
    const d = m[1].toLowerCase() === 'a' ? await approveProposal(m[2], userId, 'telegram', 'telegram') : await rejectProposal(m[2], userId, 'telegram');
    return d.status === 'done' ? 'Uitgevoerd' : d.status === 'rejected' ? 'Afgewezen' : 'Mislukt';
  } catch (e) { return e instanceof AppError ? e.message.slice(0, 150) : 'Mislukt'; }
}

// ---------- per-run proxy token for Claude
const TOKEN_TTL_SEC = 24 * 3600;
const tokenKey = (t: string) => `gdap:claude:${t}`;
export async function issueGdapToken(userId: string, connectorId: string, conversationId: string | null): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await redis.set(tokenKey(token), JSON.stringify({ userId, connectorId, conversationId }), 'EX', TOKEN_TTL_SEC);
  return token;
}
export async function gdapForToken(token: string): Promise<{ userId: string; connectorId: string; conversationId: string | null } | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const v = await redis.getex(tokenKey(token), "EX", TOKEN_TTL_SEC);
  if (!v) return null;
  try {
    const w = JSON.parse(v) as { userId: string; connectorId: string; conversationId: string | null };
    if (!(await isGdapOwner(w.userId))) return null;
    const c = await query("SELECT 1 FROM connectors WHERE id = $1 AND user_id = $2 AND type = 'gdap' AND is_active = true", [w.connectorId, w.userId]);
    return c.rows[0] ? w : null;
  } catch { return null; }
}

/** Connector test (Settings): can we still get a Partner Center token? */
export async function testGdap(connectorId: string): Promise<{ ok: boolean; message: string }> {
  try { tokenCache.delete(`pc:${connectorId}`); await partnerToken(connectorId); const n = (await listCustomers(connectorId)).length; return { ok: true, message: `Ingelogd; ${n} klanten zichtbaar` }; }
  catch (e) { return { ok: false, message: (e as Error).message }; }
}
