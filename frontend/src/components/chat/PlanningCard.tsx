'use client';

import { useContext, useMemo } from 'react';
import clsx from 'clsx';
import { ChoiceLiveCtx } from './ChoiceList';

/** ```planning block: a card with one progress wheel per job (display only). Design: DESIGNLOGBOEK 2026-12-06 (Designer). */

type Urg = 'late' | 'krap' | 'koers' | 'ruim';
export interface Klus {
  id: string; titel: string; klant: string; type: string; deadline: string; dagen: number | null;
  voortgang: number; status: string; kolom: string; prioriteit: string; coach: string; urg: Urg; prio: number;
}
export interface PlanningSpec { titel: string; klussen: Klus[]; cap: { open: number; beschikbaar: number } | null }

const MAX_ROWS = 6;
const PRIO: Record<string, number> = { urgent: 0, hoog: 1, normaal: 2, laag: 3 };

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

export function parsePlanning(src: string): PlanningSpec | null {
  let j: unknown;
  try { j = JSON.parse(src); } catch { return null; }
  if (!j || typeof j !== 'object' || !Array.isArray((j as { klussen?: unknown }).klussen)) return null;
  const o = j as { titel?: unknown; klussen: unknown[]; capaciteit?: { open_uur?: unknown; beschikbaar_uur?: unknown } };
  const klussen: Klus[] = [];
  for (const raw of o.klussen) {
    if (!raw || typeof raw !== 'object') continue;
    const k = raw as Record<string, unknown>;
    const titel = str(k.titel);
    if (!titel) continue;
    const dagen = num(k.dagen);
    const vg = num(k.voortgang);
    const prioriteit = str(k.prioriteit).toLowerCase();
    klussen.push({
      id: str(k.id) || String(klussen.length), titel, klant: str(k.klant), type: str(k.type), deadline: str(k.deadline), dagen,
      voortgang: Math.max(0, Math.min(100, Math.round(vg ?? 0))), status: str(k.status), kolom: str(k.kolom), prioriteit, coach: str(k.coach),
      urg: dagen == null ? 'koers' : dagen < 0 ? 'late' : dagen <= 3 ? 'krap' : dagen <= 14 ? 'koers' : 'ruim',
      prio: PRIO[prioriteit] ?? 2,
    });
  }
  klussen.sort((a, b) => (a.urg === 'late' ? 0 : 1) - (b.urg === 'late' ? 0 : 1) || (a.deadline || '9').localeCompare(b.deadline || '9') || a.prio - b.prio);
  const open = num(o.capaciteit?.open_uur);
  const beschikbaar = num(o.capaciteit?.beschikbaar_uur);
  return { titel: str(o.titel) || 'Planbord', klussen, cap: open != null && beschikbaar != null ? { open, beschikbaar } : null };
}

function deadlineText(d: number | null): string {
  if (d == null) return '';
  if (d < 0) return `${-d} ${d === -1 ? 'dag' : 'dagen'} te laat`;
  if (d === 0) return 'vandaag';
  if (d === 1) return 'morgen';
  return `over ${d} dagen`;
}
const cap1 = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const hours = (n: number) => `${Math.round(n * 10) / 10} u`.replace('.', ',');

export default function PlanningCard({ src }: { src: string }) {
  const live = useContext(ChoiceLiveCtx);
  const spec = useMemo(() => parsePlanning(src), [src]);
  const open = live !== null && (live.match(/^\s*```/gm) ?? []).length % 2 === 1
    && live.slice(live.lastIndexOf('```planning') + 11).trim() === src.trim();

  if (!spec) {
    if (open) return <div className="kz-card"><div className="kz-skel" aria-hidden style={{ margin: 14 }} /></div>;
    return <pre className="!mt-2 !mb-2"><code>{src}</code></pre>;
  }
  const n = spec.klussen.length;
  const late = spec.klussen.filter((k) => k.urg === 'late').length;
  const shown = spec.klussen.slice(0, MAX_ROWS);
  const more = n - shown.length;
  const cap = spec.cap;
  const fits = !cap || cap.open <= cap.beschikbaar;
  const fill = cap && cap.beschikbaar > 0 ? Math.min(100, Math.round((cap.open / cap.beschikbaar) * 100)) : 100;

  return (
    <div className="kz-card pl-card" role="group" aria-label={spec.titel}>
      <div className="pl-head">
        <i className="pl-brand" aria-hidden />
        <span className="pl-title">{spec.titel}</span>
        {n > 0 && <span className="pl-sum">{n} open{late ? ` · ${late} te laat` : ''}</span>}
      </div>
      {n === 0 ? (
        <div className="pl-empty">Geen open klussen. Alles is bij.</div>
      ) : (
        <div className="pl-list">
          {shown.map((k, i) => {
            const dl = deadlineText(k.dagen);
            const meta = [k.klant, cap1(k.type)].filter(Boolean);
            return (
              <div key={`${k.id}-${i}`} className="pl-row" data-s={k.urg}>
                <div className="pl-wh" role="img" aria-label={`${k.voortgang}% klaar`}>
                  <div className="pl-wheel" style={{ '--pl-p': k.voortgang } as React.CSSProperties} />
                  <span aria-hidden>{k.voortgang}%</span>
                </div>
                <div className="pl-body">
                  <div className="pl-t">{k.titel}</div>
                  <div className="pl-m">
                    {meta.join(' · ')}
                    {dl && <>{meta.length ? ' · ' : ''}<span className="pl-dl">{dl}</span></>}
                  </div>
                  {(k.prioriteit || k.kolom) && (
                    <div className="pl-chips">
                      {k.prioriteit && <span className="pl-chip pl-pr">{cap1(k.prioriteit)}</span>}
                      {k.kolom && <span className="pl-chip">{k.kolom}</span>}
                    </div>
                  )}
                  {k.coach && <div className="pl-coach">{k.coach}</div>}
                </div>
              </div>
            );
          })}
          {more > 0 && <div className="pl-more">+{more} meer</div>}
        </div>
      )}
      {cap && n > 0 && (
        <div className="pl-cap">
          <span className="pl-cap-t">Edituren: <b>{hours(cap.open)}</b> open, <b>{hours(cap.beschikbaar)}</b> beschikbaar</span>
          <span className="pl-bar" aria-hidden><i className={clsx(fits && 'pl-fit')} style={{ width: `${fits ? fill : 100}%` }} /></span>
          <b className={clsx('pl-cap-s', fits && 'pl-fit')}>{fits ? 'past' : 'past niet'}</b>
        </div>
      )}
    </div>
  );
}
