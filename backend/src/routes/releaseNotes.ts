import { Router, Request, Response, NextFunction } from 'express';
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { query } from '../db';
import { requireAuth } from '../middleware/auth';
import { config } from '../config';

/**
 * /release-notes: "Wat is nieuw" for every logged-in user, from RELEASE-NOTES.md (separate from CHANGELOG.md).
 * Format: `## JJJJ-MM-DD`, then `- **Titel** — tekst`. Read state per user = users.preferences.releaseSeen (list of item ids).
 */
export const releaseNotesRouter = Router();
releaseNotesRouter.use(requireAuth);

export type ReleaseItem = { id: string; date: string; title: string; text: string };

export function parseReleaseNotes(md: string): ReleaseItem[] {
  const items: ReleaseItem[] = [];
  let date = '';
  for (const line of md.split('\n')) {
    const h = /^##\s+(\d{4}-\d{2}-\d{2})\s*$/.exec(line);
    if (h) { date = h[1]; continue; }
    const m = /^-\s+\*\*(.+?)\*\*\s*[—–-]\s*(.+)$/.exec(line.trim());
    if (m && date) {
      const id = createHash('sha1').update(`${date}|${m[1]}`).digest('hex').slice(0, 12);
      items.push({ id, date, title: m[1].trim(), text: m[2].trim() });
    }
  }
  return items;
}

function load(): ReleaseItem[] {
  const file = [join(config.projectDir, 'RELEASE-NOTES.md'), '/opt/claude-chat/RELEASE-NOTES.md'].find((f) => existsSync(f));
  return file ? parseReleaseNotes(readFileSync(file, 'utf8')) : [];
}

async function seenIds(userId: string): Promise<Set<string>> {
  const r = await query<{ seen: unknown }>(`SELECT preferences->'releaseSeen' AS seen FROM users WHERE id = $1`, [userId]);
  const s = r.rows[0]?.seen;
  return new Set(Array.isArray(s) ? s.map(String) : []);
}

releaseNotesRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const seen = await seenIds(req.user!.userId);
    const items = load().map((i) => ({ ...i, unread: !seen.has(i.id) }));
    res.json({ items, unread: items.filter((i) => i.unread).length });
  } catch (err) { next(err); }
});

// Opening the page marks everything that exists now as read
releaseNotesRouter.post('/read', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ids = load().map((i) => i.id);
    await query(`UPDATE users SET preferences = COALESCE(preferences, '{}'::jsonb) || jsonb_build_object('releaseSeen', $2::jsonb) WHERE id = $1`, [req.user!.userId, JSON.stringify(ids)]);
    res.json({ unread: 0 });
  } catch (err) { next(err); }
});
