import { Router, Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import { config } from '../config';
import { query } from '../db';
import { AppError } from '../middleware/errorHandler';
import * as mem from '../services/memory';
import { render, saveAttachment, saveFileAttachment, allowedRoots, insideRoots, parseHosts, type RenderOpts } from '../services/render';
import { syncAttachment } from '../services/projectFiles';
import { getSharedProjectDir, getUserWorkspace } from '../services/claudeCode';

/** POST /render/claude: Claude in this container renders HTML/URL to PNG and gets chat attachments back. */
export const renderRouter = Router();
const claude = Router();
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const tok = String(req.headers['x-memory-token'] ?? '');
    // a run in a shared project has a project token (no personal memory); rendering is allowed with it
    const personal = await mem.userForMemoryToken(tok);
    const ps = personal ? null : await (await import('../services/sharedProjects')).scopeForProjectToken(tok);
    const userId = personal ?? ps?.userId;
    if (!userId) throw new AppError(401, 'Token ongeldig of verlopen');
    (req as Request & { memUser?: string; pscope?: { projectId: string; conversationId: string } }).memUser = userId;
    (req as Request & { pscope?: { projectId: string; conversationId: string } }).pscope = ps ? { projectId: ps.projectId, conversationId: ps.conversationId } : undefined;
    next();
  } catch (err) { next(err); }
});

type PS = { pscope?: { projectId: string; conversationId: string } };
/** Project token (team run): only the isolated team workspace of this team, never the personal workspace; only the own chat. */
function rootsFor(req: Request, userId: string, isAdmin: boolean): string[] {
  const ps = (req as Request & PS).pscope;
  if (!ps) return allowedRoots(userId, isAdmin);
  const r = path.join(config.workspaceRoot, '_teamruns', userId, ps.projectId);
  try { return [fs.realpathSync(r)]; } catch { return [r]; }
}
function assertOwnConv(req: Request, conversationId: string): void {
  const ps = (req as Request & PS).pscope;
  if (ps && ps.conversationId !== conversationId) throw new AppError(403, 'Met een teamtoken alleen in het eigen gesprek');
}

let running = 0;
claude.post('/', async (req, res, next) => {
  try {
    const userId = (req as Request & { memUser?: string }).memUser!;
    const b = (req.body ?? {}) as RenderOpts & { conversationId?: string; name?: string; out?: string };
    const u = await query<{ role: string; hosts: string | null }>("SELECT role, preferences->>'render_hosts' AS hosts FROM users WHERE id = $1 AND is_active", [userId]);
    if (!u.rows.length) throw new AppError(403, 'Gebruiker niet actief');
    const isAdmin = u.rows[0].role === 'admin';
    const roots = rootsFor(req, userId, isAdmin);
    let conversationId: string | null = null;
    if (b.conversationId) {
      assertOwnConv(req, b.conversationId);
      const c = await (await import('../services/sharedProjects')).convAccess(b.conversationId, userId);
      if (!c) throw new AppError(404, 'Gesprek niet gevonden');
      conversationId = b.conversationId;
    }
    let outDir: string | null = null;
    if (b.out) {
      outDir = insideRoots(b.out, roots);
      if (!outDir || !fs.statSync(outDir).isDirectory()) throw new AppError(400, 'out niet gevonden of buiten je werkruimte');
    }
    if (!conversationId && !outDir) throw new AppError(400, 'Geef conversationId (in de chat tonen) en/of out (map in je werkruimte)');
    if (running >= 3) throw new AppError(429, 'Te veel renders tegelijk, probeer het zo opnieuw');
    running++;
    let shots;
    try {
      shots = await render({ ...b, allowPrivate: isAdmin && !!b.allowPrivate, hosts: parseHosts(u.rows[0].hosts).map, isAdmin }, roots);
    } catch (err) {
      throw new AppError(400, `Render mislukt: ${(err as Error).message.split('\n')[0].slice(0, 300)}`);
    } finally { running--; }
    const base = String(b.name || 'ontwerp').replace(/\.png$/i, '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60) || 'ontwerp';
    const out: Array<{ width: number; bytes: number; url?: string; markdown?: string; path?: string }> = [];
    for (const s of shots) {
      const name = `${base}-${s.width}.png`;
      const item: { width: number; bytes: number; url?: string; markdown?: string; path?: string } = { width: s.width, bytes: s.png.length };
      if (conversationId) {
        const a = await saveAttachment(userId, conversationId, name, s.png);
        item.url = a.url;
        item.markdown = `![${base} ${s.width} px](${a.url})`;
      }
      if (outDir) {
        const p = path.join(outDir, name);
        fs.writeFileSync(p, s.png, { mode: 0o640 });
        try { const st = fs.statSync(outDir); fs.chownSync(p, st.uid, st.gid); } catch { /* ignore */ }
        item.path = p;
      }
      out.push(item);
    }
    res.json({ shots: out, hint: conversationId ? 'Zet de markdown-regels letterlijk in je antwoord: dan ziet de gebruiker de afbeeldingen in de chat.' : undefined });
  } catch (err) { next(err); }
});

/** POST /render/claude/file: share a file from the workspace as a downloadable attachment in the chat. */
const MIME: Record<string, string> = {
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', json: 'application/json', html: 'text/html',
  zip: 'application/zip', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
};
const SECRET_NAME = /(^\.|\.env|\.pass$|\.token$|\.pem$|\.key$|id_rsa|id_ed25519|credentials|secret)/i;
const MAX_SHARE = 50 * 1024 * 1024;
claude.post('/file', async (req, res, next) => {
  try {
    const userId = (req as Request & { memUser?: string }).memUser!;
    const b = (req.body ?? {}) as { conversationId?: string; path?: string; name?: string };
    if (!b.conversationId || !b.path) throw new AppError(400, 'Geef conversationId en path');
    const u = await query<{ role: string }>('SELECT role FROM users WHERE id = $1 AND is_active', [userId]);
    if (!u.rows.length) throw new AppError(403, 'Gebruiker niet actief');
    assertOwnConv(req, b.conversationId);
    const c = await (await import('../services/sharedProjects')).convAccess(b.conversationId, userId);
    if (!c) throw new AppError(404, 'Gesprek niet gevonden');
    const roots = rootsFor(req, userId, u.rows[0].role === 'admin');
    // shared project chat: the shared project dir (_projects/<id>) of this very chat's project is allowed too.
    // A project token only gets its own team's dir (the project of the own chat), never another project.
    let sharedRoot: string | null = null;
    if (c.shared && c.projectId) {
      const ps = (req as Request & PS).pscope;
      if (ps && ps.projectId !== c.projectId) throw new AppError(403, 'Met een teamtoken alleen bestanden van het eigen team');
      const d = getSharedProjectDir(c.projectId);
      try { sharedRoot = fs.realpathSync(d); roots.push(sharedRoot); } catch { /* dir not made yet */ }
    }
    const real = insideRoots(path.resolve(b.path), roots);
    if (!real || !fs.statSync(real).isFile()) throw new AppError(400, 'Bestand niet gevonden of buiten je werkruimte');
    if (SECRET_NAME.test(path.basename(real))) throw new AppError(400, 'Dit bestand lijkt geheimen te bevatten en wordt niet gedeeld');
    const st = fs.statSync(real);
    if (st.size > MAX_SHARE) throw new AppError(400, 'Bestand te groot (max 50 MB)');
    const name = String(b.name || path.basename(real)).replace(/[^\w .()\-]/g, '_').slice(0, 100) || 'bestand';
    const ext = path.extname(name).slice(1).toLowerCase();
    const a = await saveFileAttachment(userId, b.conversationId, name, fs.readFileSync(real), MIME[ext] ?? 'application/octet-stream');
    // delivered file: also in the shared project dir under its fixed name (or already there: just remember the path)
    let projectPath: string | undefined;
    if (c.shared) {
      try {
        if (sharedRoot && real.startsWith(sharedRoot + path.sep)) {
          projectPath = path.relative(sharedRoot, real);
          await query('UPDATE conversation_attachments SET project_path = $2 WHERE id = $1', [a.id, projectPath]);
        } else projectPath = (await syncAttachment(a.id))?.rel;
      } catch (e) { console.error('[render] project copy failed:', (e as Error).message); }
    }
    res.json({ url: a.url, name, bytes: st.size, ...(projectPath ? { projectPath, projectDir: getSharedProjectDir(c.projectId!) } : {}), markdown: `[${name}](${a.url})`, hint: 'Zet de markdown-regel letterlijk in je antwoord: de gebruiker krijgt dan een downloadknop.' });
  } catch (err) { next(err); }
});

/** GET /render/claude/attachments?conversationId=: attachments of the own chat (a team run reads them via projectPath or the content URL). */
claude.get('/attachments', async (req, res, next) => {
  try {
    const userId = (req as Request & { memUser?: string }).memUser!;
    const cid = String(req.query.conversationId ?? '');
    if (!cid) throw new AppError(400, 'Geef conversationId');
    assertOwnConv(req, cid);
    const c = await (await import('../services/sharedProjects')).convAccess(cid, userId);
    if (!c) throw new AppError(404, 'Gesprek niet gevonden');
    const r = await query<{ id: string; original_name: string; mime_type: string; size_bytes: number; project_path: string | null }>(
      'SELECT id, original_name, mime_type, size_bytes, project_path FROM conversation_attachments WHERE conversation_id = $1 ORDER BY created_at', [cid]);
    const out = [];
    for (const a of r.rows) {
      let pp = a.project_path;
      if (c.shared && !pp) { try { pp = (await syncAttachment(a.id))?.rel ?? null; } catch { /* listed without path */ } }
      out.push({ id: a.id, name: a.original_name, mime: a.mime_type, bytes: a.size_bytes,
        contentUrl: `http://127.0.0.1:4000/render/claude/attachments/${a.id}/content`,
        ...(pp && c.projectId ? { projectPath: pp, path: path.join(getSharedProjectDir(c.projectId), pp) } : {}) });
    }
    res.json({ attachments: out });
  } catch (err) { next(err); }
});
claude.get('/attachments/:id/content', async (req, res, next) => {
  try {
    const userId = (req as Request & { memUser?: string }).memUser!;
    const a = (await query<{ conversation_id: string; user_id: string; original_name: string; stored_name: string }>(
      'SELECT conversation_id, user_id, original_name, stored_name FROM conversation_attachments WHERE id::text = $1', [String(req.params.id)])).rows[0];
    if (!a) throw new AppError(404, 'Bijlage niet gevonden');
    assertOwnConv(req, a.conversation_id);
    if (!(await (await import('../services/sharedProjects')).convAccess(a.conversation_id, userId))) throw new AppError(404, 'Bijlage niet gevonden');
    const file = path.join(getUserWorkspace(a.user_id), 'attachments', a.conversation_id, a.stored_name);
    if (!fs.existsSync(file)) throw new AppError(404, 'Bestand niet gevonden');
    const nm = a.original_name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${nm}"`);
    res.send(fs.readFileSync(file));
  } catch (err) { next(err); }
});

/** GET/PUT /render/claude/hosts: the user's hosts list for screenshots (same field as Settings > Profiel). */
claude.get('/hosts', async (req, res, next) => {
  try {
    const userId = (req as Request & { memUser?: string }).memUser!;
    const r = await query<{ hosts: string | null }>("SELECT preferences->>'render_hosts' AS hosts FROM users WHERE id = $1", [userId]);
    const text = r.rows[0]?.hosts ?? '';
    const { map, errors } = parseHosts(text);
    res.json({ hosts: text, entries: [...map].map(([name, t]) => ({ name, ...t })), errors });
  } catch (err) { next(err); }
});
claude.put('/hosts', async (req, res, next) => {
  try {
    const userId = (req as Request & { memUser?: string }).memUser!;
    const text = String((req.body ?? {}).hosts ?? '');
    if (text.length > 4000) throw new AppError(400, 'Hostlijst te lang (max 4000 tekens)');
    const { map, errors } = parseHosts(text);
    if (errors.length) throw new AppError(400, `Ongeldige regels: ${errors.slice(0, 5).join('; ')}`);
    await query("UPDATE users SET preferences = COALESCE(preferences, '{}'::jsonb) || jsonb_build_object('render_hosts', $1::text) WHERE id = $2", [text, userId]);
    res.json({ ok: true, entries: [...map].map(([name, t]) => ({ name, ...t })) });
  } catch (err) { next(err); }
});

renderRouter.use("/claude", claude);
