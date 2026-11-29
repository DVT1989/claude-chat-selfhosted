import { randomBytes } from 'crypto';
import { query } from '../db';
import { config } from '../config';
import { encrypt, decrypt } from './crypto';

// One-time admin link of the Gmail account the watchdog sends its alert mail from (scope gmail.send only).
// The refresh token is stored encrypted in app_settings (same mechanism as other secrets) and pushed to the
// watchdog, which keeps its own encrypted copy so mail works when the backend is down. It is never logged or returned.
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const SETTING_KEY = 'watchdog_gmail_refresh_token';
const STATE_TTL = 10 * 60_000;
const states = new Map<string, { userId: string; expires: number }>();

export const redirectUri = () =>
  process.env.GOOGLE_MAIL_REDIRECT_URI ?? `${config.appUrl.replace(/\/$/, '')}/api/admin/google-mail/callback`;
const clientId = () => process.env.GOOGLE_MAIL_CLIENT_ID || '';
const clientSecret = () => process.env.GOOGLE_MAIL_CLIENT_SECRET || '';
export const clientConfigured = () => !!(clientId() && clientSecret());

function prune(): void {
  const now = Date.now();
  for (const [k, v] of states) if (v.expires < now) states.delete(k);
}

export function startLogin(userId: string): string {
  if (!clientConfigured()) throw new Error('GOOGLE_MAIL_CLIENT_ID en GOOGLE_MAIL_CLIENT_SECRET ontbreken in .env');
  prune();
  const state = randomBytes(24).toString('base64url');
  states.set(state, { userId, expires: Date.now() + STATE_TTL });
  const p = new URLSearchParams({
    client_id: clientId(), redirect_uri: redirectUri(), response_type: 'code', scope: GMAIL_SCOPE,
    access_type: 'offline', prompt: 'consent', state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p.toString()}`;
}

async function watchdogCall(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, unknown> | null> {
  const key = process.env.WATCHDOG_KEY;
  if (!key) return null;
  try {
    const r = await fetch(`${process.env.WATCHDOG_URL || 'http://watchdog:8080'}${path}`, {
      method, headers: { 'x-watchdog-key': key, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return r.ok ? ((await r.json()) as Record<string, unknown>) : null;
  } catch { return null; }
}

async function storedToken(): Promise<string | null> {
  const r = await query<{ value_enc: string }>('SELECT value_enc FROM app_settings WHERE key = $1', [SETTING_KEY]);
  if (!r.rows[0]) return null;
  try { return decrypt(r.rows[0].value_enc); } catch { return null; }
}

export async function finishLogin(code: string, state: string): Promise<{ userId: string }> {
  prune();
  const st = states.get(state);
  states.delete(state); // one-time
  if (!st || st.expires < Date.now()) throw new Error('Ongeldige of verlopen state, start het koppelen opnieuw');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({ code, client_id: clientId(), client_secret: clientSecret(), redirect_uri: redirectUri(), grant_type: 'authorization_code' }),
  });
  const j = (await r.json().catch(() => ({}))) as { refresh_token?: string; scope?: string; error?: string };
  if (!r.ok || j.error) throw new Error(`Google weigerde de code (${j.error ?? r.status})`);
  if (!j.refresh_token) throw new Error('Google gaf geen refresh-token; trek de toegang in bij Google-account > Beveiliging en probeer opnieuw');
  if (j.scope && !j.scope.split(' ').includes(GMAIL_SCOPE)) throw new Error('Toestemming om e-mail te sturen is niet gegeven');
  await query('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value_enc TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  await query(
    `INSERT INTO app_settings (key, value_enc) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value_enc = EXCLUDED.value_enc, updated_at = NOW()`,
    [SETTING_KEY, encrypt(j.refresh_token)],
  );
  const pushed = await watchdogCall('POST', '/gmail-token', { token: j.refresh_token });
  if (!pushed) throw new Error('Token opgeslagen, maar de watchdog is niet bereikbaar; open Admin tools later opnieuw');
  return { userId: st.userId };
}

export interface GmailStatus {
  clientConfigured: boolean; connected: boolean; invalid: boolean; invalidAt: string | null;
  watchdogReachable: boolean; transport: string; hasRecipient: boolean; redirectUri: string;
}

export async function status(): Promise<GmailStatus> {
  let tok: string | null = null;
  try { tok = await storedToken(); } catch { /* table may not exist yet */ }
  let w = await watchdogCall('GET', '/gmail-status');
  // self-heal: the watchdog lost its copy (volume wiped) while the app still has the token
  if (w && tok && w.hasToken === false) w = (await watchdogCall('POST', '/gmail-token', { token: tok })) ?? w;
  const hasToken = !!tok || w?.hasToken === true;
  return {
    clientConfigured: clientConfigured(), connected: hasToken, invalid: w?.invalid === true,
    invalidAt: (w?.invalidAt as string | null) ?? null, watchdogReachable: !!w,
    transport: process.env.WATCHDOG_MAIL_TRANSPORT || 'gmail', hasRecipient: !!process.env.WATCHDOG_MAIL_TO,
    redirectUri: redirectUri(),
  };
}

export async function sendTestMail(): Promise<{ sent: boolean; message: string }> {
  const key = process.env.WATCHDOG_KEY;
  if (!key) return { sent: false, message: 'WATCHDOG_KEY ontbreekt' };
  try {
    const r = await fetch(`${process.env.WATCHDOG_URL || 'http://watchdog:8080'}/test-mail`, {
      method: 'POST', headers: { 'x-watchdog-key': key, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20000),
    });
    const j = (await r.json().catch(() => ({}))) as { sent?: boolean; missing?: string[]; error?: string };
    if (r.ok && j.sent) return { sent: true, message: 'Testmail verstuurd' };
    return { sent: false, message: j.missing?.length ? `Niet verstuurd, ontbreekt: ${j.missing.join(', ')}` : (j.error ?? 'Niet verstuurd, zie de watchdog-log') };
  } catch { return { sent: false, message: 'Watchdog niet bereikbaar' }; }
}
