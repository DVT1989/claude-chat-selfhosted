/**
 * "Inloggen met NinjaOne": OAuth2 authorization code (+ PKCE) so Claude acts as the logged-in technician.
 * One client app (type Web) per installation in .env; per user a connector (type 'ninjaone', config.auth='oauth')
 * with the refresh token encrypted in credentials_enc. Claude never sees tokens or the client secret.
 */
import { createHash, randomBytes } from 'crypto';
import { query } from '../db';
import { config } from '../config';
import { encrypt, decrypt } from './crypto';
import { ninjaBase } from './ninjaone';

const STATE_TTL = 10 * 60 * 1000;

export function ninjaOauthClient(): { clientId: string; clientSecret: string; base: string; scope: string } | null {
  const clientId = (process.env.NINJAONE_OAUTH_CLIENT_ID ?? '').trim(), clientSecret = (process.env.NINJAONE_OAUTH_CLIENT_SECRET ?? '').trim();
  if (!clientId || !clientSecret) return null;
  const base = ninjaBase({ region: 'custom', url: process.env.NINJAONE_OAUTH_BASE_URL || 'https://ticketing.example.com' });
  return { clientId, clientSecret, base, scope: (process.env.NINJAONE_OAUTH_SCOPE ?? 'monitoring management offline_access').trim() };
}
// Login and code exchange run on the regional login host: NinjaOne always shows its login there, and with the custom
// domain it sent the browser back to that domain (over http) afterwards, which returned JSON when the user had no session there.
// Same client registry on both hosts; the API and token refresh stay on the instance URL (base).
const ninjaAuthBase = () => (process.env.NINJAONE_OAUTH_AUTH_URL || 'https://eu.ninjarmm.com').trim().replace(/\/$/, '');
export const ninjaRedirectUri = () => process.env.NINJAONE_OAUTH_REDIRECT_URI ?? `${config.appUrl.replace(/\/$/, '')}/api/ninjaone/callback`;

const states = new Map<string, { userId: string; verifier: string; connectorId?: string; expires: number }>();
function prune(): void { const now = Date.now(); for (const [k, v] of states) if (v.expires < now) states.delete(k); }

export function startNinjaLogin(userId: string, connectorId?: string): string {
  const c = ninjaOauthClient();
  if (!c) throw new Error('Inloggen met NinjaOne is niet ingesteld op deze server (NINJAONE_OAUTH_CLIENT_ID en _SECRET ontbreken in .env)');
  prune();
  const state = randomBytes(24).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  states.set(state, { userId, verifier, connectorId, expires: Date.now() + STATE_TTL });
  const p = new URLSearchParams({
    response_type: 'code', client_id: c.clientId, redirect_uri: ninjaRedirectUri(), scope: c.scope, state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  return `${ninjaAuthBase()}/ws/oauth/authorize?${p}`;
}

type Tok = { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
async function tokenCall(params: Record<string, string>, host?: string): Promise<Tok> {
  const c = ninjaOauthClient();
  if (!c) throw new Error('Inloggen met NinjaOne is niet ingesteld op deze server');
  const r = await fetch(`${host ?? c.base}/ws/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, ...params }), signal: AbortSignal.timeout(15000),
  });
  const j = (await r.json().catch(() => ({}))) as Tok;
  if (!r.ok || !j.access_token) throw new Error(j.error_description || j.error || `NinjaOne gaf HTTP ${r.status} bij het inloggen`);
  return j;
}
const pack = (t: Tok, prevRefresh?: string) => encrypt(JSON.stringify({
  oauth: true, refresh_token: t.refresh_token ?? prevRefresh ?? '', access_token: t.access_token, expires_at: Date.now() + (t.expires_in ?? 3600) * 1000,
}));

export async function finishNinjaLogin(code: string, state: string): Promise<{ userId: string; connectorId: string; created: boolean }> {
  prune();
  const st = states.get(state);
  states.delete(state);
  if (!st) throw new Error('Inloggen is verlopen, probeer het opnieuw');
  const t = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: ninjaRedirectUri(), code_verifier: st.verifier }, ninjaAuthBase());
  if (!t.refresh_token) throw new Error('NinjaOne gaf geen refresh token. Zet bij de client app "Refresh token" aan onder Allowed grant types en de scope offline_access.');
  const credEnc = pack(t);
  const c = ninjaOauthClient()!;
  const host = c.base.replace(/^https:\/\//, '');
  const u = await query<{ name: string | null }>('SELECT name FROM users WHERE id = $1', [st.userId]);
  const msg = 'Ingelogd bij NinjaOne op eigen naam';
  const ex = await query<{ id: string; config: Record<string, unknown> | null }>(
    st.connectorId
      ? `SELECT id, config FROM connectors WHERE id = $1 AND user_id = $2 AND type = 'ninjaone' AND config->>'auth' = 'oauth'`
      : `SELECT id, config FROM connectors WHERE user_id = $1 AND type = 'ninjaone' AND config->>'auth' = 'oauth' ORDER BY created_at LIMIT 1`,
    st.connectorId ? [st.connectorId, st.userId] : [st.userId]);
  if (ex.rows[0]) {
    const cfg = { ...(ex.rows[0].config ?? {}), auth: 'oauth', region: 'custom', url: host };
    await query(`UPDATE connectors SET credentials_enc = $1, config = $2, is_active = true, test_status = 'ok', test_message = $3, last_tested_at = NOW() WHERE id = $4`,
      [credEnc, JSON.stringify(cfg), msg, ex.rows[0].id]);
    return { userId: st.userId, connectorId: ex.rows[0].id, created: false };
  }
  const r = await query<{ id: string }>(
    `INSERT INTO connectors (user_id, name, type, credentials_enc, config, test_status, test_message, last_tested_at)
     VALUES ($1, $2, 'ninjaone', $3, $4, 'ok', $5, NOW()) RETURNING id`,
    [st.userId, `NinjaOne (${u.rows[0]?.name || 'ik'})`.slice(0, 255), credEnc, JSON.stringify({ auth: 'oauth', region: 'custom', url: host, agent_ids: [] }), msg]);
  return { userId: st.userId, connectorId: r.rows[0].id, created: true };
}

const refreshing = new Map<string, Promise<string>>();
/** Valid access token of an OAuth connector; refreshes (and stores a rotated refresh token) when it expires. */
export function oauthAccessToken(connectorId: string, credentialsEnc: string): Promise<string> {
  const c = JSON.parse(decrypt(credentialsEnc)) as { refresh_token?: string; access_token?: string; expires_at?: number };
  if (c.access_token && (c.expires_at ?? 0) > Date.now() + 60_000) return Promise.resolve(c.access_token);
  const busy = refreshing.get(connectorId);
  if (busy) return busy;
  const p = (async () => {
    if (!c.refresh_token) throw new Error('NinjaOne-login ontbreekt: log opnieuw in bij Koppelingen');
    let t: Tok;
    try { t = await tokenCall({ grant_type: 'refresh_token', refresh_token: c.refresh_token, scope: ninjaOauthClient()?.scope ?? '' }); }
    catch (e) {
      await query(`UPDATE connectors SET test_status = 'error', test_message = $1 WHERE id = $2`, ['Login verlopen: log opnieuw in bij NinjaOne', connectorId]).catch(() => undefined);
      throw new Error(`NinjaOne-login verlopen, log opnieuw in bij Koppelingen (${(e as Error).message})`);
    }
    await query('UPDATE connectors SET credentials_enc = $1 WHERE id = $2', [pack(t, c.refresh_token), connectorId]);
    return t.access_token!;
  })().finally(() => refreshing.delete(connectorId));
  refreshing.set(connectorId, p);
  return p;
}
