import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { simpleParser } from 'mailparser';
import type { ImapFlow } from 'imapflow';
import { AppError } from '../middleware/errorHandler';
import { loadMailAttachments, auditFiles } from '../services/sendFiles';
import MailComposer from 'nodemailer/lib/mail-composer';
import { icloudForToken, withIcloud, sendMail, SendBlocked } from '../services/icloud';
import { auditLog } from '../middleware/auth';
import { sendPushToUser } from '../services/pushNotifications';
import { redis } from '../redis';

/** Claude inside this container: loopback + per-run token (x-icloud-token / x-mail-token). Read, search, move, flag, draft; send only when the owner allowed it (daily limit); no delete. */
export const icloudRouter = Router();
const claude = Router();
claude.use(express.json({ limit: '5mb' }));
type Who = { userId: string; connectorId: string };
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const who = await icloudForToken(String(req.headers['x-icloud-token'] ?? req.headers['x-mail-token'] ?? ''));
    if (!who) throw new AppError(401, 'Token ongeldig of verlopen (alleen toegekende agents krijgen een token)');
    (req as Request & { ic?: Who }).ic = who;
    next();
  } catch (err) { next(err); }
});

// IMAP refusals about a folder or message (unknown folder, bad name) are the caller's mistake: 4xx, not 5xx
const imapClientError = (e: unknown): AppError | null => {
  if (e instanceof AppError) return null;
  const x = e as { mailboxMissing?: boolean; serverResponseCode?: string; responseStatus?: string; responseText?: string; command?: string };
  if (x.mailboxMissing || x.serverResponseCode === 'NONEXISTENT') return new AppError(404, 'Map bestaat niet (zie /folders voor de exacte namen)');
  if ((x.responseStatus === 'NO' || x.responseStatus === 'BAD') && /^(SELECT|EXAMINE|SEARCH|FETCH|STORE|COPY|MOVE|UID)/i.test(x.command ?? '')) {
    return new AppError(400, `Mailserver weigert de opdracht${x.responseText ? `: ${String(x.responseText).slice(0, 200)}` : ''} (controleer mapnaam en parameters)`);
  }
  return null;
};
const run = async <T>(req: Request, fn: (c: ImapFlow) => Promise<T>): Promise<T> => {
  const w = (req as Request & { ic?: Who }).ic!;
  try { return await withIcloud(w.userId, w.connectorId, fn); } catch (e) { throw imapClientError(e) ?? e; }
};
const str = (v: unknown, what: string, max = 500): string => {
  if (typeof v !== 'string' || !v.length || v.length > max) throw new AppError(400, `${what} ontbreekt of is ongeldig`);
  return v;
};
const uidOf = (v: unknown): number => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new AppError(400, 'uid ongeldig'); return n; };
const wrap = (h: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => { h(req, res).catch(next); };
const addr = (a?: { name?: string; address?: string }[]) => (a ?? []).map((x) => (x.name ? `${x.name} <${x.address}>` : x.address ?? '')).join(', ');
const MAX_BODY = 20000;

// GET /icloud/claude/folders
claude.get('/folders', wrap(async (req, res) => {
  const out = await run(req, async (c) => (await c.list()).map((m) => ({ path: m.path, specialUse: m.specialUse ?? null, flags: [...(m.flags ?? [])] })));
  res.json({ folders: out });
}));

// POST /messages {folder, from?, subject?, text?, unseen?, flagged?, since?, limit?}  (newest first)
claude.post('/messages', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const folder = str(b.folder ?? 'INBOX', 'folder');
  const limit = Math.min(Math.max(Number(b.limit) || 25, 1), 100);
  const crit: Record<string, unknown> = {};
  if (typeof b.from === 'string' && b.from) crit.from = b.from;
  if (typeof b.subject === 'string' && b.subject) crit.subject = b.subject;
  if (typeof b.text === 'string' && b.text) crit.body = b.text;
  if (b.unseen === true) crit.seen = false;
  if (b.flagged === true) crit.flagged = true;
  if (typeof b.since === 'string' && !isNaN(Date.parse(b.since))) crit.since = new Date(b.since);
  const out = await run(req, async (c) => {
    const lock = await c.getMailboxLock(folder, { readOnly: true });
    try {
      const found = (await c.search(Object.keys(crit).length ? crit : { all: true }, { uid: true })) || [];
      const uids = found.sort((a, z) => z - a).slice(0, limit);
      const rows: unknown[] = [];
      if (uids.length) {
        for await (const m of c.fetch(uids, { uid: true, flags: true, envelope: true }, { uid: true })) {
          rows.push({ uid: m.uid, from: addr(m.envelope?.from), subject: m.envelope?.subject ?? '', date: m.envelope?.date ?? null, flags: [...(m.flags ?? [])] });
        }
      }
      return { total: found.length, messages: (rows as { uid: number }[]).sort((a, z) => z.uid - a.uid) };
    } finally { lock.release(); }
  });
  res.json(out);
}));

// POST /search {folder, text, limit?}  (UID SEARCH TEXT)
claude.post('/search', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const folder = str(b.folder ?? 'INBOX', 'folder');
  const text = str(b.text, 'text', 200);
  const limit = Math.min(Math.max(Number(b.limit) || 25, 1), 100);
  const out = await run(req, async (c) => {
    const lock = await c.getMailboxLock(folder, { readOnly: true });
    try {
      const found = (await c.search({ text }, { uid: true })) || [];
      const uids = found.sort((a, z) => z - a).slice(0, limit);
      const rows: { uid: number }[] = [];
      if (uids.length) {
        for await (const m of c.fetch(uids, { uid: true, flags: true, envelope: true }, { uid: true })) {
          rows.push({ uid: m.uid, from: addr(m.envelope?.from), subject: m.envelope?.subject ?? '', date: m.envelope?.date ?? null, flags: [...(m.flags ?? [])] } as { uid: number });
        }
      }
      return { total: found.length, messages: rows.sort((a, z) => z.uid - a.uid) };
    } finally { lock.release(); }
  });
  res.json(out);
}));

// POST /read {folder, uid}  (BODY.PEEK[]: read status unchanged)
claude.post('/read', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const folder = str(b.folder ?? 'INBOX', 'folder');
  const uid = uidOf(b.uid);
  const out = await run(req, async (c) => {
    const lock = await c.getMailboxLock(folder, { readOnly: true });
    try {
      const m = await c.fetchOne(String(uid), { uid: true, flags: true, source: true }, { uid: true });
      if (!m || !m.source) throw new AppError(404, 'Bericht niet gevonden');
      const p = await simpleParser(m.source);
      const html = typeof p.html === 'string' ? p.html : '';
      const text = (p.text && p.text.trim()) ? p.text : html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
      return {
        uid, flags: [...(m.flags ?? [])], from: p.from?.text ?? '', to: p.to ? (Array.isArray(p.to) ? p.to.map((x) => x.text).join(', ') : p.to.text) : '',
        cc: p.cc ? (Array.isArray(p.cc) ? p.cc.map((x) => x.text).join(', ') : p.cc.text) : '', subject: p.subject ?? '', date: p.date ?? null, messageId: p.messageId ?? null,
        attachments: (p.attachments ?? []).map((a) => ({ filename: a.filename ?? '(naamloos)', contentType: a.contentType, size: a.size })),
        text: text.slice(0, MAX_BODY), truncated: text.length > MAX_BODY,
      };
    } finally { lock.release(); }
  });
  res.json(out);
}));

// POST /move {folder, uid, to}  (UID MOVE, target folder must exist)
claude.post('/move', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const folder = str(b.folder ?? 'INBOX', 'folder');
  const to = str(b.to, 'to');
  const uid = uidOf(b.uid);
  await run(req, async (c) => {
    const boxes = await c.list();
    if (!boxes.some((m) => m.path === to)) throw new AppError(404, `Doelmap "${to}" bestaat niet (zie /folders)`);
    const lock = await c.getMailboxLock(folder);
    try { await c.messageMove(String(uid), to, { uid: true }); } finally { lock.release(); }
  });
  res.json({ ok: true, uid, from: folder, to });
}));

// POST /flag {folder, uid, flagged: boolean}  (only \Flagged)
claude.post('/flag', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const folder = str(b.folder ?? 'INBOX', 'folder');
  const uid = uidOf(b.uid);
  if (typeof b.flagged !== 'boolean') throw new AppError(400, 'flagged (true of false) ontbreekt');
  await run(req, async (c) => {
    const lock = await c.getMailboxLock(folder);
    try {
      if (b.flagged) await c.messageFlagsAdd(String(uid), ['\\Flagged'], { uid: true });
      else await c.messageFlagsRemove(String(uid), ['\\Flagged'], { uid: true });
    } finally { lock.release(); }
  });
  res.json({ ok: true, uid, flagged: b.flagged });
}));

const clean = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
const encWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

// POST /draft {to, subject, text, cc?, from?}  -> APPEND to "Drafts" with (\Draft \Seen). Nothing is sent.
claude.post('/draft', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const to = clean(str(b.to, 'to', 500)), subject = clean(str(b.subject ?? '', 'subject', 300).toString() || ''), text = str(b.text, 'text', 100000);
  const cc = typeof b.cc === 'string' ? clean(b.cc).slice(0, 500) : '';
  const files = await loadMailAttachments((req as Request & { ic?: Who }).ic!.userId, b.attachments);
  const out = await run(req, async (c) => {
    const user = (c as unknown as { authenticated?: string }).authenticated;
    const from = typeof b.from === 'string' && b.from ? clean(b.from).slice(0, 200) : '';
    const raw = files.length ? await new Promise<Buffer>((resolve, reject) => {
      new MailComposer({ from: from || user || undefined, to, cc: cc || undefined, subject, text, headers: { 'X-Unsent': '1' },
        attachments: files.map((f) => ({ filename: f.fileName, content: f.data, contentType: f.mimetype })) }).compile().build((e, o) => (e ? reject(e) : resolve(o)));
    }) : [
      from ? `From: ${from}` : (user ? `From: ${user}` : ''),
      `To: ${to}`, cc ? `Cc: ${cc}` : '', `Subject: ${encWord(subject)}`, `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', 'X-Unsent: 1', '',
      (Buffer.from(text, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join('\r\n'), '',
    ].filter((l, i) => l !== '' || i >= 8).join('\r\n');
    // drafts folder by SPECIAL-USE (Gmail: "[Gmail]/Concepten" in Dutch), fallback "Drafts"
    const drafts = (await c.list()).find((m) => m.specialUse === '\\Drafts')?.path ?? 'Drafts';
    const r = await c.append(drafts, raw, ['\\Draft', '\\Seen']);
    return { ok: true, folder: drafts, uid: r ? r.uid ?? null : null, attachments: files.length ? auditFiles(files) : undefined };
  });
  if (files.length) await auditLog((req as Request & { ic?: Who }).ic!.userId, 'mail.draft.attachments', 'connector', (req as Request & { ic?: Who }).ic!.connectorId, '127.0.0.1', { to, subject, files: auditFiles(files) });
  res.json(out);
}));

const addrList = (v: unknown, what: string, required: boolean): string => {
  if (v === undefined || v === null || v === '') { if (required) throw new AppError(400, `${what} ontbreekt`); return ''; }
  if (typeof v !== 'string' || v.length > 1000) throw new AppError(400, `${what} is ongeldig`);
  const parts = clean(v).split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  if (parts.length > 20) throw new AppError(400, `${what}: hooguit 20 adressen`);
  for (const p of parts) if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(p.replace(/^.*<([^>]+)>$/, '$1'))) throw new AppError(400, `${what}: "${p}" is geen geldig e-mailadres`);
  return parts.join(', ');
};

// POST /send {to, subject, text, cc?, bcc?, inReplyTo?}  -> SMTP, copy in Sent. Only when the owner switched sending on; daily limit.
claude.post('/send', wrap(async (req, res) => {
  const w = (req as Request & { ic?: Who }).ic!;
  const b = req.body as Record<string, unknown>;
  const to = addrList(b.to, 'to', true), cc = addrList(b.cc, 'cc', false), bcc = addrList(b.bcc, 'bcc', false);
  const subject = clean(typeof b.subject === 'string' ? b.subject : '').slice(0, 300);
  const text = str(b.text, 'text', 100000);
  const inReplyTo = typeof b.inReplyTo === 'string' && /^<[^<>\s]{3,300}>$/.test(b.inReplyTo.trim()) ? b.inReplyTo.trim() : undefined;
  if (!subject) throw new AppError(400, 'subject ontbreekt');
  const files = await loadMailAttachments(w.userId, b.attachments);
  try {
    const r = await sendMail(w.userId, w.connectorId, { to, cc, bcc, subject, text, inReplyTo, attachments: files.map((f) => ({ filename: f.fileName, content: f.data, contentType: f.mimetype })) });
    await auditLog(w.userId, 'mail.send', 'connector', w.connectorId, '127.0.0.1', { from: r.from, to, cc, bcc, subject, messageId: r.messageId, count: r.count, limit: r.limit, ...(files.length ? { attachments: auditFiles(files) } : {}) });
    res.json({ ok: true, messageId: r.messageId, from: r.from, sentFolder: r.sentFolder, sentToday: r.count, dailyLimit: r.limit });
  } catch (e) {
    if (!(e instanceof SendBlocked)) throw e;
    await auditLog(w.userId, 'mail.send.blocked', 'connector', w.connectorId, '127.0.0.1', { to, subject, status: e.status, reason: e.message.slice(0, 200), ...(files.length ? { attachments: auditFiles(files) } : {}) });
    if (e.limitHit && await redis.set(`mailsend-notified:${w.connectorId}:${new Date().toISOString().slice(0, 10)}`, '1', 'EX', 26 * 3600, 'NX')) {
      await sendPushToUser(w.userId, { title: 'Daglimiet mail bereikt', body: `Claude probeerde meer mail te versturen dan de daglimiet toestaat. Niets verstuurd; verhoog de limiet onder Instellingen > E-mail als dat de bedoeling was.`, url: '/settings/m365', tag: `mailsend-${w.connectorId}` }).catch(() => undefined);
    }
    throw new AppError(e.status, e.message);
  }
}));

claude.use((_req, _res, next) => next(new AppError(404, 'Onbekend pad: gebruik /folders, /messages, /search, /read, /move, /flag, /draft of /send')));
icloudRouter.use('/claude', claude);
