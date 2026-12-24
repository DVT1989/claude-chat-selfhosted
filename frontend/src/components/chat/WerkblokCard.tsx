'use client';

import { useContext, useMemo, useState } from 'react';
import clsx from 'clsx';
import type { Message } from '@/types';
import { ChoiceCtx, ChoiceMsgCtx, ChoiceLiveCtx, CHOICE_EVENT } from './ChoiceList';

/** ```werkblok block: proposed work blocks with a checkbox, day bar and buttons. Answers are user messages with metadata.choice
 *  (no bubble); the card derives its state from them, like ```keuze. Design: DESIGNLOGBOEK 2026-12-06 (Designer). */

export interface Blok { id: string; klusId: string; klus: string; datum: string; start: string; eind: string; reden: string }
export interface WerkblokSpec { titel: string; blokken: Blok[] }
type St = 'planned' | 'other' | 'undone';
type Ev = { kind: 'plan'; ids: string[] } | { kind: 'other'; id: string } | { kind: 'undo'; id: string } | { kind: 'reject' };

const DAY_START = 7 * 60;
const DAY_END = 20 * 60;
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const mins = (t: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

export function parseWerkblok(src: string): WerkblokSpec | null {
  let j: unknown;
  try { j = JSON.parse(src); } catch { return null; }
  if (!j || typeof j !== 'object' || !Array.isArray((j as { blokken?: unknown }).blokken)) return null;
  const o = j as { titel?: unknown; blokken: unknown[] };
  const blokken: Blok[] = [];
  const seen = new Set<string>();
  for (const raw of o.blokken) {
    if (!raw || typeof raw !== 'object') continue;
    const b = raw as Record<string, unknown>;
    const id = str(b.id);
    const start = str(b.start);
    const eind = str(b.eind);
    const s = mins(start);
    const e = mins(eind);
    if (!id || seen.has(id) || s == null || e == null || e <= s) continue;
    seen.add(id);
    blokken.push({ id, klusId: str(b.klus_id), klus: str(b.klus) || 'Werkblok', datum: str(b.datum), start, eind, reden: str(b.reden) });
  }
  return { titel: str(o.titel) || 'Werkblokken', blokken };
}

function dateText(d: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!m) return d;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return new Intl.DateTimeFormat('nl-NL', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(dt).replace(/\./g, '');
}

function parseEv(t: string): Ev | null {
  let m = /^Werkblokken inplannen: (.+)$/m.exec(t);
  if (m) return { kind: 'plan', ids: m[1].split(/[,\s]+/).filter(Boolean) };
  m = /^Ander moment voor werkblok (\S+)$/m.exec(t);
  if (m) return { kind: 'other', id: m[1] };
  m = /^Werkblok ongedaan: (\S+)$/m.exec(t);
  if (m) return { kind: 'undo', id: m[1] };
  if (/^Werkblokken afgewezen$/m.test(t)) return { kind: 'reject' };
  return null;
}

/** answers after this message, up to the next message with a new werkblok proposal */
function deriveEvents(msgId: string | null, messages: Message[] | undefined): Ev[] {
  if (!msgId || !messages) return [];
  const i = messages.findIndex((m) => m.id === msgId);
  if (i < 0) return [];
  const out: Ev[] = [];
  for (let j = i + 1; j < messages.length; j++) {
    const m = messages[j];
    if (m.role === 'assistant' && /^\s*```werkblok/m.test(m.content)) break;
    if (m.role !== 'user' || m.metadata?.auto) continue;
    const ev = parseEv(m.content);
    if (ev) out.push(ev);
  }
  return out;
}

function reduce(events: Ev[]): { st: Record<string, St>; rejected: boolean } {
  const st: Record<string, St> = {};
  let rejected = false;
  for (const e of events) {
    if (e.kind === 'plan') for (const id of e.ids) st[id] = 'planned';
    else if (e.kind === 'other') st[e.id] = 'other';
    else if (e.kind === 'undo') st[e.id] = 'undone';
    else rejected = true;
  }
  return { st, rejected };
}

const say = (text: string) => window.dispatchEvent(new CustomEvent(CHOICE_EVENT, { detail: { text, choice: true } }));

function Tick() {
  return (
    <svg className="kz-tick" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

const NOTE: Record<St, string> = { planned: 'Ingepland', other: 'Ander moment gevraagd', undone: 'Ongedaan gemaakt' };

export default function WerkblokCard({ src }: { src: string }) {
  const ctx = useContext(ChoiceCtx);
  const msgId = useContext(ChoiceMsgCtx);
  const live = useContext(ChoiceLiveCtx);
  const spec = useMemo(() => parseWerkblok(src), [src]);
  const [off, setOff] = useState<Record<string, boolean>>({});
  const [local, setLocal] = useState<Ev[]>([]);

  const open = live !== null && (live.match(/^\s*```/gm) ?? []).length % 2 === 1
    && live.slice(live.lastIndexOf('```werkblok') + 11).trim() === src.trim();

  if (!spec || (!spec.blokken.length && !open)) {
    if (open && !spec) return <div className="kz-card"><div className="kz-skel" aria-hidden style={{ margin: 14 }} /></div>;
    return <pre className="!mt-2 !mb-2"><code>{src}</code></pre>;
  }

  const inert = open || live !== null || !msgId;
  const derived = deriveEvents(msgId, ctx?.messages);
  const { st, rejected } = reduce(derived.length >= local.length ? derived : local);
  const checked = (b: Blok) => !off[b.id];
  const pending = spec.blokken.filter((b) => !st[b.id]);
  const sel = pending.filter(checked);
  const allDone = rejected || pending.length === 0;

  function send(text: string, ev: Ev) {
    if (inert) return;
    setLocal((l) => [...(derived.length >= l.length ? derived : l), ev]);
    say(text);
  }
  const plan = () => { if (sel.length) send(`Werkblokken inplannen: ${sel.map((b) => b.id).join(', ')}`, { kind: 'plan', ids: sel.map((b) => b.id) }); };

  const note = rejected ? 'Afgewezen' : '';
  const showFoot = !allDone;

  return (
    <div className={clsx('kz-card wb-card', allDone && 'kz-locked')} role="group" aria-label={spec.titel}
      onKeyDown={(e) => { if (showFoot && !inert && (e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); plan(); } }}>
      <div className="kz-head">
        <span className="kz-title">{spec.titel}</span>
        {note && <span className="kz-note">{note}</span>}
      </div>
      <div className="kz-list">
        {spec.blokken.map((b) => {
          const s = st[b.id];
          const done = !!s;
          const gone = rejected && !done;
          const a = Math.max(DAY_START, mins(b.start)!);
          const z = Math.min(DAY_END, mins(b.eind)!);
          const left = ((a - DAY_START) / (DAY_END - DAY_START)) * 100;
          const w = Math.max(2, ((z - a) / (DAY_END - DAY_START)) * 100);
          const on = !done && !rejected && checked(b);
          return (
            <div key={b.id} className={clsx('kz-rw', live !== null && 'kz-in')}>
              <div className="kz-rw-in">
                <div className={clsx('wb-row', on && 'kz-on', (gone || s === 'undone' || s === 'other') && 'wb-dim')}>
                  <label className="wb-pick">
                    <span className="kz-box">
                      <input type="checkbox" checked={s === 'planned' ? true : on} disabled={inert || done || rejected}
                        aria-label={`${b.klus}, ${dateText(b.datum)} ${b.start} tot ${b.eind}`}
                        onChange={(e) => setOff((o) => ({ ...o, [b.id]: !e.target.checked }))} />
                      <Tick />
                    </span>
                    <span className="kz-txt">
                      <span className="kz-label kz-label-b">{b.klus}</span>
                      <span className="kz-hint wb-when">{dateText(b.datum)} · {b.start}–{b.eind}</span>
                      {b.reden && <span className="kz-hint wb-why">{b.reden}</span>}
                    </span>
                  </label>
                  <div className="wb-day" aria-hidden><i style={{ left: `${left}%`, width: `${w}%` }} /></div>
                  <div className="wb-act">
                    {done && <span className="wb-st" data-s={s}>{NOTE[s]}</span>}
                    {!done && !rejected && !inert && <button type="button" className="kz-link" onClick={() => send(`Ander moment voor werkblok ${b.id}`, { kind: 'other', id: b.id })}>Ander moment</button>}
                    {s === 'planned' && !inert && <button type="button" className="kz-link" onClick={() => send(`Werkblok ongedaan: ${b.id}`, { kind: 'undo', id: b.id })}>Ongedaan maken</button>}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
        {open && <div className="kz-skel" aria-hidden />}
      </div>
      <div className={clsx('kz-footw', !showFoot && 'kz-collapsed')}>
        <div className="kz-rw-in">
          <div className="kz-foot">
            <span className="kz-count" role="status" aria-live="polite">{sel.length ? `${sel.length} van ${pending.length} gekozen` : ''}</span>
            <button type="button" className="kz-link kz-none" disabled={inert} onClick={() => send('Werkblokken afgewezen', { kind: 'reject' })}>Nee</button>
            <button type="button" className="kz-send" disabled={inert || !sel.length} aria-disabled={inert || !sel.length} onClick={plan}>
              {sel.length > 1 ? `Plan ${sel.length} blokken in` : 'Plan in'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
