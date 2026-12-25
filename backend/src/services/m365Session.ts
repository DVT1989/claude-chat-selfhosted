/**
 * 2026-12-18 — gemaakt door Claude (Opus 5.5) in opdracht van Sam de Vries, eigenaar: Sam de Vries.
 * "Inloggen met 365" per gesprek (NAS-variant): apparaatcode-login (device code flow) met de publieke Microsoft-client
 * die de NAS al gebruikt voor M365-koppelingen (services/m365.ts), authority 'organizations'. Geen app-registratie of geheim nodig.
 * De refresh token staat versleuteld bij het gesprek (ON DELETE CASCADE) en is alleen voor dat gesprek bruikbaar:
 * Claude krijgt per run een proxytoken (routes/m365Session.ts), nooit het Graph-token zelf.
 */
import { randomBytes } from 'crypto';
import { writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { query } from '../db';
import { redis } from '../redis';
import { encrypt, decrypt } from './crypto';
import { normalizeTenant, GUID_RE } from './m365Tenant';
import { M365_CLIENT_ID, M365_SCOPES, loginBase, graphBase, form, jwtClaims, startDeviceLogin, deviceLoginStatus, type DeviceLogin } from './m365';
import { chownRun } from './runUsers';

export const SESSION_SCOPES = `openid profile offline_access ${M365_SCOPES}`;
const TOKEN_TTL_SEC = 6 * 3600;
const tokenKey = (t: string) => `m365session:claude:${t}`;
const pendKey = (conversationId: string) => `m365session:${conversationId}`;
let ready = false;
export async function ensureM365SessionSchema(): Promise<void> {
  if (ready) return;
  await query(`CREATE TABLE IF NOT EXISTS conversation_m365_sessions (
    conversation_id UUID PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tenant_id TEXT NOT NULL, tenant_name TEXT, upn TEXT NOT NULL, display_name TEXT,
    refresh_enc TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  ready = true;
}

async function ownsConversation(userId: string, conversationId: string): Promise<boolean> {
  const r = await query('SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2', [conversationId, userId]);
  return r.rows.length > 0;
}

type Tok = { access_token?: string; refresh_token?: string; id_token?: string; expires_in?: number; error?: string; error_description?: string };

export function explainEntraError(raw: string): string {
  const first = raw.split('\r\n')[0].split('\n')[0];
  if (/AADSTS65001|AADSTS90094|AADSTS65004|AADSTS90008|consent/i.test(first)) return 'Toestemming ontbreekt: een beheerder van deze tenant moet de Microsoft-client eerst goedkeuren. ' + first;
  if (/AADSTS50020|AADSTS90072|AADSTS50177/i.test(first)) return 'Dit account heeft geen toegang tot deze tenant (geen GDAP-relatie of gastaccount). Kies een ander account. ' + first;
  if (/AADSTS90002|AADSTS900023/i.test(first)) return 'Tenant niet gevonden: controleer het domein of de tenant-id in het blok. ' + first;
  return first;
}

async function tokenCall(tenant: string, params: Record<string, string>): Promise<Tok> {
  const j = (await form(`${loginBase()}/${tenant}/oauth2/v2.0/token`, { client_id: M365_CLIENT_ID, ...params })) as Tok;
  if (!j.access_token) throw new Error(explainEntraError(String(j.error_description ?? j.error ?? 'Geen token van Microsoft')));
  return j;
}

const cache = new Map<string, { token: string; exp: number }>();

/** Save the tokens of a finished device-code login with the conversation. */
async function saveSession(userId: string, conversationId: string, t: Record<string, unknown>, wantTenant: string | null = null): Promise<string> {
  const access = String(t.access_token ?? '');
  if (!t.refresh_token) throw new Error('Microsoft gaf geen refresh token (offline_access niet toegestaan)');
  const claims = { ...jwtClaims(access), ...(t.id_token ? jwtClaims(String(t.id_token)) : {}) };
  const tenantId = String(claims.tid ?? '');
  const upn = String(claims.preferred_username ?? claims.upn ?? claims.unique_name ?? claims.email ?? '').trim();
  if (!tenantId || !upn) throw new Error('Geen tenant of account in het Microsoft-antwoord');
  if (wantTenant && GUID_RE.test(wantTenant) && tenantId.toLowerCase() !== wantTenant) throw new Error(`Ingelogd in een andere tenant (${tenantId}) dan gevraagd (${wantTenant})`);
  let tenantName: string | null = null;
  try {
    const o = await fetch(`${graphBase()}/v1.0/organization?$select=displayName`, { headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(10000) });
    if (o.ok) tenantName = ((await o.json()) as { value?: { displayName?: string }[] }).value?.[0]?.displayName ?? null;
  } catch { /* the tenant id is shown instead */ }
  await ensureM365SessionSchema();
  await query(
    `INSERT INTO conversation_m365_sessions (conversation_id, user_id, tenant_id, tenant_name, upn, display_name, refresh_enc)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (conversation_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, tenant_name = EXCLUDED.tenant_name, upn = EXCLUDED.upn,
       display_name = EXCLUDED.display_name, refresh_enc = EXCLUDED.refresh_enc, updated_at = NOW()`,
    [conversationId, userId, tenantId, tenantName, upn, claims.name ? String(claims.name) : null, encrypt(String(t.refresh_token))]);
  cache.set(conversationId, { token: access, exp: Date.now() + Number(t.expires_in ?? 3000) * 1000 - 120_000 });
  return tenantName ?? tenantId;
}

/** Start a device-code login for this conversation; the backend polls until the user signed in or the code expired. */
export async function startSessionLogin(userId: string, conversationId: string, tenantRaw?: unknown): Promise<DeviceLogin> {
  const wantTenant = normalizeTenant(tenantRaw);
  if (!(await ownsConversation(userId, conversationId))) throw new Error('Gesprek niet gevonden');
  return startDeviceLogin(pendKey(conversationId), undefined, async (t) => {
    const tenant = await saveSession(userId, conversationId, t, wantTenant);
    // the backend tells the conversation, not the browser: also when the tab was closed or the login was done on a phone
    void (async () => {
      const sess = await getSession(conversationId);
      const { wakeConversation } = await import('../routes/stream');
      await wakeConversation(conversationId, userId, `Ingelogd bij Microsoft 365 als ${sess?.upn ?? '?'} (${tenant})`, 'login');
    })().catch((e) => console.error('[m365session] wake after login failed:', (e as Error).message));
    return tenant;
  }, SESSION_SCOPES, wantTenant ?? 'organizations');
}

/** Pending device-code login of this conversation (code to show, or the error), null when none. */
export function sessionLoginStatus(conversationId: string): { status: 'pending' | 'done' | 'error'; message?: string; login: DeviceLogin } | null {
  const p = deviceLoginStatus(pendKey(conversationId));
  return p ? { status: p.status, message: p.message, login: p.login } : null;
}

export type SessionInfo = { upn: string; tenantId: string; tenantName: string | null; name: string | null };
export async function getSession(conversationId: string): Promise<SessionInfo | null> {
  await ensureM365SessionSchema();
  const r = (await query<{ upn: string; tenant_id: string; tenant_name: string | null; display_name: string | null }>(
    'SELECT upn, tenant_id, tenant_name, display_name FROM conversation_m365_sessions WHERE conversation_id = $1', [conversationId])).rows[0];
  return r ? { upn: r.upn, tenantId: r.tenant_id, tenantName: r.tenant_name, name: r.display_name } : null;
}

export async function removeSession(userId: string, conversationId: string): Promise<boolean> {
  await ensureM365SessionSchema();
  cache.delete(conversationId);
  const r = await query('DELETE FROM conversation_m365_sessions WHERE conversation_id = $1 AND user_id = $2', [conversationId, userId]);
  return (r.rowCount ?? 0) > 0;
}

const refreshing = new Map<string, Promise<string>>();
/** Graph access token of this conversation; refreshes (and stores a rotated refresh token) when it has expired. */
export function sessionAccessToken(conversationId: string): Promise<string> {
  const hit = cache.get(conversationId);
  if (hit && hit.exp > Date.now()) return Promise.resolve(hit.token);
  const busy = refreshing.get(conversationId);
  if (busy) return busy;
  const p = (async () => {
    await ensureM365SessionSchema();
    const r = (await query<{ tenant_id: string; refresh_enc: string }>('SELECT tenant_id, refresh_enc FROM conversation_m365_sessions WHERE conversation_id = $1', [conversationId])).rows[0];
    if (!r) throw new Error('Geen Microsoft-login in dit gesprek: bied het blok ```m365login aan');
    let t: Tok;
    try { t = await tokenCall(r.tenant_id, { grant_type: 'refresh_token', refresh_token: decrypt(r.refresh_enc), scope: M365_SCOPES }); }
    catch (e) { throw new Error(`Microsoft-login van dit gesprek is verlopen of ingetrokken: laat de gebruiker opnieuw inloggen via een \`\`\`m365login-blok (${(e as Error).message})`); }
    if (t.refresh_token) await query('UPDATE conversation_m365_sessions SET refresh_enc = $2, updated_at = NOW() WHERE conversation_id = $1', [conversationId, encrypt(t.refresh_token)]);
    cache.set(conversationId, { token: t.access_token!, exp: Date.now() + (t.expires_in ?? 3000) * 1000 - 120_000 });
    return t.access_token!;
  })().finally(() => refreshing.delete(conversationId));
  refreshing.set(conversationId, p);
  return p;
}

// ── Per-run proxy token for Claude (loopback only, see routes/m365Session.ts) ──
export async function sessionForToken(token: string): Promise<{ userId: string; conversationId: string } | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const v = await redis.get(tokenKey(token));
  if (!v) return null;
  try {
    const w = JSON.parse(v) as { userId: string; conversationId: string };
    return (await getSession(w.conversationId)) ? w : null;
  } catch { return null; }
}

/**
 * Start of a run: when this conversation has a Microsoft login, write a proxy token file (mode 600) in the workspace and
 * return the instruction text for the system prompt. Nothing for conversations without a login.
 */
export async function prepareRunSession(userId: string, conversationId: string, workspace: string): Promise<{ prompt: string; cleanup: () => void } | null> {
  const s = await getSession(conversationId);
  if (!s) return null;
  const token = randomBytes(24).toString('base64url');
  await redis.set(tokenKey(token), JSON.stringify({ userId, conversationId }), 'EX', TOKEN_TTL_SEC);
  const file = join(workspace, `.m365login-${conversationId}.token`);
  writeFileSync(file, token, { mode: 0o600 });
  chownRun(file);
  const rel = `.m365login-${conversationId}.token`;
  const tenant = s.tenantName ? `${s.tenantName} (${s.tenantId})` : s.tenantId;
  const prompt = [
    '# Microsoft 365 in dit gesprek (Inloggen met 365)',
    `De gebruiker is in dit gesprek ingelogd bij Microsoft 365 als ${s.upn}, tenant ${tenant}. Je kunt Microsoft Graph (v1.0) gebruiken met de rechten van dat account, alleen in dit gesprek en alleen in opdracht van de gebruiker. Een Microsoft-token krijg je niet te zien.`,
    'Via een lokale proxy: http://127.0.0.1:4000/m365session/claude/graph/<graph-pad> met header x-m365session-token (bestand in de werkruimte, nooit tonen). GET, POST, PATCH en PUT; verwijderen (DELETE) en $batch kunnen niet. Een @odata.nextLink gebruik je door alles na https://graph.microsoft.com/v1.0 achter /graph te zetten.',
    '```bash',
    `MS() { curl -s -H "x-m365session-token: $(cat ${rel})" -H "Content-Type: application/json" "http://127.0.0.1:4000/m365session/claude/$1" \${2:+-d "$2"}; }`,
    'MS graph/me                                   # wie is ingelogd',
    'MS "graph/me/messages?\\$top=10&\\$select=subject,from,receivedDateTime"',
    'MS graph/me/events                            # agenda; ook me/drive, me/joinedTeams, users, groups',
    '```',
    'Geeft een aanroep 401 of "verlopen": de login is ingetrokken; bied dan opnieuw een ```m365login-blok aan. Schrijfacties en mail versturen alleen na duidelijke opdracht van de gebruiker; meld daarna kort wat er veranderd is.',
  ].join('\n');
  return { prompt, cleanup: () => { rmSync(file, { force: true }); void redis.del(tokenKey(token)).catch(() => undefined); } };
}
