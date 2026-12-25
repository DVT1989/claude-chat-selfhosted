// 2026-12-24 | gemaakt door Builder (Claude, Sonnet 5.5) | in opdracht van Sam de Vries | eigenaar: Example B.V.
/** ```uren block: parsing and grouping (no React). Syntax: see DESIGNLOGBOEK / CHANGELOG 2026-12-24 and UrenCard.tsx. */

export interface FtBlok {
  id: string; start: number; end: number; seconds: number; klantId: number | null; klantNaam?: string; soort?: string; kleur?: string;
  status?: string; score?: number; reden?: string; top3?: { klantId: number; naam: string; score: number }[];
  wat?: { label: string; seconds: number }[]; titels?: string[]; omschrijving?: string;
}
export interface GrippUur {
  id: number; amount: number; description?: string; status?: string; date?: string;
  klantId?: number; klant?: string; grippKlantId?: number; opdrachtId?: number; opdracht?: string; taakId?: number; taak?: string;
  facturabel?: boolean | string; blokken?: string[];
}
export interface UDag { date: string; bevestigd?: boolean; loopt?: boolean; blokken: FtBlok[]; gripp?: GrippUur[] }
export interface USpec { titel: string; subtitel: string; norm: number | null; dagen: UDag[] }
export interface BlockOv { klantId?: number; klantNaam?: string; kleur?: string; omschrijving?: string }

const DEF = '#94A3B8';
export function parseUren(src: string): USpec | null {
  try {
    const j = JSON.parse(src.trim()) as Record<string, unknown>;
    const dagen = Array.isArray(j.dagen) ? (j.dagen as Array<Record<string, unknown>>) : [];
    const out: USpec = { titel: String(j.titel ?? 'Uren'), subtitel: String(j.subtitel ?? ''), norm: typeof j.norm === 'number' ? j.norm : null, dagen: [] };
    for (const d of dagen) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d.date ?? ''))) continue;
      const blokken = (Array.isArray(d.blokken) ? d.blokken : []).filter((b: FtBlok) => b && typeof b.start === 'number' && typeof b.end === 'number').map((b: FtBlok) => ({ ...b, id: String(b.id ?? `b${b.start}`), seconds: b.seconds ?? Math.round((b.end - b.start) / 1000) }));
      const gripp = (Array.isArray(d.gripp) ? d.gripp : []).filter((g: GrippUur) => g && Number.isFinite(Number(g.id)) && Number.isFinite(Number(g.amount)));
      out.dagen.push({ date: String(d.date), bevestigd: !!d.bevestigd, loopt: !!d.loopt, blokken, gripp });
    }
    out.dagen.sort((a, b) => a.date.localeCompare(b.date));
    return out.dagen.length ? out : null;
  } catch { return null; }
}

export interface Werk { key: string; titel: string; uren: number; gripp: GrippUur | null; blokken: FtBlok[]; klantId: number | null; kleur: string }
export interface KlantGroep { key: string; klantId: number | null; naam: string; kleur: string; soort: string; werk: Werk[]; uren: number }
export interface DagModel { date: string; bevestigd: boolean; loopt: boolean; klanten: KlantGroep[]; onbekend: FtBlok[]; uren: number; onbekendUren: number; seg: { kleur: string; sec: number }[] }

export const hours = (sec: number) => sec / 3600;
const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase();
const appsOf = (b: FtBlok) => (b.wat ?? []).filter((w) => !/^zelf geschreven$/i.test(w.label)).slice(0, 2).map((w) => w.label).join(', ');
export const blokTitel = (b: FtBlok) => (b.omschrijving ?? '').trim() || appsOf(b) || 'Werkzaamheid';

export function buildDay(d: UDag, ov: Record<string, BlockOv>): DagModel {
  const blokken = d.blokken.map((b) => {
    const o = ov[b.id];
    return o ? { ...b, klantId: o.klantId ?? b.klantId, klantNaam: o.klantNaam ?? b.klantNaam, kleur: o.kleur ?? b.kleur, omschrijving: o.omschrijving ?? b.omschrijving, soort: o.klantId != null ? 'klant' : b.soort } : b;
  }).sort((a, b) => a.start - b.start);
  const known = blokken.filter((b) => b.klantId != null && b.soort !== 'onbekend');
  const onbekend = blokken.filter((b) => !(b.klantId != null && b.soort !== 'onbekend'));
  const byKlant = new Map<number, FtBlok[]>();
  for (const b of known) byKlant.set(b.klantId as number, [...(byKlant.get(b.klantId as number) ?? []), b]);
  const gripp = d.gripp ?? [];
  const claimed = new Set<number>();
  const klanten: KlantGroep[] = [];
  const ids = new Set<number>([...byKlant.keys(), ...gripp.map((g) => g.klantId).filter((x): x is number => x != null)]);
  for (const id of ids) {
    const bl = byKlant.get(id) ?? [];
    const first = bl[0];
    const rows = gripp.filter((g) => g.klantId === id || (g.klantId == null && norm(g.klant) === norm(first?.klantNaam) && !!first));
    rows.forEach((g) => claimed.add(g.id));
    const naam = first?.klantNaam || rows[0]?.klant || 'Klant';
    const kleur = first?.kleur || DEF;
    const used = new Set<string>();
    const werk: Werk[] = [];
    const anyExplicit = rows.some((g) => g.blokken?.length);
    for (const g of rows) {
      let mine: FtBlok[] = [];
      if (g.blokken?.length) mine = bl.filter((b) => g.blokken!.includes(b.id));
      else if (!anyExplicit) {
        mine = bl.filter((b) => norm(b.omschrijving) && norm(b.omschrijving) === norm(g.description));
        if (!mine.length && rows.length === 1) mine = bl;
      }
      mine.forEach((b) => used.add(b.id));
      werk.push({ key: `g${g.id}`, titel: (g.description ?? '').trim() || mine.map(blokTitel)[0] || g.taak || 'Gripp-uren', uren: g.amount, gripp: g, blokken: mine, klantId: id, kleur });
    }
    const rest = new Map<string, FtBlok[]>();
    for (const b of bl) if (!used.has(b.id)) { const k = norm(blokTitel(b)); rest.set(k, [...(rest.get(k) ?? []), b]); }
    for (const [, arr] of rest) werk.push({ key: `b${arr[0].id}`, titel: blokTitel(arr[0]), uren: hours(arr.reduce((a, b) => a + b.seconds, 0)), gripp: null, blokken: arr, klantId: id, kleur });
    klanten.push({ key: `k${id}`, klantId: id, naam, kleur, soort: first?.soort ?? 'klant', werk, uren: werk.reduce((a, w) => a + w.uren, 0) });
  }
  // Gripp rows without a known customer: own group so nothing is lost
  const loose = gripp.filter((g) => !claimed.has(g.id));
  if (loose.length) klanten.push({ key: 'kx', klantId: null, naam: loose[0].klant || 'Gripp', kleur: DEF, soort: 'klant', uren: loose.reduce((a, g) => a + g.amount, 0),
    werk: loose.map((g) => ({ key: `g${g.id}`, titel: (g.description ?? '').trim() || g.taak || 'Gripp-uren', uren: g.amount, gripp: g, blokken: [], klantId: null, kleur: DEF })) });
  klanten.sort((a, b) => Math.min(...a.werk.flatMap((w) => w.blokken.map((x) => x.start)), Infinity) - Math.min(...b.werk.flatMap((w) => w.blokken.map((x) => x.start)), Infinity));
  const onbekendUren = hours(onbekend.reduce((a, b) => a + b.seconds, 0));
  const segMap = new Map<string, number>();
  for (const k of klanten) segMap.set(k.kleur, (segMap.get(k.kleur) ?? 0) + k.uren * 3600);
  const seg = [...segMap].map(([kleur, sec]) => ({ kleur, sec }));
  if (onbekendUren) seg.push({ kleur: 'var(--warn)', sec: onbekendUren * 3600 });
  return { date: d.date, bevestigd: !!d.bevestigd, loopt: !!d.loopt, klanten, onbekend, uren: klanten.reduce((a, k) => a + k.uren, 0) + onbekendUren, onbekendUren, seg };
}

// ── formatting (Europe/Amsterdam, so server and browser timezone do not matter) ──
const nf = new Intl.NumberFormat('nl-NL', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
export const fmtU = (h: number) => `${nf.format(Math.round(h * 100) / 100)}\u00a0u`;
export const fmtN = (h: number) => nf.format(Math.round(h * 100) / 100);
export const dur = (sec: number) => { const m = Math.round(sec / 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
const tf = new Intl.DateTimeFormat('nl-NL', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Europe/Amsterdam' });
export const clock = (ms: number) => tf.format(new Date(ms));
const dn = new Intl.DateTimeFormat('nl-NL', { weekday: 'long', timeZone: 'UTC' });
const dm = new Intl.DateTimeFormat('nl-NL', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const dl = new Intl.DateTimeFormat('nl-NL', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const utc = (s: string) => new Date(`${s}T12:00:00Z`);
export const dagNaam = (s: string) => { const n = dn.format(utc(s)); return n[0].toUpperCase() + n.slice(1); };
export const dagKort = (s: string) => dm.format(utc(s)).replace('.', '');
export const dagLang = (s: string) => dl.format(utc(s)).replace(/\./g, '');
export const todayAms = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam' }).format(new Date());
export const weekNr = (s: string) => { const d = utc(s); const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day); const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1)); return Math.ceil(((+t - +y0) / 864e5 + 1) / 7); };
