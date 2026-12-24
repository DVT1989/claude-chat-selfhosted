import { query } from '../db';
import { AppError } from '../middleware/errorHandler';
import { auditLog } from '../middleware/auth';
import { sendPushToUser } from './pushNotifications';
import { decrypt } from './crypto';
import * as tg from './telegram/api';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { config } from '../config';

/** Verzoeken van gebruikers aan alle actieve admins: de eerste beslissing telt, 7 dagen geldig. */
export type ReqStatus = 'pending' | 'approved' | 'rejected' | 'done' | 'failed' | 'expired';
export interface AdminRequest {
  id: string; user_id: string; user_name?: string; conversation_id: string | null;
  title: string; reason: string; command: string | null; status: ReqStatus;
  decided_by: string | null; decided_by_name?: string | null; decided_at: string | null;
  result: string | null; created_at: string; expires_at: string;
  /** 'general' (default) or 'admin_run': a follow-up question in a run_as_admin task chat that may run privileged after approval */
  kind: 'general' | 'admin_run'; message_id: string | null;
}

const MAX_OPEN = 5, MAX_PER_DAY = 20;
const EXPIRE_DAYS = 7;

export async function ensureAdminRequestsSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS admin_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id UUID,
    title TEXT NOT NULL, reason TEXT NOT NULL, command TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by UUID, decided_at TIMESTAMPTZ, result TEXT,
    notices JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '${EXPIRE_DAYS} days'
  )`);
  await query("ALTER TABLE admin_requests ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'general'");
  await query('ALTER TABLE admin_requests ADD COLUMN IF NOT EXISTS message_id UUID');
  await query('ALTER TABLE admin_requests ADD COLUMN IF NOT EXISTS run_msg_id UUID');
  await query('CREATE INDEX IF NOT EXISTS admin_requests_status_idx ON admin_requests (status, created_at DESC)');
}

const COLS = `r.id, r.user_id, u.name AS user_name, r.conversation_id, r.title, r.reason, r.command, r.status,
  r.decided_by, d.name AS decided_by_name, r.decided_at, r.result, r.created_at, r.expires_at, r.kind, r.message_id`;
const FROM = 'FROM admin_requests r JOIN users u ON u.id = r.user_id LEFT JOIN users d ON d.id = r.decided_by';

export async function listRequests(opts: { userId?: string; open?: boolean }): Promise<AdminRequest[]> {
  const where: string[] = []; const p: unknown[] = [];
  if (opts.userId) { p.push(opts.userId); where.push(`r.user_id = $${p.length}`); }
  if (opts.open) where.push("r.status IN ('pending','approved')");
  const r = await query<AdminRequest>(`SELECT ${COLS} ${FROM} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.created_at DESC LIMIT 100`, p);
  return r.rows;
}

async function getRequest(id: string): Promise<AdminRequest> {
  const r = await query<AdminRequest>(`SELECT ${COLS} ${FROM} WHERE r.id = $1`, [id]);
  if (!r.rows[0]) throw new AppError(404, 'Verzoek niet gevonden');
  return r.rows[0];
}

const clip = (s: string, n: number) => s.trim().slice(0, n);
const UUID = /^[0-9a-f-]{36}$/i;

/** The run_as_admin task whose chat this is (owner = the task's user), or null. */
export async function adminTaskOfConversation(convId: string): Promise<{ taskId: string; ownerId: string } | null> {
  if (!UUID.test(convId)) return null;
  const r = await query<{ id: string; user_id: string }>(
    `SELECT t.id, t.user_id FROM scheduled_tasks t JOIN conversations c ON c.id = t.conversation_id
      WHERE t.conversation_id = $1 AND t.run_as_admin = TRUE AND c.status != 'deleted' AND c.user_id = t.user_id`, [convId]);
  return r.rows[0] ? { taskId: r.rows[0].id, ownerId: r.rows[0].user_id } : null;
}

/** Instruction for a non-admin follow-up in a run_as_admin task chat (added to that run's prompt). */
export function adminRunRequestNote(): string {
  return [
    'Dit is het gesprek van een taak die met admin-rechten draait, maar deze vervolgvraag draait zonder die rechten. Heeft de vraag admin-rechten nodig, dan kun je dat niet zelf doen: dien een verzoek in van soort admin_run (kind) voor deze vervolgvraag. Een admin keurt het goed in de app of via Telegram; daarna voert het systeem deze vraag automatisch met admin-rechten uit in dit gesprek en meldt de uitkomst hier. Voer er zelf niets voor uit.',
    'curl -s -H "$(MT)" -H "Content-Type: application/json" http://127.0.0.1:4000/requests/claude -d "{\"kind\":\"admin_run\",\"title\":\"Korte titel\",\"reason\":\"Waarom admin-rechten nodig zijn\",\"conversationId\":\"$CC_CONVERSATION_ID\"}"   # messageId weglaten = de laatste vraag van de gebruiker in dit gesprek',
  ].join('\n');
}

/** Server-side check for an admin_run request: the conversation belongs to a run_as_admin task (owner still an active admin),
 *  the requester has access, and the message is a typed user message in it (default: the latest one). */
async function validateAdminRun(userId: string, conversationId: string | null, messageId: string | null | undefined): Promise<{ conv: string; msg: string; text: string }> {
  if (!conversationId || !UUID.test(conversationId)) throw new AppError(400, 'conversationId ontbreekt of is ongeldig');
  const t = await adminTaskOfConversation(conversationId);
  if (!t) throw new AppError(403, "Dit gesprek hoort niet bij een taak met 'Run als admin'");
  const { convAccess } = await import('./sharedProjects');
  if (!await convAccess(conversationId, userId)) throw new AppError(403, 'Geen toegang tot dit gesprek');
  const owner = (await query<{ role: string }>('SELECT role FROM users WHERE id = $1 AND is_active = true', [t.ownerId])).rows[0];
  if (owner?.role !== 'admin') throw new AppError(403, 'De eigenaar van de taak is geen beheerder');
  if (messageId && !UUID.test(messageId)) throw new AppError(400, 'Ongeldig messageId');
  const m = (await query<{ id: string; content: string }>(
    `SELECT id, content FROM messages WHERE conversation_id = $1 AND role = 'user' AND (metadata->>'auto') IS NULL AND metadata->>'choice' IS NULL
       ${messageId ? 'AND id = $2' : ''} ORDER BY created_at DESC LIMIT 1`, messageId ? [conversationId, messageId] : [conversationId])).rows[0];
  if (!m) throw new AppError(404, 'Geen vervolgvraag van de gebruiker gevonden in dit gesprek');
  return { conv: conversationId, msg: m.id, text: m.content };
}

export async function createRequest(userId: string, conversationId: string | null, b: { title: string; reason: string; command?: string | null; kind?: 'general' | 'admin_run'; messageId?: string | null }): Promise<AdminRequest> {
  const title = clip(b.title, 120), reason = clip(b.reason, 2000);
  let command = b.command ? clip(b.command, 2000) : null;
  if (!title || !reason) throw new AppError(400, 'Titel en reden zijn verplicht');
  const open = Number((await query<{ n: string }>("SELECT count(*) AS n FROM admin_requests WHERE user_id = $1 AND status IN ('pending','approved')", [userId])).rows[0].n);
  if (open >= MAX_OPEN) throw new AppError(429, `Je hebt al ${MAX_OPEN} openstaande verzoeken`);
  const day = Number((await query<{ n: string }>("SELECT count(*) AS n FROM admin_requests WHERE user_id = $1 AND created_at > now() - interval '1 day'", [userId])).rows[0].n);
  if (day >= MAX_PER_DAY) throw new AppError(429, 'Daglimiet voor verzoeken bereikt');
  let adminRun: { conv: string; msg: string; text: string } | null = null;
  if (b.kind === 'admin_run') {
    adminRun = await validateAdminRun(userId, conversationId, b.messageId);
    const dup = await query("SELECT 1 FROM admin_requests WHERE kind = 'admin_run' AND message_id = $1 AND status IN ('pending','approved','done')", [adminRun.msg]);
    if (dup.rowCount) throw new AppError(409, 'Voor deze vervolgvraag is al een verzoek ingediend');
    command = clip(adminRun.text, 2000);
  }
  const conv = adminRun ? adminRun.conv : conversationId && /^[0-9a-f-]{36}$/i.test(conversationId)
    ? (await query<{ id: string }>('SELECT id FROM conversations WHERE id = $1 AND user_id = $2', [conversationId, userId])).rows[0]?.id ?? null : null;
  const ins = await query<{ id: string }>(
    'INSERT INTO admin_requests (user_id, conversation_id, title, reason, command, kind, message_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [userId, conv, title, reason, command, adminRun ? 'admin_run' : 'general', adminRun?.msg ?? null]);
  const req = await getRequest(ins.rows[0].id);
  await auditLog(userId, 'admin_request.create', 'admin_request', req.id, '', { title, kind: req.kind, ...(adminRun ? { conversation_id: adminRun.conv, message_id: adminRun.msg } : {}) });
  void notifyAdmins(req).catch((e) => console.error('[adminRequests] notify failed:', e));
  return req;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function notifyAdmins(req: AdminRequest): Promise<void> {
  const admins = (await query<{ id: string }>("SELECT id FROM users WHERE role = 'admin' AND is_active = true")).rows;
  const notices: Array<{ userId: string; chatId: number; messageId: number }> = [];
  const text = `<b>${req.kind === 'admin_run' ? 'Run als admin, verzoek van' : 'Verzoek van'} ${esc(req.user_name ?? 'gebruiker')}</b>\n${esc(req.title)}\n\n${esc(req.reason.slice(0, 600))}`
    + (req.command ? `\n\n<pre>${esc(req.command.slice(0, 500))}</pre>` : '');
  for (const a of admins) {
    await sendPushToUser(a.id, { title: `Verzoek van ${req.user_name ?? 'gebruiker'}`, body: req.title, url: '/settings/verzoeken', tag: `adminreq-${req.id}` }).catch(() => undefined);
    const link = (await query<{ bot_token_enc: string | null; chat_id: string | null }>(
      'SELECT bot_token_enc, chat_id FROM telegram_links WHERE user_id = $1 AND enabled = true AND bot_token_enc IS NOT NULL AND chat_id IS NOT NULL AND migrated_at IS NULL', [a.id])).rows[0];
    if (!link?.bot_token_enc || !link.chat_id) continue;
    try {
      const m = await tg.sendMessageKeyboard(decrypt(link.bot_token_enc), Number(link.chat_id), text,
        [[{ text: '✅ Goedkeuren', callback_data: `ar:a:${req.id}` }, { text: '❌ Afwijzen', callback_data: `ar:r:${req.id}` }]]);
      notices.push({ userId: a.id, chatId: Number(link.chat_id), messageId: m.message_id });
    } catch (e) { console.error('[adminRequests] telegram notice failed:', (e as Error).message); }
  }
  if (notices.length) await query('UPDATE admin_requests SET notices = $2::jsonb WHERE id = $1', [req.id, JSON.stringify(notices)]);
}

/** Tell the requester: as an assistant message in their conversation (if any) plus a push. */
async function tellUser(req: AdminRequest, text: string): Promise<void> {
  if (req.conversation_id) {
    await query("INSERT INTO messages (conversation_id, role, content, metadata) VALUES ($1, 'assistant', $2, $3::jsonb)",
      [req.conversation_id, text, JSON.stringify({ admin_request_id: req.id })]).catch((e) => console.error('[adminRequests] message failed:', e));
  }
  await sendPushToUser(req.user_id, { title: 'Verzoek bijgewerkt', body: text.slice(0, 120), url: '/settings/mijn-claude', conversationId: req.conversation_id ?? undefined, tag: `adminreq-${req.id}` }).catch(() => undefined);
}

/** Update the Telegram messages of all admins so the buttons disappear. */
async function closeNotices(id: string, line: string): Promise<void> {
  const r = await query<{ notices: Array<{ userId: string; chatId: number; messageId: number }>; title: string }>('SELECT notices, title FROM admin_requests WHERE id = $1', [id]);
  const row = r.rows[0]; if (!row?.notices?.length) return;
  for (const n of row.notices) {
    const link = (await query<{ bot_token_enc: string | null }>('SELECT bot_token_enc FROM telegram_links WHERE user_id = $1 AND bot_token_enc IS NOT NULL', [n.userId])).rows[0];
    if (!link?.bot_token_enc) continue;
    await tg.editMessageText(decrypt(link.bot_token_enc), n.chatId, n.messageId, `${esc(row.title)}\n\n${esc(line)}`).catch(() => undefined);
  }
}

/** The first decision wins: one atomic UPDATE on a still-pending, unexpired request. */
export async function decideRequest(id: string, adminId: string, approve: boolean, ip = ''): Promise<AdminRequest> {
  const u = await query<{ id: string }>(
    "UPDATE admin_requests SET status = $3, decided_by = $2, decided_at = now() WHERE id = $1 AND status = 'pending' AND expires_at > now() RETURNING id",
    [id, adminId, approve ? 'approved' : 'rejected']);
  const cur = await getRequest(id);
  if (!u.rows[0]) throw new AppError(409, cur.status === 'pending' || cur.status === 'expired' ? 'Dit verzoek is verlopen' : `Al afgehandeld (${cur.status}) door ${cur.decided_by_name ?? 'een andere admin'}`);
  await auditLog(adminId, approve ? 'admin_request.approve' : 'admin_request.reject', 'admin_request', id, ip, { user_id: cur.user_id });
  const who = cur.decided_by_name ?? 'een admin';
  void closeNotices(id, approve ? `✅ Goedgekeurd door ${who}` : `❌ Afgewezen door ${who}`);
  if (approve && cur.kind === 'admin_run') void runApprovedAdminRun(cur, adminId, ip).catch((e) => console.error('[adminRequests] admin_run failed:', e));
  void tellUser(cur, approve ? `Je verzoek "${cur.title}" is goedgekeurd door ${who}. Het wordt nu uitgevoerd of door de admin afgerond.` : `Je verzoek "${cur.title}" is afgewezen door ${who}.`);
  return cur;
}

/** Uitgevoerde en mislukte verzoeken komen als regel in CHANGELOG.md (Instellingen > Beheer > Wijzigingen).
 *  Het label "[naam via verzoek]" laat de wijzigingenpagina de regel in een eigen kleur tonen. */
async function logToChangelog(req: AdminRequest, ok: boolean): Promise<void> {
  try {
    const file = join(config.projectDir, 'CHANGELOG.md');
    if (!existsSync(file)) return;
    const one = (t: string | null | undefined, n: number) => (t ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    const reason = one(req.reason, 400).replace(/[.\s]+$/, '');
    const result = one(req.result, 400).replace(/[.\s]+$/, '');
    const by = one(req.decided_by_name, 60) || 'een admin';
    const line = `- [${one(req.user_name, 60) || 'Gebruiker'} via verzoek] ${one(req.title, 120)}: ${reason}. Goedgekeurd door ${by}, ${ok ? 'uitgevoerd' : 'mislukt'}${result ? ': ' + result : ''} - live ${ok ? 'ja' : 'nee'}`;
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const lines = readFileSync(file, 'utf8').split('\n');
    const head = lines.findIndex((l) => l.trim() === `## ${day}`);
    if (head >= 0) lines.splice(head + 1, 0, line);
    else {
      const first = lines.findIndex((l) => l.startsWith('## '));
      const at = first >= 0 ? first : lines.length;
      lines.splice(at, 0, `## ${day}`, line, '');
    }
    writeFileSync(file, lines.join('\n'));
  } catch (e) { console.error('[adminRequests] changelog failed:', e); }
}

/** The admin reports the outcome of an approved request. */
export async function completeRequest(id: string, adminId: string, ok: boolean, result: string, ip = ''): Promise<AdminRequest> {
  const u = await query("UPDATE admin_requests SET status = $2, result = $3 WHERE id = $1 AND status = 'approved'", [id, ok ? 'done' : 'failed', clip(result, 2000) || null]);
  if (!u.rowCount) throw new AppError(409, 'Alleen een goedgekeurd verzoek kan worden afgerond');
  const cur = await getRequest(id);
  await auditLog(adminId, ok ? 'admin_request.done' : 'admin_request.failed', 'admin_request', id, ip, {});
  await logToChangelog(cur, ok);
  void tellUser(cur, ok ? `Je verzoek "${cur.title}" is uitgevoerd.${cur.result ? ' ' + cur.result : ''}` : `Je verzoek "${cur.title}" is mislukt.${cur.result ? ' ' + cur.result : ''}`);
  return cur;
}

const PREFIX_APPROVED = 'Een admin heeft deze vervolgvraag goedgekeurd om met admin-rechten uit te voeren (dezelfde als de admin-chat). Voer precies de vraag hieronder uit en meld daarna kort wat je deed en wat eventueel niet lukte. Gebruik de rechten alleen daarvoor.';

/** After approval: the saved follow-up runs privileged in the same task conversation; onRunFinished closes the request. */
async function runApprovedAdminRun(req: AdminRequest, adminId: string, ip: string): Promise<void> {
  const fail = (why: string) => completeRequest(req.id, adminId, false, why, ip).then(() => undefined);
  try {
    // validated again: the task may have lost run_as_admin (prompt changed) since the request was filed
    const t = await adminTaskOfConversation(req.conversation_id ?? '');
    if (!t || !req.message_id) return await fail("Het gesprek hoort niet meer bij een taak met 'Run als admin'.");
    const m = (await query<{ content: string }>("SELECT content FROM messages WHERE id = $1 AND conversation_id = $2 AND role = 'user'", [req.message_id, req.conversation_id])).rows[0];
    if (!m) return await fail('De vervolgvraag bestaat niet meer.');
    const { startApprovedAdminRun } = await import('../routes/stream');
    const started = await startApprovedAdminRun(req.conversation_id!, t.ownerId, `Vervolgvraag (goedgekeurd verzoek "${req.title}"):\n\n${m.content}`, PREFIX_APPROVED);
    if (started.busy) return await fail('Het gesprek was bezig; dien de vraag opnieuw in.');
    await query('UPDATE admin_requests SET run_msg_id = $2 WHERE id = $1', [req.id, started.assistantMsgId]);
    await auditLog(adminId, 'task.run_as_admin', 'task', t.taskId, ip, { source: 'admin_request', request_id: req.id, conversation_id: req.conversation_id, message_id: req.message_id });
  } catch (e) {
    await fail(`Starten mislukt: ${(e as Error).message}`).catch(() => undefined);
  }
}

/** Called after every run (routes/stream.ts): closes the admin_run request whose privileged run this was. Never throws. */
export async function onRunFinished(f: { convId: string; assistantMsgId: string; failed: boolean; limitHit: boolean; aborted: boolean; error: string }): Promise<void> {
  try {
    const r = (await query<{ id: string; decided_by: string }>(
      "SELECT id, decided_by FROM admin_requests WHERE kind = 'admin_run' AND status = 'approved' AND conversation_id = $1 AND run_msg_id = $2", [f.convId, f.assistantMsgId])).rows[0];
    if (!r) return;
    let ok = !f.failed && !f.limitHit && !f.aborted;
    let result: string;
    if (f.limitHit) result = 'Gebruikslimiet bereikt voor het antwoord klaar was; dien de vraag opnieuw in.';
    else if (f.aborted) result = 'De run is gestopt voordat hij klaar was.';
    else if (f.failed) result = `Mislukt: ${f.error.replace(/\s+/g, ' ').slice(0, 300)}`;
    else {
      const msg = (await query<{ content: string }>('SELECT content FROM messages WHERE id = $1', [f.assistantMsgId])).rows[0]?.content ?? '';
      const text = (await import('./tasks')).answerText(msg);
      result = `Met admin-rechten uitgevoerd in het gesprek.${text.trim() ? ' ' + text.replace(/\s+/g, ' ').trim().slice(0, 240) : ''}`;
      ok = true;
    }
    await completeRequest(r.id, r.decided_by, ok, result);
  } catch (e) { console.error('[adminRequests] onRunFinished failed:', e); }
}

export async function sweepExpired(): Promise<void> {
  const stale = await query<{ id: string; decided_by: string }>("SELECT id, decided_by FROM admin_requests WHERE kind = 'admin_run' AND status = 'approved' AND decided_at < now() - interval '3 hours'");
  for (const x of stale.rows) await completeRequest(x.id, x.decided_by, false, 'Geen afronding ontvangen van de run.').catch(() => undefined);
  const r = await query<{ id: string }>("UPDATE admin_requests SET status = 'expired' WHERE status = 'pending' AND expires_at <= now() RETURNING id");
  for (const { id } of r.rows) {
    const req = await getRequest(id);
    await auditLog(req.user_id, 'admin_request.expire', 'admin_request', id, '', {});
    void closeNotices(id, '⌛ Verlopen');
    void tellUser(req, `Je verzoek "${req.title}" is niet binnen ${EXPIRE_DAYS} dagen beantwoord en verlopen. Dien het opnieuw in als het nog nodig is.`);
  }
}

export function startRequestSweeper(): void {
  const run = () => sweepExpired().catch((e) => console.error('[adminRequests] sweep failed:', e));
  setTimeout(run, 30_000);
  setInterval(run, 3600_000).unref();
}

/** Telegram button press by an admin (callback_data "ar:a:<id>" or "ar:r:<id>"). Returns the toast text. */
export async function handleTelegramDecision(adminUserId: string, data: string): Promise<string> {
  const m = /^ar:([ar]):([0-9a-f-]{36})$/i.exec(data);
  if (!m) return 'Onbekende knop';
  const a = (await query<{ role: string; is_active: boolean }>('SELECT role, is_active FROM users WHERE id = $1', [adminUserId])).rows[0];
  if (!a || a.role !== 'admin' || !a.is_active) return 'Alleen admins kunnen dit beslissen';
  try { await decideRequest(m[2], adminUserId, m[1].toLowerCase() === 'a', 'telegram'); return m[1].toLowerCase() === 'a' ? 'Goedgekeurd' : 'Afgewezen'; }
  catch (e) { return e instanceof AppError ? e.message : 'Mislukt'; }
}
