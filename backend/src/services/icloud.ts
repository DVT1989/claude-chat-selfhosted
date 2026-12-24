/**
 * Private mailboxes as per-user connectors over IMAP: 'icloud' (app password), 'gmail' (app password or Google OAuth, XOAUTH2)
 * and 'imap' (own server: host/port/TLS from config, optional SMTP).
 * Read, search, move, flag and drafts; sending only when the owner switched it on (config.send_enabled) and within a daily limit.
 * No delete, no EXPUNGE. Claude never sees a password or OAuth token: it gets a per-run token for the loopback proxy in routes/icloud.ts.
 */
import { randomBytes } from 'crypto';
import { lookup } from 'dns/promises';
import net from 'net';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { query } from '../db';
import { redis } from '../redis';
import { decrypt } from './crypto';

export const ICLOUD_HOST = 'imap.mail.me.com';
/** IMAP mail types that share this service and the proxy in routes/icloud.ts. */
export const IMAP_PROVIDERS = {
  icloud: { host: ICLOUD_HOST, label: 'iCloud Mail', userLabel: 'Apple-ID', hint: 'Gebruik een app-specifiek wachtwoord (appleid.apple.com).' },
  gmail: { host: 'imap.gmail.com', label: 'Gmail', userLabel: 'Gmail-adres', hint: 'Gebruik een app-wachtwoord (myaccount.google.com/apppasswords, vraagt verificatie in 2 stappen) of Inloggen met Google.' },
  imap: { host: '', label: 'IMAP', userLabel: 'Gebruikersnaam', hint: 'Controleer server, poort, beveiliging, gebruikersnaam en wachtwoord.' },
} as const;
export type ImapType = keyof typeof IMAP_PROVIDERS;
const isImapType = (t: unknown): t is ImapType => typeof t === 'string' && t in IMAP_PROVIDERS;
const TOKEN_TTL_SEC = 24 * 3600;

/** Allowed ports for an own server (keeps the connector from being used as a port scanner). */
export const IMAP_PORTS = [993, 143];
export const SMTP_PORTS = [465, 587, 25, 2525];
export const SEND_LIMIT_DEFAULT = 20;
export const SEND_LIMIT_MAX = 200;

type Cfg = Record<string, unknown>;
type Server = { host: string; port: number; tls: 'ssl' | 'starttls' };

/** Own-server host check: real hostname or public address, never loopback/link-local or a bare docker service name. */
async function checkHost(host: string): Promise<void> {
  if (!/^[a-z0-9.-]{1,253}$/i.test(host) || !host.includes('.')) throw new Error(`Servernaam "${host}" is ongeldig (gebruik de volledige naam, bijv. mail.domein.nl)`);
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => { throw new Error(`Server "${host}" niet gevonden`); });
  for (const { address } of addrs) {
    const a = address.replace(/^::ffff:/, '');
    if (/^(127\.|0\.|169\.254\.)/.test(a) || a === '::1' || a === '::' || /^fe80:/i.test(a)) throw new Error(`Server "${host}" wijst naar een intern adres`);
  }
}

function imapServer(type: ImapType, config: Cfg): Server {
  if (type !== 'imap') return { host: IMAP_PROVIDERS[type].host, port: 993, tls: 'ssl' };
  const port = Number(config.port) || 993;
  if (!IMAP_PORTS.includes(port)) throw new Error(`IMAP-poort ${port} niet toegestaan (${IMAP_PORTS.join(' of ')})`);
  return { host: String(config.host ?? '').trim(), port, tls: config.tls === 'starttls' ? 'starttls' : 'ssl' };
}

function smtpServer(type: ImapType, config: Cfg): Server | null {
  if (type === 'icloud') return { host: 'smtp.mail.me.com', port: 587, tls: 'starttls' };
  if (type === 'gmail') return { host: 'smtp.gmail.com', port: 465, tls: 'ssl' };
  const host = String(config.smtp_host ?? '').trim();
  if (!host) return null;
  const port = Number(config.smtp_port) || 587;
  if (!SMTP_PORTS.includes(port)) throw new Error(`SMTP-poort ${port} niet toegestaan (${SMTP_PORTS.join(', ')})`);
  return { host, port, tls: config.smtp_tls === 'ssl' || (!config.smtp_tls && port === 465) ? 'ssl' : 'starttls' };
}

// Gmail OAuth: access tokens from the stored refresh token (cached in memory until shortly before expiry)
const atCache = new Map<string, { token: string; exp: number }>();
async function gmailAccessToken(refreshToken: string): Promise<string> {
  const hit = atCache.get(refreshToken);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const { googleMailClient } = await import('./gmailOauth');
  const client = googleMailClient();
  if (!client) throw new Error('Inloggen met Google is niet ingesteld op deze server');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(15_000),
  });
  const t = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!t.access_token) throw new Error(t.error === 'invalid_grant' ? 'Google-toegang is ingetrokken of verlopen: log opnieuw in met Google' : `Google weigert het token${t.error ? ` (${t.error})` : ''}`);
  atCache.set(refreshToken, { token: t.access_token, exp: Date.now() + (t.expires_in ?? 3600) * 1000 });
  return t.access_token;
}

type Auth = { user: string; pass?: string; accessToken?: string };
async function authFor(type: ImapType, config: Cfg, cred: Cfg): Promise<Auth> {
  const user = String(config.user ?? '').trim();
  if (type === 'gmail' && config.auth === 'oauth') {
    const rt = String(cred.refresh_token ?? '');
    if (!user || !rt) throw new Error('Gmail-koppeling is onvolledig: log opnieuw in met Google');
    return { user, accessToken: await gmailAccessToken(rt) };
  }
  // provider app passwords are shown with spaces; an own server's password is used as typed
  const pass = type === 'imap' ? String(cred.password ?? '') : String(cred.password ?? '').replace(/\s+/g, '');
  if (!user || !pass) throw new Error(`${IMAP_PROVIDERS[type].userLabel} en wachtwoord zijn verplicht`);
  return { user, pass };
}

async function newClient(type: ImapType, config: Cfg, auth: Auth): Promise<ImapFlow> {
  const s = imapServer(type, config);
  if (type === 'imap') await checkHost(s.host);
  const c = new ImapFlow({
    host: s.host, port: s.port, secure: s.tls === 'ssl', doSTARTTLS: s.tls === 'starttls' ? true : undefined,
    auth: auth.accessToken ? { user: auth.user, accessToken: auth.accessToken } : { user: auth.user, pass: auth.pass! },
    logger: false, socketTimeout: 60000,
  });
  c.on('error', () => undefined);
  return c;
}

async function smtpTransport(type: ImapType, config: Cfg, cred: Cfg, auth: Auth) {
  const s = smtpServer(type, config);
  if (!s) throw new Error('Geen SMTP-server ingesteld voor deze koppeling');
  if (type === 'imap') await checkHost(s.host);
  const sUser = type === 'imap' && String(config.smtp_user ?? '').trim() ? String(config.smtp_user).trim() : auth.user;
  const sPass = type === 'imap' && cred.smtp_password ? String(cred.smtp_password) : auth.pass;
  return nodemailer.createTransport({
    host: s.host, port: s.port, secure: s.tls === 'ssl', requireTLS: s.tls === 'starttls',
    auth: auth.accessToken ? { type: 'OAuth2', user: auth.user, accessToken: auth.accessToken } : { user: sUser, pass: sPass },
    connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000,
  });
}

const failMsg = (label: string, hint: string, e: unknown) => {
  const err = e as Error & { authenticationFailed?: boolean; responseText?: string; code?: string };
  const m = `${err.message ?? ''} ${err.responseText ?? ''}`;
  return err.authenticationFailed || err.code === 'EAUTH' || /auth|credential|login/i.test(m) ? `${label} weigert de login. ${hint}` : `${label} niet bereikbaar: ${m.trim().slice(0, 140)}`;
};

export async function testIcloud(config: Cfg, credentials: Cfg, type: ImapType = 'icloud'): Promise<{ ok: boolean; message: string }> {
  const p = IMAP_PROVIDERS[type];
  let c: ImapFlow | null = null;
  try {
    if (type === 'imap' && !String(config.host ?? '').trim()) return { ok: false, message: 'IMAP-server is verplicht' };
    const auth = await authFor(type, config, credentials);
    c = await newClient(type, config, auth);
    await c.connect();
    const list = await c.list();
    let smtp = '';
    if (type === 'imap' && String(config.smtp_host ?? '').trim()) {
      try { const t = await smtpTransport(type, config, credentials, auth); await t.verify(); t.close(); smtp = ', SMTP ok'; }
      catch (e) { return { ok: false, message: `IMAP ok (${list.length} mappen), maar SMTP: ${failMsg('SMTP-server', 'Controleer SMTP-server, poort en login.', e)}` }; }
    }
    return { ok: true, message: `Verbonden met ${type === 'imap' ? imapServer(type, config).host : p.label}, ${list.length} mappen${smtp}` };
  } catch (e) {
    return { ok: false, message: failMsg(p.label, p.hint, e) };
  } finally { if (c) { try { await c.logout(); } catch { /* ignore */ } } }
}

// per-run proxy token
const tokenKey = (t: string) => `icloud:claude:${t}`;
export async function issueIcloudToken(userId: string, connectorId: string): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await redis.set(tokenKey(token), JSON.stringify({ userId, connectorId }), 'EX', TOKEN_TTL_SEC);
  return token;
}
export async function icloudForToken(token: string): Promise<{ userId: string; connectorId: string } | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const v = await redis.getex(tokenKey(token), "EX", TOKEN_TTL_SEC);
  if (!v) return null;
  try { return JSON.parse(v) as { userId: string; connectorId: string }; } catch { return null; }
}

type Conn = { type: ImapType; name: string; config: Cfg; cred: Cfg };
async function loadConn(userId: string, connectorId: string): Promise<Conn> {
  const r = await query<{ type: string; name: string; config: Cfg | null; credentials_enc: string | null; is_active: boolean }>(
    `SELECT type, name, config, credentials_enc, is_active FROM connectors WHERE id = $1 AND user_id = $2 AND type = ANY($3::text[])`, [connectorId, userId, Object.keys(IMAP_PROVIDERS)]);
  const row = r.rows[0];
  if (!row || !row.is_active || !row.credentials_enc || !isImapType(row.type)) throw new Error('Mailkoppeling niet beschikbaar of uitgeschakeld');
  return { type: row.type, name: row.name, config: row.config ?? {}, cred: JSON.parse(decrypt(row.credentials_enc)) as Cfg };
}

/** Open a session for a stored connector (owner of the connector), run fn, always log out. */
export async function withIcloud<T>(userId: string, connectorId: string, fn: (c: ImapFlow, conn: Conn) => Promise<T>): Promise<T> {
  const conn = await loadConn(userId, connectorId);
  const c = await newClient(conn.type, conn.config, await authFor(conn.type, conn.config, conn.cred));
  await c.connect();
  try { return await fn(c, conn); } finally { try { await c.logout(); } catch { /* ignore */ } }
}

export const sendLimitOf = (config: Cfg) => Math.min(Math.max(Math.floor(Number(config.send_limit) || SEND_LIMIT_DEFAULT), 1), SEND_LIMIT_MAX);
export const canSend = (type: string, config: Cfg) => isImapType(type) && config.send_enabled === true && (type !== 'imap' || !!String(config.smtp_host ?? '').trim());
const dayKey = (connectorId: string) => `mailsend:${connectorId}:${new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' })}`;

export class SendBlocked extends Error { constructor(public status: number, msg: string, public limitHit = false) { super(msg); } }

/**
 * Send one plain-text mail for the owner of the connector. Requires the owner's switch (send_enabled) and stays within the daily limit.
 * Non-Gmail: the sent message is also APPENDed to the Sent folder (Gmail files it itself).
 */
export async function sendMail(userId: string, connectorId: string, msg: { to: string; cc?: string; bcc?: string; subject: string; text: string; inReplyTo?: string; attachments?: Array<{ filename: string; content: Buffer; contentType: string }> }):
  Promise<{ messageId: string; sentFolder: string | null; count: number; limit: number; from: string }> {
  const conn = await loadConn(userId, connectorId);
  if (conn.config.send_enabled !== true) throw new SendBlocked(403, `Versturen staat uit voor ${conn.name}. De eigenaar zet het aan onder Instellingen > E-mail (Versturen toestaan). Maak anders een concept met /draft.`);
  const limit = sendLimitOf(conn.config);
  const key = dayKey(connectorId);
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 26 * 3600);
  if (count > limit) {
    await redis.decr(key);
    throw new SendBlocked(429, `Daglimiet bereikt: ${limit} mails per dag voor ${conn.name}. Niets verstuurd; maak een concept met /draft of laat de eigenaar de limiet verhogen.`, true);
  }
  try {
    const auth = await authFor(conn.type, conn.config, conn.cred);
    const t = await smtpTransport(conn.type, conn.config, conn.cred, auth);
    const fromAddr = String(conn.config.email ?? '').trim() || (auth.user.includes('@') ? auth.user : '');
    if (!fromAddr) throw new SendBlocked(400, 'Geen afzenderadres bekend: vul bij de koppeling het e-mailadres in');
    const fromName = String(conn.config.from_name ?? '').trim();
    const from = fromName ? `"${fromName.replace(/"/g, '')}" <${fromAddr}>` : fromAddr;
    const mail = { from, to: msg.to, cc: msg.cc || undefined, bcc: msg.bcc || undefined, subject: msg.subject, text: msg.text, attachments: msg.attachments?.length ? msg.attachments : undefined, inReplyTo: msg.inReplyTo, references: msg.inReplyTo };
    // build the raw message once so the copy in Sent is byte-identical (bcc kept out of the stored copy)
    const raw = await new Promise<Buffer>((resolve, reject) => {
      new MailComposer({ ...mail, bcc: undefined }).compile().build((err, out) => (err ? reject(err) : resolve(out)));
    });
    const info = await t.sendMail(mail);
    t.close();
    let sentFolder: string | null = null;
    if (conn.type !== 'gmail') {
      try {
        const c = await newClient(conn.type, conn.config, auth);
        await c.connect();
        try {
          sentFolder = (await c.list()).find((m) => m.specialUse === '\\Sent')?.path ?? 'Sent';
          await c.append(sentFolder, raw, ['\\Seen']);
        } finally { try { await c.logout(); } catch { /* ignore */ } }
      } catch { sentFolder = null; }
    } else sentFolder = '[Gmail]/Verzonden berichten (door Gmail)';
    return { messageId: info.messageId, sentFolder, count, limit, from: fromAddr };
  } catch (e) {
    await redis.decr(key); // nothing sent: do not count it
    if (e instanceof SendBlocked) throw e;
    throw new SendBlocked(502, failMsg('SMTP-server', 'Controleer de login of het (app-)wachtwoord.', e));
  }
}
