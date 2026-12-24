// Gedeelde projectbestanden: bijlagen van een gedeelde projectchat landen automatisch in _projects/<id>/bijlagen
// onder een vaste naam; een gewijzigde versie schuift de oude naar bijlagen/versies/<naam>.v<N>.<ext>.
// Datum: 2026-12-18. Gemaakt door: Builder (Claude Sonnet 5.5). In opdracht van: Wouter. Eigenaar: Example B.V.
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { query } from '../db';
import { getSharedProjectDir, getUserWorkspace } from './claudeCode';
import { runUidOf } from './runUsers';

export const ATT_DIR = 'bijlagen';

export function fixedName(name: string): string {
  const n = String(name || 'bestand').replace(/[\\/]/g, '_').replace(/[^\w .()\-]/g, '_').replace(/^\.+/, '_').trim().slice(0, 100);
  return n || 'bestand';
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Store data under the fixed name in <sharedDir>/bijlagen. Same content: nothing changes. Other content: old file becomes versies/<base>.v<N><ext>. */
export function storeInDir(sharedDir: string, name: string, data: Buffer, owner?: { uid: number; gid: number },
  onArchive?: (oldRel: string, newRel: string) => void): { rel: string; changed: boolean; version: number } {
  const base = path.join(sharedDir, ATT_DIR);
  const mk = (d: string) => { if (!fs.existsSync(d)) { fs.mkdirSync(d, { mode: 0o2770 }); if (owner) fs.chownSync(d, owner.uid, owner.gid); fs.chmodSync(d, 0o2770); } };
  mk(base);
  const fn = fixedName(name);
  const target = path.join(base, fn);
  const rel = `${ATT_DIR}/${fn}`;
  const ext = path.extname(fn);
  const stem = ext ? fn.slice(0, -ext.length) : fn;
  const vdir = path.join(base, 'versies');
  let version = 1;
  if (fs.existsSync(vdir)) version += fs.readdirSync(vdir).filter((f) => f.startsWith(`${stem}.v`) && f.endsWith(ext)).length;
  if (fs.existsSync(target) && fs.lstatSync(target).isFile()) {
    if (sha(fs.readFileSync(target)) === sha(data)) return { rel, changed: false, version };
    mk(vdir);
    const archRel = `${ATT_DIR}/versies/${stem}.v${version}${ext}`;
    fs.renameSync(target, path.join(sharedDir, archRel));
    onArchive?.(rel, archRel);
    version++;
  }
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data, { mode: 0o660 });
  if (owner) fs.chownSync(tmp, owner.uid, owner.gid);
  fs.renameSync(tmp, target);
  return { rel, changed: true, version };
}

/** Shared project of a conversation (null when the chat is not in a shared project). */
export async function sharedProjectOfConv(conversationId: string): Promise<{ projectId: string; ownerId: string; gid: number } | null> {
  const r = await query<{ project_id: string; user_id: string; gid: number | null; members: number }>(
    `SELECT p.id AS project_id, p.user_id, p.gid, (SELECT count(*)::int FROM project_members pm WHERE pm.project_id = p.id) AS members
       FROM conversations c JOIN projects p ON p.id = c.project_id WHERE c.id = $1`, [conversationId]);
  const x = r.rows[0];
  if (!x || !(x.members > 0 || x.gid != null)) return null;
  const gid = x.gid ?? await (await import('./sharedProjects')).ensureProjectGid(x.project_id);
  return { projectId: x.project_id, ownerId: x.user_id, gid };
}

/** Put one chat attachment in the shared project dir (no-op outside a shared project). Returns the path relative to that dir. */
export async function syncAttachment(attId: string, force = true): Promise<{ rel: string; abs: string; projectId: string } | null> {
  const r = await query<{ conversation_id: string; user_id: string; original_name: string; stored_name: string; project_path: string | null }>(
    'SELECT conversation_id, user_id, original_name, stored_name, project_path FROM conversation_attachments WHERE id = $1', [attId]);
  const a = r.rows[0];
  if (!a) return null;
  const sp = await sharedProjectOfConv(a.conversation_id);
  if (!sp) return null;
  const dir = getSharedProjectDir(sp.projectId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o2770 });
    fs.chownSync(dir, runUidOf(sp.ownerId), sp.gid); fs.chmodSync(dir, 0o2770);
  }
  // not forced (run, listing): an existing copy of this very attachment is used as is, never a new version
  if (!force && a.project_path && fs.existsSync(path.join(dir, a.project_path))) return { rel: a.project_path, abs: path.join(dir, a.project_path), projectId: sp.projectId };
  const st = fs.statSync(dir);
  const srcFile = path.join(getUserWorkspace(a.user_id), 'attachments', a.conversation_id, a.stored_name);
  if (fs.statSync(srcFile).size > 100 * 1048576) return null; // large files (video) stay in the attachments dir, never read into memory
  const data = fs.readFileSync(srcFile);
  const res = storeInDir(dir, a.original_name, data, { uid: st.uid, gid: sp.gid }, (o, n) => {
    query('UPDATE conversation_attachments SET project_path = $2 WHERE project_path = $1 AND id <> $4 AND conversation_id IN (SELECT id FROM conversations WHERE project_id = $3)', [o, n, sp.projectId, attId])
      .catch((e) => console.error('[projectFiles] archive path failed:', e.message));
  });
  await query('UPDATE conversation_attachments SET project_path = $2 WHERE id = $1', [attId, res.rel]);
  return { rel: res.rel, abs: path.join(dir, res.rel), projectId: sp.projectId };
}

/** Fire-and-forget variant for upload paths: a failure must never break the upload itself. */
export function syncAttachmentSafe(attId: string): void {
  syncAttachment(attId).catch((e) => console.error('[projectFiles] sync failed:', (e as Error).message));
}
