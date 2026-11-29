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
  await query('CREATE INDEX IF NOT EXISTS admin_requests_status_idx ON admin_requests (status, created_at DESC)');
}

const COLS = `r.id, r.user_id, u.name AS user_name, r.conversation_id, r.title, r.reason, r.command, r.status,
  r.decided_by, d.name AS decided_by_name, r.decided_at, r.result, r.created_at, r.expires_at`;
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

export async function createRequest(userId: string, conversationId: string | null, b: { title: string; reason: string; command?: string | null }): Promise<AdminRequest> {
  const title = clip(b.title, 120), reason = clip(b.reason, 2000), command = b.command ? clip(b.command, 2000) : null;
  if (!title || !reason) throw new AppError(400, 'Titel en reden zijn verplicht');
  const open = Number((await query<{ n: string }>("SELECT count(*) AS n FROM admin_requests WHERE user_id = $1 AND status IN ('pending','approved')", [userId])).rows[0].n);
  if (open >= MAX_OPEN) throw new AppError(429, `Je hebt al ${MAX_OPEN} openstaande verzoeken`);
  const day = Number((await query<{ n: string }>("SELECT count(*) AS n FROM admin_requests WHERE user_id = $1 AND created_at > now() - interval '1 day'", [userId])).rows[0].n);
  if (day >= MAX_PER_DAY) throw new AppError(429, 'Daglimiet voor verzoeken bereikt');
  const conv = conversationId && /^[0-9a-f-]{36}$/i.test(conversationId)
    ? (await query<{ id: string }>('SELECT id FROM conversations WHERE id = $1 AND user_id = $2', [conversationId, userId])).rows[0]?.id ?? null : null;
  const ins = await query<{ id: string }>(
    'INSERT INTO admin_requests (user_id, conversation_id, title, reason, command) VALUES ($1,$2,$3,$4,$5) RETURNING id', [userId, conv, title, reason, command]);
  const req = await getRequest(ins.rows[0].id);
  await auditLog(userId, 'admin_request.create', 'admin_request', req.id, '', { title });
  void notifyAdmins(req).catch((e) => console.error('[adminRequests] notify failed:', e));
  return req;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function notifyAdmins(req: AdminRequest): Promise<void> {
  const admins = (await query<{ id: string }>("SELECT id FROM users WHERE role = 'admin' AND is_active = true")).rows;
  const notices: Array<{ userId: string; chatId: number; messageId: number }> = [];
  const text = `<b>Verzoek van ${esc(req.user_name ?? 'gebruiker')}</b>\n${esc(req.title)}\n\n${esc(req.reason.slice(0, 600))}`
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

export async function sweepExpired(): Promise<void> {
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
