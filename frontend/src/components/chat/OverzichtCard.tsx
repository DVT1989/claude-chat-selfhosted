'use client';

// 2026-12-24 | gemaakt door Builder (Claude, Sonnet 5.5) | in opdracht van Sam de Vries | eigenaar: Example B.V.
import { useContext, useMemo, useState } from 'react';
import clsx from 'clsx';
import type { Message } from '@/types';
import { ChoiceCtx, ChoiceMsgCtx, ChoiceLiveCtx, CHOICE_EVENT } from './ChoiceList';

/** ```overzicht block: groups with lines, totals and per-group approval. Answers are user messages with metadata.choice
 *  (no bubble); the card derives its state from them, like ```werkblok. Design: DESIGNLOGBOEK 2026-12-24 (Designer). */

export interface OvItem { desc: string; value: number | null; raw: string; time: string; ref: number | null; source: string; cert: '' | 'zeker' | 'waarschijnlijk' | 'gok'; status: string; extra: [string, string][]; q: { text: string; options: string[] } | null }
export interface OvGroup { name: string; total: number | null; ref: number | null; status: string; unknown: boolean; noButtons: boolean; text: string; items: OvItem[] }
export interface OvSpec { title: string; unit: string; norm: number | null; compare: string; subtitle: string; all: string | null; groups: OvGroup[] }
type GSt = 'open' | 'akkoord' | 'aanpassen';
type Ev = { kind: 'ok' | 'adj'; group: string } | { kind: 'all'; text: string } | { kind: 'pick'; item: string; opt: string };

const KEYS = 'titel|eenheid|norm|vergelijk|subtitel|alles';
const HEAD_RE = new RegExp(`^(${KEYS})\\s*:\\s*(.*)$`, 'i');
const SPLIT_RE = new RegExp(`\\s+/\\s+(?=(?:${KEYS})\\s*:)`, 'i');
const CERT = ['zeker', 'waarschijnlijk', 'gok'] as const;
const STAT = ['voorstel', 'bevestigd', 'geboekt', 'concept', 'akkoord'];

/** "2,5", "2.5", "€ 12,50", "1,0 u" -> number; null if no number in it */
export function num(s: string | undefined): number | null {
  if (!s) return null;
  const m = /-?\d[\d.,]*/.exec(s.replace(/\s/g, ''));
  if (!m) return null;
  let t = m[0].replace(/[.,]+$/, '');
  if (t.includes(',') && t.includes('.')) t = t.replace(/\./g, '');
  t = t.replace(',', '.');
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function parseOverzicht(src: string): OvSpec | null {
  try {
    const spec: OvSpec = { title: '', unit: 'u', norm: null, compare: '', subtitle: '', all: null, groups: [] };
    let g: OvGroup | null = null;
    let last: OvItem | null = null;
    for (const raw0 of src.split('\n')) {
      const raw = raw0.trim();
      if (!raw) continue;
      if (!g && HEAD_RE.test(raw)) {
        for (const part of raw.split(SPLIT_RE)) {
          const m = HEAD_RE.exec(part.trim());
          if (!m) continue;
          const k = m[1].toLowerCase(); const v = m[2].trim();
          if (k === 'titel') spec.title = v;
          else if (k === 'eenheid') spec.unit = v || 'u';
          else if (k === 'norm') spec.norm = num(v);
          else if (k === 'vergelijk') spec.compare = v;
          else if (k === 'subtitel') spec.subtitle = v;
          else if (k === 'alles') spec.all = /^(geen|nee|-)$/i.test(v) ? '' : v;
        }
        continue;
      }
      let m = /^##\s*(.+)$/.exec(raw);
      if (m) {
        const parts = m[1].split('|').map((p) => p.trim());
        g = { name: parts[0] || 'Groep', total: null, ref: null, status: '', unknown: false, noButtons: false, text: '', items: [] };
        for (const p of parts.slice(1)) {
          const kv = /^([\w-]+)\s*=\s*(.*)$/.exec(p);
          if (kv) {
            const k = kv[1].toLowerCase();
            if (k === 'totaal') g.total = num(kv[2]); else if (k === 'ref') g.ref = num(kv[2]);
            else if (k === 'status') g.status = kv[2].trim().toLowerCase();
          } else if (/^onbekend$/i.test(p)) g.unknown = true;
          else if (/^zonder-knoppen$/i.test(p)) g.noButtons = true;
          else if (/^(akkoord|geboekt)$/i.test(p)) g.status = p.toLowerCase();
          else if (p) g.text = g.text ? `${g.text} · ${p}` : p;
        }
        spec.groups.push(g); last = null;
        continue;
      }
      m = /^[-*•]\s+(.+)$/.exec(raw);
      if (m) {
        if (!g) { g = { name: '', total: null, ref: null, status: '', unknown: false, noButtons: false, text: '', items: [] }; spec.groups.push(g); }
        const parts = m[1].split('|').map((p) => p.trim());
        const it: OvItem = { desc: parts[0], value: num(parts[1]), raw: parts[1] ?? '', time: '', ref: null, source: '', cert: '', status: '', extra: [], q: null };
        if (!it.desc) continue;
        for (const p of parts.slice(2)) {
          if (!p) continue;
          const kv = /^([^=\s]+)\s*=\s*(.*)$/.exec(p);
          if (kv) {
            const k = kv[1].toLowerCase(); const v = kv[2].trim();
            if (k === 'tijd') it.time = v; else if (k === 'ref') it.ref = num(v); else if (k === 'bron') it.source = v;
            else if (k === 'status') it.status = v.toLowerCase();
            else if ((CERT as readonly string[]).includes(k)) it.cert = k as OvItem['cert'];
            else if (v) it.extra.push([kv[1], v]);
          } else {
            const w = p.toLowerCase();
            if ((CERT as readonly string[]).includes(w)) it.cert = w as OvItem['cert'];
            else if (STAT.includes(w)) it.status = w;
            else it.extra.push(['Notitie', p]);
          }
        }
        g.items.push(it); last = it;
        continue;
      }
      m = /^\?\s*(.+)$/.exec(raw);
      if (m && last) {
        const [text, opts = ''] = m[1].split('|');
        const options = opts.split('/').map((o) => o.trim()).filter(Boolean);
        if (text.trim() && options.length) last.q = { text: text.trim(), options };
      }
      // anything else: ignored
    }
    spec.groups = spec.groups.filter((x) => x.items.length || x.name);
    for (const x of spec.groups) {
      if (x.total == null) x.total = r6(x.items.reduce((a, i) => a + (i.value ?? 0), 0));
      if (x.ref == null && x.items.some((i) => i.ref != null)) x.ref = r6(x.items.reduce((a, i) => a + (i.ref ?? i.value ?? 0), 0));
    }
    if (!spec.title) spec.title = 'Overzicht';
    return spec;
  } catch { return null; }
}

function fmt(n: number, unit: string): string {
  const u = unit.trim();
  const money = u === '€';
  const digits = money ? [2, 2] : u.toLowerCase() === 'u' ? [1, 2] : [0, 2];
  const s = new Intl.NumberFormat('nl-NL', { minimumFractionDigits: digits[0], maximumFractionDigits: digits[1] }).format(n);
  if (money) return `€\u00a0${s}`;
  if (!u || /^vrij$/i.test(u)) return s;
  return `${s}\u00a0${u}`;
}

const q = (s: string) => s.replace(/"/g, "'");
function parseEv(t: string, title: string): Ev | null {
  const T = q(title);
  let m = /^(Akkoord|Aanpassen) bij "([^"\n]*)": (.+)$/m.exec(t);
  if (m && m[2] === T) return { kind: m[1] === 'Akkoord' ? 'ok' : 'adj', group: m[3].trim() };
  m = /^Alles akkoord bij "([^"\n]*)": (.*)$/m.exec(t);
  if (m && m[1] === T) return { kind: 'all', text: m[2] };
  m = /^Gekozen bij "([^"\n]*) \/ ([^"\n]*)": (.+)$/m.exec(t);
  if (m && m[1] === T) return { kind: 'pick', item: m[2], opt: m[3].trim() };
  m = /^Koppelen bij "([^"\n]*)": (.+) -> (.+)$/m.exec(t);
  if (m && m[1] === T) return { kind: 'pick', item: m[2].trim(), opt: m[3].trim() };
  return null;
}

/** answers after this message, up to the next message with an overzicht block */
function deriveEvents(msgId: string | null, messages: Message[] | undefined, title: string): Ev[] {
  if (!msgId || !messages) return [];
  const i = messages.findIndex((m) => m.id === msgId);
  if (i < 0) return [];
  const out: Ev[] = [];
  for (let j = i + 1; j < messages.length; j++) {
    const m = messages[j];
    if (m.role === 'assistant' && /^\s*```overzicht/m.test(m.content)) break;
    if (m.role !== 'user' || m.metadata?.auto) continue;
    const ev = parseEv(m.content, title);
    if (ev) out.push(ev);
  }
  return out;
}

const say = (text: string) => window.dispatchEvent(new CustomEvent(CHOICE_EVENT, { detail: { text, choice: true } }));

type Z = 'z' | 'w' | 'g';
const ZN: Record<Z, string> = { z: 'zeker', w: 'waarschijnlijk', g: 'gok' };
const RANK: Record<Z, number> = { z: 0, w: 1, g: 2 };
/** line without certainty value: null (neutral, no dot) */
const zOf = (i: OvItem): Z | null => (i.cert === 'gok' ? 'g' : i.cert === 'waarschijnlijk' ? 'w' : i.cert === 'zeker' ? 'z' : null);
/** compact detail line: only the fields that exist */
const detailOf = (i: OvItem) => [i.time, i.source, i.status].filter(Boolean).join(' \u00b7 ');
const Dot = ({ z }: { z: Z | null }) => z ? <i className="ov-d" data-z={z} role="img" aria-label={ZN[z]} /> : <i className="ov-d ov-d0" aria-hidden />;

export default function OverzichtCard({ src }: { src: string }) {
  const ctx = useContext(ChoiceCtx);
  const msgId = useContext(ChoiceMsgCtx);
  const live = useContext(ChoiceLiveCtx);
  const spec = useMemo(() => parseOverzicht(src), [src]);
  const [local, setLocal] = useState<Ev[]>([]);
  const [shown, setShown] = useState<Record<string, boolean>>({});

  const open = live !== null && (live.match(/^\s*```/gm) ?? []).length % 2 === 1
    && live.slice(live.lastIndexOf('```overzicht') + 12).trim() === src.trim();

  if (!spec || (!spec.groups.length && !open)) {
    if (open && !spec) return <div className="kz-card"><div className="kz-skel" aria-hidden style={{ margin: 14 }} /></div>;
    return <pre className="!mt-2 !mb-2"><code>{src}</code></pre>;
  }

  const inert = open || live !== null || !msgId;
  const derived = deriveEvents(msgId, ctx?.messages, spec.title);
  const events = derived.length >= local.length ? derived : local;
  const unit = spec.unit;

  const stOf: Record<string, GSt> = {};
  const picks: Record<string, string> = {};
  for (const e of events) {
    if (e.kind === 'ok') stOf[e.group] = 'akkoord';
    else if (e.kind === 'adj') stOf[e.group] = 'aanpassen';
    else if (e.kind === 'pick') picks[e.item] = e.opt;
    else if (e.kind === 'all') for (const g of spec.groups) if (e.text.includes(g.name) && stOf[g.name] !== 'aanpassen') stOf[g.name] = 'akkoord';
  }
  const gst = (g: OvGroup): GSt => stOf[g.name] ?? (/^(akkoord|geboekt)$/.test(g.status) ? 'akkoord' : 'open');
  const actionable = (g: OvGroup) => !g.unknown && !g.noButtons && !/^(akkoord|geboekt)$/.test(g.status);
  /** card has no certainty value at all (e.g. a euro card): no dots, no legend, groups stay open like v1 */
  const hasCert = spec.groups.some((g) => g.items.some((i) => i.cert !== ''));
  const lowestOf = (g: OvGroup): Z | null => {
    if (!hasCert) return null;
    return g.items.reduce<Z | null>((m, i) => { const z = zOf(i); return z && (!m || RANK[z] > RANK[m]) ? z : m; }, g.unknown ? 'g' : null);
  };
  const pendingQ = (g: OvGroup) => g.items.filter((i) => i.q && !picks[i.desc]).length;
  /** all lines zeker (a line without value does not count; nothing left to choose): one row of 48 px */
  const isCollapsed = (g: OvGroup) => hasCert && !g.unknown && g.items.every((i) => i.cert === 'zeker') && pendingQ(g) === 0;
  const pendingAll = spec.groups.filter((g) => actionable(g) && (!hasCert || isCollapsed(g)) && gst(g) === 'open');
  const waiting = spec.groups.reduce((a, g) => a + pendingQ(g), 0);
  const showAll = spec.all !== '' && spec.groups.some(actionable);
  const showLegend = hasCert && spec.groups.some((g) => g.unknown || g.items.some((i) => zOf(i) !== 'z'));

  function send(text: string, ev: Ev) {
    if (inert) return;
    setLocal([...events, ev]);
    say(text);
  }

  const total = r6(spec.groups.reduce((a, g) => a + (g.total ?? 0), 0));
  const norm = spec.norm;
  const diff = norm != null ? r6(total - norm) : null;
  const pct = norm ? Math.min(100, Math.max(0, (total / norm) * 100)) : 0;
  const isH = unit.toLowerCase() === 'u';
  const diffText = diff == null ? '' : diff === 0 ? 'norm gehaald' : diff < 0 ? `${fmt(-diff, unit)} ${isH ? 'tekort' : 'onder norm'}` : `${fmt(diff, unit)} ${isH ? 'overwerk' : 'boven norm'}`;
  const refName = spec.compare || 'Ref';

  return (
    <div className="kz-card ov-card" data-nz={hasCert ? undefined : ''} role="group" aria-label={spec.title}>
      <div className="kz-head">
        <span className="kz-title">{spec.title}</span>
        {spec.subtitle && <span className="kz-note ov-sub">{spec.subtitle}</span>}
      </div>
      {showLegend && (
        <div className="ov-leg" aria-label="Zekerheid">
          {(['z', 'w', 'g'] as Z[]).map((z) => <span key={z}><i className="ov-d" data-z={z} aria-hidden />{ZN[z]}</span>)}
        </div>
      )}
      {spec.groups.map((g, gi) => {
        const s = gst(g);
        const low = lowestOf(g);
        const col = isCollapsed(g);
        const dRef = g.ref != null && g.total != null ? r6(g.total - g.ref) : 0;
        const canTap = col && actionable(g) && s !== 'aanpassen';
        const head = (
          <>
            <span className="ov-gn">
              {g.name}
              {s === 'aanpassen' && <small className="ov-adj">aanpassen</small>}
              {g.text && <small>{g.text}</small>}
            </span>
            <Dot z={low} />
            <span className="ov-gt ov-num">
              {fmt(g.total ?? 0, unit)}
              {g.ref != null && dRef !== 0 && <small className="w">{refName} {fmt(g.ref, unit)}</small>}
            </span>
          </>
        );
        return (
          <section key={gi} className={clsx('ov-g', live !== null && 'kz-in')} data-st={s} data-lowest={low ?? ''} data-collapsed={col}>
            {canTap
              ? <button type="button" className="ov-gh" disabled={inert} onClick={() => send(`Aanpassen bij "${q(spec.title)}": ${g.name}`, { kind: 'adj', group: g.name })}>{head}</button>
              : <div className="ov-gh">{head}</div>}
            {!col && g.items.map((it, ii) => {
              const answered = picks[it.desc];
              const dRow = it.ref != null && it.value != null ? r6(it.value - it.ref) : 0;
              const detail = detailOf(it);
              const key = `${gi}:${ii}`;
              const isOpen = !!detail && !!shown[key];
              const cells = (
                <>
                  <span className="ov-rt">{it.desc}</span>
                  <Dot z={zOf(it)} />
                  <span className="ov-rv ov-num">
                    {it.value != null ? fmt(it.value, unit) : it.raw}
                    {it.ref != null && dRow !== 0 && <small>{refName} {fmt(it.ref, unit)}</small>}
                  </span>
                </>
              );
              return (
                <div key={ii}>
                  {detail
                    ? <button type="button" className="ov-r ov-rb" aria-expanded={isOpen} onClick={() => setShown((p) => ({ ...p, [key]: !p[key] }))}>{cells}</button>
                    : <div className="ov-r">{cells}</div>}
                  {detail && <div className="ov-dw" data-open={isOpen}><div className="ov-dl"><p>{detail}</p></div></div>}
                  {it.q && (
                    <div className="ov-q" role="group" aria-label={it.q.text}>
                      <p>{it.q.text}</p>
                      <div className="ov-ch">
                        {it.q.options.map((o) => (
                          <button key={o} type="button" className="ov-c" aria-pressed={answered === o} disabled={inert}
                            onClick={() => {
                              if (inert || answered === o) return;
                              send(g.unknown ? `Koppelen bij "${q(spec.title)}": ${it.desc} -> ${o}` : `Gekozen bij "${q(spec.title)} / ${it.desc}": ${o}`, { kind: 'pick', item: it.desc, opt: o });
                            }}>{o}</button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        );
      })}
      {open && <div className="kz-skel" aria-hidden />}
      <div className="ov-foot">
        <div className="ov-tot">
          <strong className="ov-num">{fmt(total, unit)}</strong>
          {norm != null && <span className="ov-num">van {fmt(norm, unit)}</span>}
          {diffText && <span className={clsx('ov-num ov-dt', diff === 0 && 'ok')}>{diffText}</span>}
        </div>
        {norm != null && norm > 0 && <div className="ov-bar" aria-hidden><i className={clsx(diff != null && diff > 0 && 'w')} style={{ width: `${pct}%` }} /></div>}
        {(showAll || waiting > 0) && (
          <div className="ov-fb">
            <span className="kz-note ov-cnt" role="status" aria-live="polite">{waiting > 0 ? `${waiting} ${waiting === 1 ? 'wacht' : 'wachten'} op keuze` : ''}</span>
            {showAll && (
              <button type="button" className="kz-send" disabled={inert || !pendingAll.length} aria-disabled={inert || !pendingAll.length}
                onClick={() => send(`Alles akkoord bij "${q(spec.title)}": ${pendingAll.map((g) => g.name).join(', ')}`, { kind: 'all', text: pendingAll.map((g) => g.name).join(', ') })}>
                {spec.all || 'Alles akkoord'} ({pendingAll.length})
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
