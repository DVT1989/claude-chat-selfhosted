import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireAdmin, auditLog } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { userForMemoryToken } from '../services/memory';
import { sendPushToUser } from '../services/pushNotifications';
import { query } from '../db';
import { getHistoryContent, FILE_KINDS, FILE_MAX, FileKind, Editor, getFiles, putFile, listHistory, revertFile } from '../services/userFiles';

/** USER.md / SOUL.md per user: Claude via loopback + memory token (/profile/claude/files), the user via the app (/profile/files). */
export const userFilesRouter = Router();

const kindOf = (k: unknown): FileKind => {
  const kind = k === 'user' || k === 'user_md' ? 'user_md' : k === 'soul' || k === 'soul_md' ? 'soul_md' : k === 'style' || k === 'style_md' ? 'style_md' : null;
  if (!kind || !FILE_KINDS.includes(kind)) throw new AppError(404, 'Onbekend bestand (gebruik user, soul of style)');
  return kind;
};
const putSchema = z.object({ content: z.string().max(20000), expectedVersion: z.number().int().min(0) }).strict();
const revSchema = z.object({ version: z.number().int().min(1) }).strict();

function mount(r: Router, who: (req: Request) => string, by: Editor) {
  r.get('/files', async (req, res, next) => {
    try { res.json({ files: await getFiles(who(req)), max: FILE_MAX }); } catch (e) { next(e); }
  });
  r.get('/files/:kind/history', async (req, res, next) => {
    try { res.json({ history: await listHistory(who(req), kindOf(req.params.kind)) }); } catch (e) { next(e); }
  });
  r.put('/files/:kind', async (req, res, next) => {
    try {
      const b = putSchema.parse(req.body);
      res.json(await putFile(who(req), kindOf(req.params.kind), b.content, b.expectedVersion, by));
    } catch (e) { next(e); }
  });
  r.post('/files/:kind/revert', async (req, res, next) => {
    try { res.json(await revertFile(who(req), kindOf(req.params.kind), revSchema.parse(req.body).version, by)); } catch (e) { next(e); }
  });
}

const claude = Router();
claude.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const userId = await userForMemoryToken(String(req.headers['x-memory-token'] ?? ''));
    if (!userId) throw new AppError(401, 'Token ongeldig of verlopen');
    (req as Request & { ufUser?: string }).ufUser = userId;
    next();
  } catch (err) { next(err); }
});
mount(claude, req => (req as Request & { ufUser?: string }).ufUser!, 'claude');
userFilesRouter.use('/claude', claude);

const app = Router();
app.use(requireAuth);
mount(app, req => req.user!.userId, 'user');

// Admin: view the USER.md/SOUL.md of another user, their history, and restore an old version. Every access is audited.
const uid = (v: unknown) => { const s = String(v); if (!/^[0-9a-f-]{36}$/i.test(s)) throw new AppError(400, 'Ongeldig id'); return s; };
app.get('/admin/users', requireAdmin, async (_req, res, next) => {
  try {
    const r = await query(`SELECT u.id, u.name, u.email, u.role,
      COALESCE(max(f.version) FILTER (WHERE f.kind = 'user_md'), 0) AS user_version,
      COALESCE(max(f.version) FILTER (WHERE f.kind = 'soul_md'), 0) AS soul_version,
      COALESCE(max(f.version) FILTER (WHERE f.kind = 'style_md'), 0) AS style_version
      FROM users u LEFT JOIN user_files f ON f.user_id = u.id WHERE u.is_active = true GROUP BY u.id ORDER BY u.name`);
    res.json({ users: r.rows });
  } catch (e) { next(e); }
});
app.get('/admin/:userId/files', requireAdmin, async (req, res, next) => {
  try {
    const id = uid(req.params.userId);
    await auditLog(req.user!.userId, 'user_files.admin_view', 'user', id, req.ip ?? '');
    res.json({ files: await getFiles(id), max: FILE_MAX });
  } catch (e) { next(e); }
});
app.get('/admin/:userId/files/:kind/history', requireAdmin, async (req, res, next) => {
  try { res.json({ history: await listHistory(uid(req.params.userId), kindOf(req.params.kind)) }); } catch (e) { next(e); }
});
app.get('/admin/:userId/files/:kind/history/:version', requireAdmin, async (req, res, next) => {
  try {
    const id = uid(req.params.userId), v = Number(req.params.version);
    if (!Number.isInteger(v) || v < 1) throw new AppError(400, 'Ongeldige versie');
    await auditLog(req.user!.userId, 'user_files.admin_view_version', 'user', id, req.ip ?? '', { kind: kindOf(req.params.kind), version: v });
    res.json(await getHistoryContent(id, kindOf(req.params.kind), v));
  } catch (e) { next(e); }
});
app.post('/admin/:userId/files/:kind/revert', requireAdmin, async (req, res, next) => {
  try {
    const id = uid(req.params.userId), kind = kindOf(req.params.kind), version = revSchema.parse(req.body).version;
    const out = await revertFile(id, kind, version, 'admin');
    await auditLog(req.user!.userId, 'user_files.admin_revert', 'user', id, req.ip ?? '', { kind, version });
    void sendPushToUser(id, { title: 'Mijn Claude aangepast', body: `Een beheerder heeft je ${kind === 'user_md' ? 'USER.md' : kind === 'soul_md' ? 'SOUL.md' : 'Antwoordstijl'} teruggezet naar versie ${version}.`, url: '/settings/mijn-claude', tag: 'userfiles-admin' }).catch(() => undefined);
    res.json(out);
  } catch (e) { next(e); }
});
userFilesRouter.use('/', app);
