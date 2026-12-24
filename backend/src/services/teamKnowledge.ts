import { execFile } from 'child_process';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { query } from '../db';
import { tpOwn, tpReadSql } from './sharedProjects';

/**
 * Team knowledge (fase 3): team profiles (one line per member) and documents as a source Claude can search.
 * The team memory itself is project_memory (services/sharedProjects.ts, with kind fact|werkwijze|klant).
 * Personal preferences stay in the user's own memory; nothing here reads or writes that.
 */
export const MAX_DOC_BYTES = 15 * 1024 * 1024;
const MAX_TEXT = 2_000_000;
export const PROFILE_MAX = 300;

export async function ensureTeamKnowledgeSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS team_profiles (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    profile TEXT NOT NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, user_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS team_docs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'indexed',
    text_content TEXT NOT NULL DEFAULT '',
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await query('CREATE INDEX IF NOT EXISTS team_docs_project_idx ON team_docs (project_id, created_at DESC)');
  // older memory items: kind follows the topic (idempotent; only items still at the default)
  await query("UPDATE project_memory SET kind = 'klant' WHERE kind = 'fact' AND topic LIKE 'klant%'");
  await query("UPDATE project_memory SET kind = 'werkwijze' WHERE kind = 'fact' AND topic LIKE 'werkwijze%'");
}

// ── profiles ──
export interface TeamProfile { user_id: string; name: string; avatar: string | null; color: string | null; profile: string }
export async function listProfiles(projectId: string): Promise<TeamProfile[]> {
  const r = await query<TeamProfile>(
    `SELECT m.user_id, COALESCE(u.name, u.email) AS name, u.avatar, m.color, COALESCE(tp.profile, '') AS profile FROM (
       SELECT p.user_id, p.owner_color AS color FROM projects p WHERE p.id = $1
       UNION ALL SELECT pm.user_id, pm.color FROM project_members pm WHERE pm.project_id = $1) m
     JOIN users u ON u.id = m.user_id AND u.is_active
     LEFT JOIN team_profiles tp ON tp.project_id = $1 AND tp.user_id = m.user_id
     ORDER BY 2`, [projectId]);
  return r.rows;
}
export async function setProfile(projectId: string, userId: string, by: string, text: string): Promise<void> {
  const t = text.trim().slice(0, PROFILE_MAX);
  if (!t) { await query('DELETE FROM team_profiles WHERE project_id = $1 AND user_id = $2', [projectId, userId]); return; }
  await query(
    `INSERT INTO team_profiles (project_id, user_id, profile, updated_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (project_id, user_id) DO UPDATE SET profile = EXCLUDED.profile, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [projectId, userId, t, by]);
}
/** One line per member with a profile, for the CLAUDE.md block. */
export async function profileLines(projectId: string): Promise<string[]> {
  return (await listProfiles(projectId)).filter((p) => p.profile).map((p) => `${p.name}: ${p.profile}`);
}

// ── documents ──
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|html?|log|yml|yaml|ini|conf|ps1|sh|sql|py|js|ts)$/i;
function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 20 * 1024 * 1024, timeout: 30_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}
const strip = (s: string) => s.replace(/<\/(w:p|a:p|row)>/g, '\n').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

/** Plain text of an uploaded file; null = this type cannot be read (the document is kept, but not searchable). */
export async function extractText(name: string, buf: Buffer): Promise<string | null> {
  const lower = name.toLowerCase();
  if (TEXT_EXT.test(lower)) {
    const s = buf.toString('utf8');
    return (/\.html?$/.test(lower) ? strip(s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')) : s).slice(0, MAX_TEXT);
  }
  if (!/\.(pdf|docx|pptx|xlsx)$/.test(lower)) return null;
  const dir = await mkdtemp(join(tmpdir(), 'tdoc-'));
  try {
    const f = join(dir, 'in');
    await writeFile(f, buf);
    if (lower.endsWith('.pdf')) return (await run('pdftotext', ['-layout', f, '-'])).slice(0, MAX_TEXT);
    const part = lower.endsWith('.docx') ? 'word/document.xml' : lower.endsWith('.pptx') ? 'ppt/slides/*.xml' : 'xl/sharedStrings.xml';
    return strip(await run('unzip', ['-p', f, part])).slice(0, MAX_TEXT);
  } catch { return null; } finally { await rm(dir, { recursive: true, force: true }).catch(() => undefined); }
}

export interface TeamDoc { own?: boolean; id: string; name: string; size: number; status: string; created_at: string; by: string | null; chars: number; created_by: string | null }
const DCOLS = `d.id, d.name, d.size, d.status, d.created_at, COALESCE(u.name, u.email) AS by, length(d.text_content)::int AS chars, d.created_by`;
// tp = null: the documents of the team itself; a team project sees those plus its own (teams never see project documents)
export async function listDocs(projectId: string, tp: string | null = null): Promise<TeamDoc[]> {
  return (await query<TeamDoc>(
    `SELECT ${DCOLS}, (d.tp_id IS NOT NULL) AS own FROM team_docs d LEFT JOIN users u ON u.id = d.created_by WHERE d.project_id = $1 AND ${tpReadSql('d.tp_id', 2, tp)} ORDER BY d.created_at DESC LIMIT 200`, [projectId, tp])).rows;
}
export async function addDoc(projectId: string, userId: string, name: string, mime: string, buf: Buffer, tp: string | null = null): Promise<TeamDoc> {
  const text = await extractText(name, buf);
  const r = await query<{ id: string }>(
    `INSERT INTO team_docs (project_id, name, mime, size, status, text_content, created_by, tp_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [projectId, name.slice(0, 200), mime.slice(0, 100), buf.length, text && text.trim() ? 'indexed' : 'unreadable', (text ?? '').replace(/\u0000/g, ''), userId, tp]);
  return (await query<TeamDoc>(`SELECT ${DCOLS} FROM team_docs d LEFT JOIN users u ON u.id = d.created_by WHERE d.id = $1`, [r.rows[0].id])).rows[0];
}
export async function deleteDoc(projectId: string, docId: string, tp: string | null = null): Promise<{ name: string } | null> {
  const r = await query<{ name: string }>(`DELETE FROM team_docs WHERE project_id = $1 AND id = $2 AND ${tpOwn('tp_id', 3)} RETURNING name`, [projectId, docId, tp]);
  return r.rows[0] ?? null;
}
export async function docOwner(projectId: string, docId: string, tp: string | null = null): Promise<{ createdBy: string | null } | null> {
  const r = await query<{ created_by: string | null }>(`SELECT created_by FROM team_docs WHERE project_id = $1 AND id = $2 AND ${tpOwn('tp_id', 3)}`, [projectId, docId, tp]);
  return r.rowCount ? { createdBy: r.rows[0].created_by } : null;
}
export async function docText(projectId: string, docId: string, maxChars = 20000, tp: string | null = null): Promise<{ name: string; text: string; truncated: boolean } | null> {
  const r = await query<{ name: string; text_content: string }>(`SELECT name, text_content FROM team_docs WHERE project_id = $1 AND id = $2 AND ${tpReadSql('tp_id', 3, tp)}`, [projectId, docId, tp]);
  const x = r.rows[0];
  if (!x) return null;
  return { name: x.name, text: x.text_content.slice(0, maxChars), truncated: x.text_content.length > maxChars };
}

/** Search all documents of a team: per document the best snippets around the search words. */
export async function searchDocs(projectId: string, q: string, limit = 8, tp: string | null = null): Promise<Array<{ id: string; name: string; snippets: string[] }>> {
  const words = q.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)?.slice(0, 8) ?? [];
  if (!words.length) return [];
  const likes = words.map((_, i) => `lower(text_content) LIKE $${i + 3} OR lower(name) LIKE $${i + 3}`).join(' OR ');
  const rows = (await query<{ id: string; name: string; text_content: string }>(
    `SELECT id, name, text_content FROM team_docs WHERE project_id = $1 AND ${tpReadSql('tp_id', 2, tp)} AND status = 'indexed' AND (${likes}) ORDER BY created_at DESC LIMIT 40`,
    [projectId, tp, ...words.map((w) => `%${w}%`)])).rows;
  const scored = rows.map((d) => {
    const low = d.text_content.toLowerCase();
    const hits = words.filter((w) => low.includes(w) || d.name.toLowerCase().includes(w)).length;
    const snippets: string[] = []; const used: number[] = [];
    for (const w of words) {
      const i = low.indexOf(w);
      if (i < 0 || used.some((u) => Math.abs(u - i) < 200)) continue;
      used.push(i);
      snippets.push((i > 120 ? '…' : '') + d.text_content.slice(Math.max(0, i - 120), i + 280).replace(/\s+/g, ' ').trim() + '…');
      if (snippets.length >= 3) break;
    }
    return { id: d.id, name: d.name, snippets, hits };
  }).sort((a, b) => b.hits - a.hits).slice(0, limit);
  return scored.map(({ id, name, snippets }) => ({ id, name, snippets }));
}
