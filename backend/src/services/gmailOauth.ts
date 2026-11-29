/**
 * "Inloggen met Google" for a private Gmail mailbox (type 'gmail', config.auth='oauth').
 * Own Google Cloud client per installation (GMAIL_OAUTH_CLIENT_ID/SECRET in .env), scope https://mail.google.com/ (IMAP/SMTP XOAUTH2).
 * The refresh token is stored encrypted in credentials_enc; Claude never sees it.
 */
import { randomBytes } from 'crypto';
import { query } from '../db';
import { config } from '../config';
import { encrypt } from './crypto';

export const GMAIL_SCOPE = 'https://mail.google.com/ openid email';
const STATE_TTL = 10 * 60 * 1000;

export function googleMailClient(): { clientId: string; clientSecret: string } | null {
  const clientId = (process.env.GMAIL_OAUTH_CLIENT_ID ?? '').trim(), clientSecret = (process.env.GMAIL_OAUTH_CLIENT_SECRET ?? '').trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}
export const gmailRedirectUri = () => process.env.GMAIL_OAUTH_REDIRECT_URI ?? `${config.appUrl.replace(/\/$/, '')}/api/gmail/oauth/callback`;

const states = new Map<string, { userId: string; expires: number; connectorId?: string }>();
function prune(): void { const now = Date.now(); for (const [k, v] of states) if (v.expires < now) states.delete(k); }

/** connectorId: re-login for an existing Gmail connector of this user (keeps name, agents and send settings). */
export function startGmailLogin(userId: string, connectorId?: string): string {
  const client = googleMailClient();
  if (!client) throw new Error('Inloggen met Google is niet ingesteld op deze server (GMAIL_OAUTH_CLIENT_ID ontbreekt)');
  prune();
  const state = randomBytes(24).toString('base64url');
  states.set(state, { userId, connectorId, expires: Date.now() + STATE_TTL });
  const p = new URLSearchParams({
    client_id: client.clientId, redirect_uri: gmailRedirectUri(), response_type: 'code', scope: GMAIL_SCOPE,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

function emailFromIdToken(idToken: unknown): string {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8')) as { email?: string; email_verified?: boolean };
    return payload.email && payload.email_verified !== false ? payload.email.toLowerCase() : '';
  } catch { return ''; }
}

export async function finishGmailLogin(code: string, state: string): Promise<{ userId: string; connectorId: string; email: string; created: boolean }> {
  prune();
  const st = states.get(state);
  states.delete(state);
  if (!st) throw new Error('Inloggen is verlopen, probeer het opnieuw');
  const client = googleMailClient();
  if (!client) throw new Error('Inloggen met Google is niet ingesteld op deze server');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: gmailRedirectUri(), grant_type: 'authorization_code' }),
    signal: AbortSignal.timeout(15_000),
  });
  const t = (await res.json().catch(() => ({}))) as { refresh_token?: string; id_token?: string; scope?: string; error?: string; error_description?: string };
  if (!t.refresh_token) throw new Error(t.error_description || t.error || 'Google gaf geen toegang terug, probeer het opnieuw');
  if (!String(t.scope ?? '').includes('https://mail.google.com/')) throw new Error('Geen toegang tot Gmail gegeven: vink bij het inloggen de Gmail-toegang aan');
  const email = emailFromIdToken(t.id_token);
  if (!email) throw new Error('Google gaf geen e-mailadres terug');
  const credEnc = encrypt(JSON.stringify({ refresh_token: t.refresh_token }));

  // existing Gmail connector of this user: the one being re-logged in, otherwise the same address
  const ex = await query<{ id: string; config: Record<string, unknown> | null }>(
    st.connectorId
      ? `SELECT id, config FROM connectors WHERE id = $1 AND user_id = $2 AND type = 'gmail'`
      : `SELECT id, config FROM connectors WHERE user_id = $2 AND type = 'gmail' AND lower(config->>'user') = $1 ORDER BY created_at LIMIT 1`,
    [st.connectorId ?? email, st.userId]);
  const msg = `Ingelogd met Google als ${email}`;
  if (ex.rows[0]) {
    const cfg = { ...(ex.rows[0].config ?? {}), user: email, auth: 'oauth' };
    await query(`UPDATE connectors SET credentials_enc = $1, config = $2, is_active = true, test_status = 'ok', test_message = $3, last_tested_at = NOW() WHERE id = $4`,
      [credEnc, JSON.stringify(cfg), msg, ex.rows[0].id]);
    return { userId: st.userId, connectorId: ex.rows[0].id, email, created: false };
  }
  const r = await query<{ id: string }>(
    `INSERT INTO connectors (user_id, name, type, credentials_enc, config, test_status, test_message, last_tested_at)
     VALUES ($1, $2, 'gmail', $3, $4, 'ok', $5, NOW()) RETURNING id`,
    [st.userId, `Gmail ${email}`.slice(0, 255), credEnc, JSON.stringify({ user: email, auth: 'oauth', send_enabled: false }), msg]);
  return { userId: st.userId, connectorId: r.rows[0].id, email, created: true };
}
