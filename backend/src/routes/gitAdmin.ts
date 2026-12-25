/**
 * Beheer > Installaties > Git: status van de claude-chat-codebase, commit en push (alleen admins, alleen projectDir).
 * Het token (UPDATE_GITHUB_TOKEN) gaat via GIT_CONFIG_*-omgevingsvariabelen naar git (niet in argv, niet in de
 * remote-URL) en wordt uit elke uitvoer of foutmelding geschrapt. Geen force-push.
 */
import { Router } from 'express';
import { execFile } from 'child_process';
import { readFile, stat } from 'fs/promises';
import { join, basename } from 'path';
import { config } from '../config';
import { requireAuth, requireAdmin, auditLog } from '../middleware/auth';

export const gitAdminRouter = Router();
gitAdminRouter.use(requireAuth, requireAdmin);

const dir = config.projectDir;
const REMOTE = 'upstream';
const BRANCH = 'main';
const MAX_FILES = 500;
let locked = false;

async function readToken(): Promise<string> {
  const fromEnv = (process.env.UPDATE_GITHUB_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const m = (await readFile(join(dir, '.env'), 'utf8')).match(/^UPDATE_GITHUB_TOKEN=(.*)$/m);
    return (m?.[1] ?? '').trim().replace(/^['"]|['"]$/g, '');
  } catch { return ''; }
}

function scrub(s: string, token: string): string {
  let out = s;
  const b64 = token ? Buffer.from(`x-access-token:${token}`).toString('base64') : '';
  for (const secret of [token, b64]) if (secret) out = out.split(secret).join('***');
  return out.replace(/x-access-token:[^@\s]+/g, '***').replace(/Authorization: Basic \S+/gi, 'Authorization: ***')
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g, '***');
}

function git(args: string[], opts: { token?: string; timeout?: number } = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/true' };
  const cfg: Array<[string, string]> = [['safe.directory', '*'], ['core.sharedRepository', 'group'], ['credential.helper', '']];
  if (opts.token) cfg.push(['http.extraheader', `Authorization: Basic ${Buffer.from(`x-access-token:${opts.token}`).toString('base64')}`]);
  env.GIT_CONFIG_COUNT = String(cfg.length);
  cfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', dir, ...args], { timeout: opts.timeout ?? 30_000, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err) reject(new Error(scrub((stderr || err.message).trim().split('\n').slice(-4).join(' '), opts.token ?? '')));
      else resolve(stdout);
    });
  });
}

// --- bestandscontrole ---
const DENY_DIRS = ['backups', 'data', 'signing', 'node_modules', '.next', 'dist', '.git', 'import', 'shared-skills-private'];
const DENY_NAME = [
  /^\.env($|\.)/i, /\.(pem|key|p12|pfx|crt|cer|pub|ppk|kdbx)$/i, /^id_(rsa|ed25519|ecdsa|dsa)/i, /\.token$/i,
  /^\.secret/i, /^\.sudo/i, /^\.ssh-/i, /\.pass$/i, /\.bak($|-|\d)/i, /\.sql(\.gz)?$/i, /\.(tgz|tar\.gz|zip|7z|dump|sqlite3?|db)$/i, /\.log$/i,
];
const ALLOW_NAME = [/^\.env\.example$/i];
/** Exact paths (no patterns) that may go into a commit although they trip DENY_NAME / CONTENT_RE: fake secrets as test data, schema migration. */
const ALLOW_PATHS = ['backend/src/services/agentAuditRedact.test.ts', 'database/migrations/025_agent_audit.sql'];
const CONTENT_RE = [/gh[pousr]_[A-Za-z0-9]{30,}/, /github_pat_[A-Za-z0-9_]{30,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /sk-ant-[A-Za-z0-9_-]{20,}/];

export async function suspicion(path: string, deleted: boolean, secrets: string[]): Promise<string | null> {
  const parts = path.split('/');
  const name = basename(path);
  if (parts.length > 1 && DENY_DIRS.includes(parts[0]) ) return `map ${parts[0]}/ is geen codebase`;
  if (parts.some((p) => ['node_modules', '.next', '.git'].includes(p)) || /^backups-/.test(parts[0])) return 'map met build- of back-upinhoud';
  const allowed = ALLOW_PATHS.includes(path);
  if (!allowed && !ALLOW_NAME.some((r) => r.test(name)) && DENY_NAME.some((r) => r.test(name))) return 'bestandstype of -naam lijkt geheim, back-up of data';
  if (deleted) return null;
  try {
    const full = join(dir, path);
    const st = await stat(full);
    if (st.size > 5 * 1024 * 1024) return 'groter dan 5 MB';
    if (st.size < 1024 * 1024) {
      const text = await readFile(full, 'utf8').catch(() => '');
      if (!allowed && CONTENT_RE.some((r) => r.test(text))) return 'bevat een token of privésleutel';
      if (secrets.some((s) => text.includes(s))) return 'bevat een geheim uit .env';
    }
  } catch { /* verdwenen of onleesbaar: laat git het afhandelen */ }
  return null;
}

type Change = { path: string; code: string };
async function changes(): Promise<Change[]> {
  const out = await git(['status', '--porcelain=v1', '-z', '-uall']);
  const parts = out.split('\0').filter(Boolean);
  const res: Change[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    const path = parts[i].slice(3);
    if (code[0] === 'R' || code[0] === 'C') i++; // volgende veld = oorspronkelijk pad
    res.push({ path, code: code.trim() || '?' });
  }
  return res;
}

async function classify(list: Change[]) {
  const secrets = [(await readToken()), process.env.JWT_SECRET || ''].filter((s) => s.length >= 16);
  const ok: string[] = [];
  const refused: Array<{ path: string; reason: string }> = [];
  for (const c of list) {
    const reason = await suspicion(c.path, c.code.includes('D'), secrets);
    if (reason) refused.push({ path: c.path, reason }); else ok.push(c.path);
  }
  return { ok, refused };
}

async function status() {
  const [branch, last, ahead, behind, list] = await Promise.all([
    git(['rev-parse', '--abbrev-ref', 'HEAD']),
    git(['log', '-1', '--format=%H%x1f%h%x1f%s%x1f%aI']).catch(() => ''),
    git(['rev-list', '--count', `${REMOTE}/${BRANCH}..HEAD`]).catch(() => ''),
    git(['rev-list', '--count', `HEAD..${REMOTE}/${BRANCH}`]).catch(() => ''),
    changes(),
  ]);
  const [full, short, title, date] = last.trim().split('\x1f');
  const { refused } = await classify(list);
  return {
    branch: branch.trim(), remote: `${REMOTE}/${BRANCH}`,
    ahead: ahead.trim() === '' ? null : Number(ahead), behind: behind.trim() === '' ? null : Number(behind),
    last: full ? { hash: short, full, title, date } : null,
    changed: list.length, files: list.slice(0, MAX_FILES).map((c) => c.path), more: Math.max(0, list.length - MAX_FILES),
    refused,
  };
}

gitAdminRouter.get('/status', async (_req, res) => {
  try { res.json(await status()); } catch (e) { res.status(500).json({ error: scrub((e as Error).message, await readToken()) }); }
});

gitAdminRouter.post('/push', async (req, res) => {
  if (locked) return res.status(409).json({ error: 'Er loopt al een Git-actie' });
  locked = true;
  const token = await readToken();
  try {
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (branch !== BRANCH) return res.status(409).json({ error: `Alleen ${BRANCH} kan gepusht worden (nu: ${branch})` });
    if (!token) return res.status(409).json({ error: 'UPDATE_GITHUB_TOKEN ontbreekt in .env' });
    const before = Number((await git(['rev-list', '--count', `${REMOTE}/${BRANCH}..HEAD`])).trim());
    if (before === 0) return res.json({ ok: true, pushed: 0, message: 'Niets te pushen' });
    await git(['push', REMOTE, BRANCH], { token, timeout: 120_000 }); // zonder --force: alleen fast-forward
    await git(['fetch', REMOTE, BRANCH], { token, timeout: 60_000 }).catch(() => undefined);
    const head = (await git(['rev-parse', '--short', 'HEAD'])).trim();
    await auditLog(req.user!.userId, 'admin.git.push', 'git', head, req.ip ?? '', { commits: before, hash: head, remote: `${REMOTE}/${BRANCH}` });
    res.json({ ok: true, pushed: before, hash: head, message: `${before} ${before === 1 ? 'commit' : 'commits'} gepusht` });
  } catch (e) {
    const msg = scrub((e as Error).message, token);
    await auditLog(req.user!.userId, 'admin.git.push.failed', 'git', null, req.ip ?? '', { error: msg.slice(0, 300) }).catch(() => undefined);
    res.status(502).json({ error: msg });
  } finally { locked = false; }
});

gitAdminRouter.post('/commit', async (req, res) => {
  const message = String(req.body?.message ?? '').trim();
  const confirm: unknown = req.body?.files;
  if (!message || message.length > 200 || /[\0]/.test(message)) return res.status(400).json({ error: 'Commitbericht ontbreekt of is langer dan 200 tekens' });
  if (!Array.isArray(confirm)) return res.status(400).json({ error: 'Bevestig de bestandslijst (files)' });
  if (locked) return res.status(409).json({ error: 'Er loopt al een Git-actie' });
  locked = true;
  try {
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (branch !== BRANCH) return res.status(409).json({ error: `Alleen committen op ${BRANCH} (nu: ${branch})` });
    const { ok, refused } = await classify(await changes());
    if (refused.length) return res.status(422).json({ error: 'Verdachte bestanden: commit geweigerd', refused });
    if (!ok.length) return res.status(409).json({ error: 'Geen wijzigingen om te committen' });
    const a = [...ok].sort(), b = (confirm as unknown[]).map(String).sort();
    if (a.length !== b.length || a.some((p, i) => p !== b[i])) return res.status(409).json({ error: 'De bestanden zijn gewijzigd sinds je de lijst zag; ververs en bevestig opnieuw' });
    await git(['add', '-A', '--', ...ok]);
    await git(['-c', 'user.name=Claude Chat', '-c', 'user.email=agent@claude-chat.local', 'commit', '-q', '--only', '-m', message, '--', ...ok]);
    const hash = (await git(['rev-parse', '--short', 'HEAD'])).trim();
    await auditLog(req.user!.userId, 'admin.git.commit', 'git', hash, req.ip ?? '', { hash, files: ok.length });
    res.json({ ok: true, hash, files: ok.length });
  } catch (e) {
    res.status(500).json({ error: scrub((e as Error).message, await readToken()) });
  } finally { locked = false; }
});
