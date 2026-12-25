import { Router, Request, Response } from 'express';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { requireAuth } from '../middleware/auth';
import { query } from '../db';
import cron from 'node-cron';

const execFileP = promisify(execFile);

export const modelsRouter = Router();

export interface ModelOption {
  id: string;
  label: string;
  description: string;
  category: 'alias' | 'full';
}

// Static aliases (stable, always offered)
const STATIC_ALIASES: ModelOption[] = [
  { id: 'sonnet',  label: 'Sonnet (latest)', description: 'Snel + slim. Goede balans.', category: 'alias' },
  { id: 'opus',    label: 'Opus (latest)',   description: 'Krachtigste model.', category: 'alias' },
  { id: 'haiku',   label: 'Haiku (latest)',  description: 'Snelst + goedkoopst.', category: 'alias' },
  { id: 'opusplan',label: 'Opus Plan',       description: 'Opus voor planning, Sonnet voor uitvoering.', category: 'alias' },
];

// Fallback full IDs (used if discovery hasn't run yet)
const FALLBACK_FULL: ModelOption[] = [
  { id: 'claude-opus-4-7',   label: 'Opus 4.7',   description: 'Specifieke versie.', category: 'full' },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', description: 'Specifieke versie.', category: 'full' },
  { id: 'claude-haiku-4-5',  label: 'Haiku 4.5',  description: 'Specifieke versie.', category: 'full' },
];

export const DEFAULT_MODEL = 'sonnet';

// In-memory cache (populated from DB on first GET, refreshed by admin)
let cachedFullModels: ModelOption[] | null = null;

async function loadCacheFromDb(): Promise<ModelOption[] | null> {
  try {
    const r = await query<{ value: string }>(
      "SELECT value FROM system_config WHERE key = 'discovered_models'",
    );
    if (r.rows[0]?.value) {
      return JSON.parse(r.rows[0].value) as ModelOption[];
    }
  } catch { /* table may not exist yet */ }
  return null;
}

async function saveCacheToDb(models: ModelOption[]): Promise<void> {
  await query(
    `INSERT INTO system_config (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    ['discovered_models', JSON.stringify(models)],
  );
}

// Model families known in the Claude Code CLI. Order = display order (newest tier first).
const FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'] as const;
const FAM = FAMILIES.join('|');
// claude-opus-4-7            → clean (major-minor)
// claude-haiku-4-5-20251001  → dated (major-minor-date)
// claude-opus-4-20250514     → dated (major-date, no minor)
const CLEAN_RE = new RegExp(`^claude-(${FAM})-(\\d+)-(\\d{1,2})$`);
const DATED_RE = new RegExp(`^claude-(${FAM})-(\\d+)(?:-(\\d{1,2}))?-(\\d{4})(\\d{2})(\\d{2})$`);

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function formatLabel(modelId: string): string {
  const m = modelId.match(CLEAN_RE);
  if (m) return `${cap(m[1])} ${m[2]}.${m[3]}`;
  const d = modelId.match(DATED_RE);
  if (d) return `${cap(d[1])} ${d[2]}${d[3] !== undefined ? `.${d[3]}` : ''} (${d[4]}-${d[5]}-${d[6]})`;
  return modelId;
}

/** Clean stem of an ID: claude-opus-4-20250514 → claude-opus-4-0, claude-haiku-4-5-20251001 → claude-haiku-4-5. */
function cleanStem(modelId: string): string {
  const d = modelId.match(DATED_RE);
  if (d) return `claude-${d[1]}-${d[2]}-${d[3] ?? '0'}`;
  return modelId;
}

function modelSortKey(modelId: string): string {
  // Sort newest first: family then version desc
  const m = cleanStem(modelId).match(CLEAN_RE);
  if (m) {
    const familyOrder = String(FAMILIES.indexOf(m[1] as typeof FAMILIES[number]) + 1);
    const major = String(99 - parseInt(m[2], 10)).padStart(2, '0');
    const minor = String(99 - parseInt(m[3], 10)).padStart(2, '0');
    return `${familyOrder}-${major}-${minor}-${modelId}`;
  }
  return `9-${modelId}`;
}

export async function discoverModelsFromCLI(): Promise<ModelOption[]> {
  // Resolve real path of the claude binary (follow symlink)
  const { stdout: realPath } = await execFileP('readlink', ['-f', '/usr/local/bin/claude']);
  const binPath = realPath.trim();

  // Extract strings, filter to canonical model IDs
  const { stdout } = await execFileP('sh', ['-c',
    `strings "${binPath}" | grep -oE 'claude-(${FAM})-[0-9]+-[0-9]+(-[0-9]{8})?' | sort -u`,
  ], { maxBuffer: 4 * 1024 * 1024 });

  const ids = [...new Set(stdout.split('\n').map(s => s.trim()).filter(Boolean))];

  // Prefer clean IDs (no date); add a dated ID only when no clean variant exists.
  const cleanIds = ids.filter(id => CLEAN_RE.test(id));
  const cleanSet = new Set(cleanIds);
  const datedIds = ids.filter(id => DATED_RE.test(id) && !cleanSet.has(cleanStem(id)));

  const byKey = (a: string, b: string) => modelSortKey(a).localeCompare(modelSortKey(b));
  const cleanList: ModelOption[] = cleanIds.sort(byKey).map(id => ({
    id, label: formatLabel(id), description: 'Vast aan deze versie.', category: 'full' as const,
  }));
  const datedList: ModelOption[] = datedIds.sort(byKey).map(id => ({
    id, label: formatLabel(id), description: 'Vast aan deze datum.', category: 'full' as const,
  }));

  return [...cleanList, ...datedList];
}

export async function refreshModels(): Promise<ModelOption[]> {
  const discovered = await discoverModelsFromCLI();
  if (discovered.length > 0) {
    cachedFullModels = discovered;
    await saveCacheToDb(discovered);
  }
  return discovered;
}

// Keep the stored model list in step with the installed Claude Code CLI:
// once at startup and then every night at 00:00 (Amsterdam). A failed run keeps the old list.
export function startModelRefresh(): void {
  const run = async () => {
    try {
      const found = await refreshModels();
      console.log(`✓ Model list refreshed (${found.length} models)`);
    } catch (err) {
      console.error('Model refresh failed:', (err as Error).message);
    }
  };
  void run();
  cron.schedule('0 0 * * *', () => void run(), { timezone: 'Europe/Amsterdam' });
}

async function getFullModels(): Promise<ModelOption[]> {
  if (cachedFullModels) return cachedFullModels;
  const fromDb = await loadCacheFromDb();
  if (fromDb && fromDb.length > 0) {
    cachedFullModels = fromDb;
    return fromDb;
  }
  return FALLBACK_FULL;
}

/** Newest clean version per family in the discovered list (list is sorted newest first), e.g. opus → "Opus 5.5". */
function latestPerFamily(full: ModelOption[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of full) {
    const c = m.id.match(CLEAN_RE);
    if (c && !out[c[1]]) out[c[1]] = m.label;
  }
  return out;
}

/** Show in each alias row which version it currently points to (the newest one the CLI knows). */
function resolveAliases(full: ModelOption[]): ModelOption[] {
  const latest = latestPerFamily(full);
  return STATIC_ALIASES.map(a => {
    if (a.id === 'opusplan') {
      return latest.opus && latest.sonnet
        ? { ...a, description: `${latest.opus} voor planning, ${latest.sonnet} voor uitvoering.` }
        : a;
    }
    const v = latest[a.id];
    return v ? { ...a, label: `${v} (latest)` } : a;
  });
}

modelsRouter.get('/', requireAuth, async (_req: Request, res: Response) => {
  const fullModels = await getFullModels();
  res.json({
    models: [...resolveAliases(fullModels), ...fullModels],
    default: DEFAULT_MODEL,
  });
});
