// 2026-12-24 | gemaakt door Builder (Claude, Sonnet 5.5) | in opdracht van Sam de Vries | eigenaar: Example B.V.
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { query } from '../db';
import { decrypt } from '../services/crypto';
import { ftBase } from '../services/connectors';
import { GRIPP_URL, grippAuthFor } from '../services/gripp';

/**
 * Backend voor de urenkaart (```uren): keuzelijsten uit GRIPP (alleen lezen, 5 min cache) en een smalle
 * FocusTrack-schrijfroute (alleen toewijzen, omschrijving, ongedaan). GRIPP wordt hier nooit beschreven:
 * een regel die al in GRIPP staat gaat als voorstel naar Timekeeper.
 */
export const urenRouter = Router();
urenRouter.use(requireAuth);

type Conn = { id: string; config: Record<string, unknown>; credentials: Record<string, unknown> };
async function conn(userId: string, type: 'gripp' | 'focustrack'): Promise<Conn> {
  const r = await query<{ id: string; config: Record<string, unknown> | null; credentials_enc: string | null }>(
    `SELECT id, config, credentials_enc FROM connectors WHERE user_id = $1 AND type = $2 AND is_active ORDER BY created_at LIMIT 1`, [userId, type]);
  const row = r.rows[0];
  if (!row) throw new AppError(404, type === 'gripp' ? 'Geen GRIPP-koppeling gevonden' : 'Geen FocusTrack-koppeling gevonden');
  let credentials: Record<string, unknown> = {};
  if (row.credentials_enc) { try { credentials = JSON.parse(decrypt(row.credentials_enc)); } catch { /* leeg */ } }
  return { id: row.id, config: row.config ?? {}, credentials };
}

// ── GRIPP lijsten (lezen) ───────────────────────────────────────────────
type Opt = { id: number; naam: string };
const TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { at: number; v: Opt[] }>();

async function gp(userId: string, calls: unknown): Promise<Array<{ result?: { rows?: Array<Record<string, unknown>>; more_items_in_collection?: boolean }; error?: unknown }>> {
  const c = await conn(userId, 'gripp');
  const token = await grippAuthFor(userId, c.id);
  const r = await fetch(GRIPP_URL, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(calls), signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new AppError(502, `GRIPP gaf HTTP ${r.status}`);
  return (await r.json()) as never;
}
const nm = (r: Record<string, unknown>) => String(r.name || r.searchname || r.companyname || r.screenname || '').trim();

async function cached(key: string, load: () => Promise<Opt[]>): Promise<Opt[]> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const v = await load();
  cache.set(key, { at: Date.now(), v });
  if (cache.size > 400) for (const [k, e] of cache) if (Date.now() - e.at > TTL_MS) cache.delete(k);
  return v;
}

/** pages through a get-call (max 10 x 250) and maps rows to {id, naam} */
async function pageAll(userId: string, method: string, filters: unknown[], pick: (r: Record<string, unknown>) => string): Promise<Opt[]> {
  const out: Opt[] = [];
  for (let p = 0; p < 10; p++) {
    const res = await gp(userId, [{ method, params: [filters, { paging: { firstresult: p * 250, maxresults: 250 } }], id: 1 }]);
    const first = res[0];
    if (!first || first.error || !first.result) throw new AppError(502, `GRIPP: ${JSON.stringify(first?.error ?? 'leeg antwoord').slice(0, 160)}`);
    for (const r of first.result.rows ?? []) { const naam = pick(r); if (naam) out.push({ id: Number(r.id), naam }); }
    if (!first.result.more_items_in_collection) break;
  }
  return out.sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));
}

const numId = (v: unknown) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw new AppError(400, 'Ongeldig id'); return n; };

urenRouter.get('/gripp/klanten', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const uid = req.user!.userId;
    res.json({ items: await cached(`${uid}:k`, () => pageAll(uid, 'company.get', [{ field: 'company.active', operator: 'equals', value: true }], (r) => String(r.companyname || r.searchname || r.screenname || '').trim())) });
  } catch (e) { next(e); }
});
urenRouter.get('/gripp/opdrachten', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const uid = req.user!.userId; const klant = numId(req.query.klant);
    res.json({ items: await cached(`${uid}:o:${klant}`, () => pageAll(uid, 'project.get', [
      { field: 'project.company', operator: 'equals', value: klant }, { field: 'project.archived', operator: 'equals', value: false }], nm)) });
  } catch (e) { next(e); }
});
urenRouter.get('/gripp/taken', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const uid = req.user!.userId; const opdracht = numId(req.query.opdracht);
    res.json({ items: await cached(`${uid}:t:${opdracht}`, () => pageAll(uid, 'offerprojectline.get', [
      { field: 'offerprojectline.offerprojectbase', operator: 'equals', value: opdracht }, { field: 'offerprojectline.hidefortimewriting', operator: 'equals', value: false }], nm)) });
  } catch (e) { next(e); }
});

// ── FocusTrack schrijven (smal) ────────────────────────────────────────
const ms = z.number().int().positive();
const schemas = {
  toewijzen: z.object({ start: ms, end: ms, klantId: z.number().int().positive(), omschrijving: z.string().max(500).optional() }).strict(),
  omschrijving: z.object({ start: ms, end: ms, omschrijving: z.string().max(500) }).strict(),
  ongedaan: z.object({ id: z.string().regex(/^u_[a-z0-9]{6,20}$/) }).strict(),
};
const FN: Record<keyof typeof schemas, string> = { toewijzen: 'toewijzen', omschrijving: 'omschrijvingZetten', ongedaan: 'ongedaan' };

async function ft(userId: string, fn: string, args: Record<string, unknown>): Promise<unknown> {
  const c = await conn(userId, 'focustrack');
  const base = ftBase(c.config.url); const key = String(c.credentials.key ?? '').trim();
  if (!base || !key) throw new AppError(400, 'FocusTrack-koppeling is niet compleet');
  const r = await fetch(`${base}/api/tt/${fn}`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ args }), signal: AbortSignal.timeout(20000),
  });
  const j = (await r.json().catch(() => ({}))) as { value?: unknown; error?: string };
  if (r.status === 403) throw new AppError(403, 'De FocusTrack-sleutel is alleen-lezen: schrijven kan niet');
  if (!r.ok || j.error) throw new AppError(400, `FocusTrack: ${String(j.error ?? r.status).slice(0, 200)}`);
  return j.value;
}

type FtKlant = { id: number; naam: string; soort: string; kleur: string };
const ftCache = new Map<string, { at: number; v: FtKlant[] }>();
urenRouter.get('/ft/klanten', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const uid = req.user!.userId; const hit = ftCache.get(uid);
    if (hit && Date.now() - hit.at < TTL_MS) { res.json({ items: hit.v }); return; }
    const v = (await ft(uid, 'klantenLijst', {})) as { klanten?: Array<{ id: number; naam: string; soort?: string; kleur?: string; actief?: boolean }> } | null;
    const items = (v?.klanten ?? []).filter((k) => k.actief !== false).map((k) => ({ id: k.id, naam: k.naam, soort: k.soort ?? 'klant', kleur: k.kleur ?? '#94A3B8' }));
    ftCache.set(uid, { at: Date.now(), v: items });
    res.json({ items });
  } catch (e) { next(e); }
});

for (const name of Object.keys(schemas) as Array<keyof typeof schemas>) {
  urenRouter.post(`/ft/${name}`, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = schemas[name].parse(req.body);
      if ('start' in body && 'end' in body && body.end <= body.start) throw new AppError(400, 'Einde ligt voor het begin');
      const v = (await ft(req.user!.userId, FN[name], body)) as { ongedaanId?: string; id?: string; leerzin?: string } | null;
      res.json({ ok: true, ongedaanId: v?.ongedaanId ?? null, melding: v?.leerzin ?? '' });
    } catch (e) { next(e); }
  });
}
