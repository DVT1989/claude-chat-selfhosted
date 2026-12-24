import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { requireAuth } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { startOutlookLogin, outlookLoginStatus, outlookForToken, cachedOutlookAccess, dropOutlookCache, graphBase, withOutlookSend, OutlookSendBlocked } from '../services/outlook';
import { auditLog } from '../middleware/auth';
import { loadMailAttachments, auditFiles, SendFile } from '../services/sendFiles';
import { sendPushToUser } from '../services/pushNotifications';
import { redis } from '../redis';

/** Outlook.com (personal Microsoft account). /login for the settings page, /claude = loopback proxy for Claude (Graph). */
export const outlookRouter = Router();

// ---- Claude inside this container: loopback + per-run token (x-outlook-token). Read, search, move, flag, draft, send (owner's switch + daily limit); no delete.
const claude = Router();
claude.use(express.json({ limit: '5mb' }));
type Who = { userId: string; connectorId: string };
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const who = await outlookForToken(String(req.headers['x-outlook-token'] ?? req.headers['x-mail-token'] ?? ''));
    if (!who) throw new AppError(401, 'Token ongeldig of verlopen (alleen toegekende agents krijgen een token)');
    (req as Request & { ol?: Who }).ol = who;
    next();
  } catch (err) { next(err); }
});
const wrap = (h: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => { h(req, res).catch(next); };
const str = (v: unknown, what: string, max = 500): string => {
  if (typeof v !== 'string' || !v.length || v.length > max) throw new AppError(400, `${what} ontbreekt of is ongeldig`);
  return v;
};

/** Graph call as the connector's owner; one retry with a fresh token on 401. */
async function graph(req: Request, path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Record<string, unknown>> {
  const w = (req as Request & { ol?: Who }).ol!;
  const call = async () => fetch(`${graphBase()}/v1.0${path}`, {
    ...init, signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${await cachedOutlookAccess(w.userId, w.connectorId)}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  let r = await call().catch((e: Error) => { throw new AppError(502, `Outlook niet bereikbaar: ${e.message}`); });
  if (r.status === 401) { dropOutlookCache(w.connectorId); r = await call(); }
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) {
    const msg = String((j.error as { message?: string } | undefined)?.message ?? `HTTP ${r.status}`);
    throw new AppError(r.status === 404 ? 404 : r.status === 400 ? 400 : 502, `Outlook: ${msg.slice(0, 300)}`);
  }
  return j;
}

const WELL_KNOWN = new Set(['inbox', 'drafts', 'sentitems', 'archive', 'junkemail', 'deleteditems', 'outbox', 'conversationhistory', 'scheduled']);
type Folder = { id: string; displayName: string; parentFolderId?: string; totalItemCount?: number; unreadItemCount?: number; childFolderCount?: number };
async function allFolders(req: Request): Promise<Array<Folder & { path: string }>> {
  const out: Array<Folder & { path: string }> = [];
  const walk = async (url: string, prefix: string, depth: number) => {
    const j = await graph(req, url);
    for (const f of (j.value as Folder[] | undefined) ?? []) {
      const path = prefix ? `${prefix}/${f.displayName}` : f.displayName;
      out.push({ ...f, path });
      if (f.childFolderCount && depth < 3) await walk(`/me/mailFolders/${f.id}/childFolders?$top=100&$select=id,displayName,totalItemCount,unreadItemCount,childFolderCount`, path, depth + 1);
    }
  };
  await walk('/me/mailFolders?$top=100&$select=id,displayName,totalItemCount,unreadItemCount,childFolderCount', '', 0);
  return out;
}
/** Folder = well-known name (inbox, archive, ...), a Graph id, or a name/path as /folders shows it. */
async function folderId(req: Request, v: unknown): Promise<string> {
  const f = str(v ?? 'inbox', 'folder', 400);
  if (WELL_KNOWN.has(f.toLowerCase())) return f.toLowerCase();
  if (f.length > 60 && /^[A-Za-z0-9_=+/-]+$/.test(f)) return f;
  const hit = (await allFolders(req)).find((x) => x.path.toLowerCase() === f.toLowerCase() || x.displayName.toLowerCase() === f.toLowerCase());
  if (!hit) throw new AppError(404, `Map "${f}" bestaat niet (zie /folders)`);
  return hit.id;
}
const enc = encodeURIComponent;
const SEL = 'id,subject,from,receivedDateTime,isRead,flag,hasAttachments,bodyPreview';
type Msg = { id: string; subject?: string; from?: { emailAddress?: { name?: string; address?: string } }; receivedDateTime?: string; isRead?: boolean; flag?: { flagStatus?: string }; hasAttachments?: boolean; bodyPreview?: string };
const row = (m: Msg) => ({
  id: m.id, from: m.from?.emailAddress ? (m.from.emailAddress.name ? `${m.from.emailAddress.name} <${m.from.emailAddress.address}>` : m.from.emailAddress.address ?? '') : '',
  subject: m.subject ?? '', date: m.receivedDateTime ?? null, read: !!m.isRead, flagged: m.flag?.flagStatus === 'flagged', attachments: !!m.hasAttachments, preview: (m.bodyPreview ?? '').slice(0, 160),
});
const kql = (s: string) => s.replace(/["\\]/g, ' ').trim();

// GET /outlook/claude/folders
claude.get('/folders', wrap(async (req, res) => {
  const f = await allFolders(req);
  res.json({ folders: f.map((x) => ({ path: x.path, id: x.id, total: x.totalItemCount ?? null, unread: x.unreadItemCount ?? null })), wellKnown: [...WELL_KNOWN] });
}));

// POST /messages {folder?, from?, subject?, text?, unseen?, flagged?, since?, limit?}  (newest first)
claude.post('/messages', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const fid = await folderId(req, b.folder);
  const limit = Math.min(Math.max(Number(b.limit) || 25, 1), 100);
  const since = typeof b.since === 'string' && !isNaN(Date.parse(b.since)) ? new Date(b.since) : null;
  const terms: string[] = [];
  if (typeof b.from === 'string' && b.from) terms.push(`from:${kql(b.from)}`);
  if (typeof b.subject === 'string' && b.subject) terms.push(`subject:${kql(b.subject)}`);
  if (typeof b.text === 'string' && b.text) terms.push(kql(b.text));
  let msgs: Msg[];
  if (terms.length) {
    // $search can't be combined with $filter/$orderby: filter the rest here
    const j = await graph(req, `/me/mailFolders/${enc(fid)}/messages?$search=${enc(`"${terms.join(' ')}"`)}&$top=${Math.min(limit * 3, 250)}&$select=${SEL}`);
    msgs = ((j.value as Msg[]) ?? []).filter((m) => (b.unseen !== true || !m.isRead) && (b.flagged !== true || m.flag?.flagStatus === 'flagged') && (!since || Date.parse(m.receivedDateTime ?? '') >= since.getTime()))
      .sort((a, z) => Date.parse(z.receivedDateTime ?? '') - Date.parse(a.receivedDateTime ?? '')).slice(0, limit);
  } else {
    const f: string[] = [];
    if (b.unseen === true) f.push('isRead eq false');
    if (b.flagged === true) f.push("flag/flagStatus eq 'flagged'");
    if (since) f.push(`receivedDateTime ge ${since.toISOString()}`);
    const j = await graph(req, `/me/mailFolders/${enc(fid)}/messages?$top=${limit}&$select=${SEL}&$orderby=receivedDateTime desc${f.length ? `&$filter=${enc(f.join(' and '))}` : ''}`);
    msgs = (j.value as Msg[]) ?? [];
  }
  res.json({ messages: msgs.map(row) });
}));

// POST /search {text, folder?, limit?}  (KQL $search; without folder: the whole mailbox)
claude.post('/search', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const text = kql(str(b.text, 'text', 200));
  const limit = Math.min(Math.max(Number(b.limit) || 25, 1), 100);
  const base = b.folder ? `/me/mailFolders/${enc(await folderId(req, b.folder))}/messages` : '/me/messages';
  const j = await graph(req, `${base}?$search=${enc(`"${text}"`)}&$top=${limit}&$select=${SEL},parentFolderId`);
  res.json({ messages: ((j.value as Msg[]) ?? []).map(row) });
}));

// POST /read {id}  (read status unchanged)
claude.post('/read', wrap(async (req, res) => {
  const id = enc(str((req.body as Record<string, unknown>).id, 'id', 400));
  const m = await graph(req, `/me/messages/${id}?$select=subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,flag,body,hasAttachments`, { headers: { Prefer: 'outlook.body-content-type="text"' } }) as Record<string, unknown> & Msg;
  const list = (a: unknown) => ((a as Array<{ emailAddress?: { name?: string; address?: string } }>) ?? []).map((x) => x.emailAddress?.name ? `${x.emailAddress.name} <${x.emailAddress.address}>` : x.emailAddress?.address ?? '').join(', ');
  const text = String((m.body as { content?: string } | undefined)?.content ?? '').replace(/\r/g, '').replace(/\n\s*\n+/g, '\n\n').trim();
  const att = m.hasAttachments ? ((await graph(req, `/me/messages/${id}/attachments?$select=name,contentType,size`)).value as Array<{ name?: string; contentType?: string; size?: number }> ?? []) : [];
  res.json({
    ...row(m), to: list(m.toRecipients), cc: list(m.ccRecipients),
    attachments: att.map((a) => ({ filename: a.name ?? '(naamloos)', contentType: a.contentType, size: a.size })),
    text: text.slice(0, 20000), truncated: text.length > 20000,
  });
}));

// POST /move {id, to}  (not to Deleted Items: deleting is not allowed)
claude.post('/move', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const id = str(b.id, 'id', 400);
  const to = await folderId(req, b.to);
  if (to === 'deleteditems' || to === 'recoverableitemsdeletions') throw new AppError(403, 'Verwijderen (ook naar Verwijderde items) mag niet');
  const j = await graph(req, `/me/messages/${enc(id)}/move`, { method: 'POST', body: JSON.stringify({ destinationId: to }) });
  res.json({ ok: true, id: j.id ?? null, to: b.to });
}));

// POST /flag {id, flagged?: boolean, read?: boolean}
claude.post('/flag', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const id = str(b.id, 'id', 400);
  const patch: Record<string, unknown> = {};
  if (typeof b.flagged === 'boolean') patch.flag = { flagStatus: b.flagged ? 'flagged' : 'notFlagged' };
  if (typeof b.read === 'boolean') patch.isRead = b.read;
  if (!Object.keys(patch).length) throw new AppError(400, 'Geef flagged en/of read (true of false) mee');
  await graph(req, `/me/messages/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  res.json({ ok: true, id, ...patch });
}));

// POST /draft {to, subject, text, cc?}  -> new message in Drafts. Nothing is sent.
const rcpts = (s: string) => s.split(/[,;]/).map((x) => x.trim()).filter(Boolean).slice(0, 50).map((x) => {
  const m = x.match(/^(.*)<([^>]+)>$/);
  return { emailAddress: m ? { name: m[1].trim().replace(/^"|"$/g, ''), address: m[2].trim() } : { address: x } };
});
// Attachments go inline through Graph (JSON, base64): the whole request has to stay under ~4 MB, so max 3 MB of files in total (otherwise 413).
const OUTLOOK_MAX_TOTAL = 3 * 1024 * 1024;
const outlookFiles = (userId: string, raw: unknown) => loadMailAttachments(userId, raw, OUTLOOK_MAX_TOTAL).catch((e) => {
  if (e instanceof AppError && e.statusCode === 413) throw new AppError(413, `${e.message}. Outlook.com neemt hier tot ${OUTLOOK_MAX_TOTAL / 1024 / 1024} MB aan bijlagen per mail; verklein het bestand of deel het via OneDrive.`);
  throw e;
});
const graphFiles = (files: SendFile[]) => files.map((f) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: f.fileName, contentType: f.mimetype, contentBytes: f.data.toString('base64') }));
claude.post('/draft', wrap(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const to = str(b.to, 'to', 1000), text = str(b.text, 'text', 100000);
  const subject = typeof b.subject === 'string' ? b.subject.replace(/[\r\n]+/g, ' ').slice(0, 300) : '';
  const w = (req as Request & { ol?: Who }).ol!;
  const files = await outlookFiles(w.userId, b.attachments);
  const j = await graph(req, '/me/messages', { method: 'POST', body: JSON.stringify({
    subject, body: { contentType: 'Text', content: text }, toRecipients: rcpts(to), ccRecipients: typeof b.cc === 'string' ? rcpts(b.cc) : [],
    ...(files.length ? { attachments: graphFiles(files) } : {}),
  }) });
  if (files.length) await auditLog(w.userId, 'mail.draft.attachments', 'connector', w.connectorId, '127.0.0.1', { to, subject, files: auditFiles(files) });
  res.json({ ok: true, folder: 'drafts', id: j.id ?? null, webLink: j.webLink ?? null, attachments: files.length ? auditFiles(files) : undefined });
}));

// POST /send {to, subject, text, cc?, bcc?} = new mail, or {replyTo: id, text, replyAll?, cc?} = reply in the thread.
// Graph files the copy in Sent items itself. Only when the owner switched sending on; daily limit; audit log.
const addrs = (v: unknown, what: string, required: boolean): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) { if (required) throw new AppError(400, `${what} ontbreekt`); return ''; }
  const parts = s.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  if (parts.length > 50) throw new AppError(400, `${what}: maximaal 50 adressen`);
  for (const p of parts) if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(p.replace(/^.*<([^>]+)>$/, '$1'))) throw new AppError(400, `${what}: "${p}" is geen geldig e-mailadres`);
  return parts.join(', ');
};
claude.post('/send', wrap(async (req, res) => {
  const w = (req as Request & { ol?: Who }).ol!;
  const b = req.body as Record<string, unknown>;
  const text = str(b.text, 'text', 100000);
  const replyTo = typeof b.replyTo === 'string' && b.replyTo.trim() ? str(b.replyTo.trim(), 'replyTo', 400) : '';
  const to = addrs(b.to, 'to', !replyTo), cc = addrs(b.cc, 'cc', false), bcc = addrs(b.bcc, 'bcc', false);
  const subject = typeof b.subject === 'string' ? b.subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 300) : '';
  if (!replyTo && !subject) throw new AppError(400, 'subject ontbreekt');
  const replyAll = b.replyAll === true;
  const files = await outlookFiles(w.userId, b.attachments);
  try {
    const r = await withOutlookSend(w.userId, w.connectorId, async () => {
      if (replyTo) {
        const message: Record<string, unknown> = {};
        if (to) message.toRecipients = rcpts(to);
        if (cc) message.ccRecipients = rcpts(cc);
        if (bcc) message.bccRecipients = rcpts(bcc);
        const body = JSON.stringify({ comment: text, ...(Object.keys(message).length ? { message } : {}) });
        if (!files.length) await graph(req, `/me/messages/${enc(replyTo)}/${replyAll ? 'replyAll' : 'reply'}`, { method: 'POST', body });
        else {
          // reply with attachments: create the reply draft, add the files, then send it
          const d = await graph(req, `/me/messages/${enc(replyTo)}/${replyAll ? 'createReplyAll' : 'createReply'}`, { method: 'POST', body });
          const did = String(d.id ?? '');
          if (!did) throw new AppError(502, 'Outlook: antwoordconcept maken mislukt');
          for (const a of graphFiles(files)) await graph(req, `/me/messages/${enc(did)}/attachments`, { method: 'POST', body: JSON.stringify(a) });
          await graph(req, `/me/messages/${enc(did)}/send`, { method: 'POST' });
        }
      } else {
        await graph(req, '/me/sendMail', { method: 'POST', body: JSON.stringify({ saveToSentItems: true, message: {
          subject, body: { contentType: 'Text', content: text }, toRecipients: rcpts(to), ccRecipients: cc ? rcpts(cc) : [], bccRecipients: bcc ? rcpts(bcc) : [],
          ...(files.length ? { attachments: graphFiles(files) } : {}),
        } }) });
      }
      return {};
    });
    await auditLog(w.userId, 'mail.send', 'connector', w.connectorId, '127.0.0.1', { from: r.from, to, cc, bcc, subject, replyTo: replyTo || undefined, replyAll: replyAll || undefined, count: r.count, limit: r.limit, ...(files.length ? { attachments: auditFiles(files) } : {}) });
    res.json({ ok: true, from: r.from, sentFolder: 'sentitems', reply: !!replyTo, sentToday: r.count, dailyLimit: r.limit });
  } catch (e) {
    if (!(e instanceof OutlookSendBlocked)) throw e;
    await auditLog(w.userId, 'mail.send.blocked', 'connector', w.connectorId, '127.0.0.1', { to, subject, status: e.status, reason: e.message.slice(0, 200), ...(files.length ? { attachments: auditFiles(files) } : {}) });
    if (e.limitHit && await redis.set(`mailsend-notified:${w.connectorId}:${new Date().toISOString().slice(0, 10)}`, '1', 'EX', 26 * 3600, 'NX')) {
      await sendPushToUser(w.userId, { title: 'Daglimiet mail bereikt', body: 'Claude probeerde meer mail te versturen dan de daglimiet toestaat. Niets verstuurd; verhoog de limiet onder Instellingen > E-mail als dat de bedoeling was.', url: '/settings/m365', tag: `mailsend-${w.connectorId}` }).catch(() => undefined);
    }
    throw new AppError(e.status, e.message);
  }
}));

claude.use((_req, _res, next) => next(new AppError(404, 'Onbekend pad: gebruik /folders, /messages, /search, /read, /move, /flag, /draft of /send')));
outlookRouter.use('/claude', claude);

// ---- settings page (logged-in user): device-code login on /consumers
const app = Router();
app.use(requireAuth);
app.post('/login', async (req: Request, res: Response, next: NextFunction) => {
  try { res.json(await startOutlookLogin(req.user!.userId)); } catch (err) { next(new AppError(502, (err as Error).message)); }
});
app.get('/login', (req: Request, res: Response) => {
  const s = outlookLoginStatus(req.user!.userId);
  res.json(s ? { status: s.status, message: s.message ?? null, account: s.account ?? null } : { status: 'none' });
});
outlookRouter.use(app);
