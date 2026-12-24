'use client';

import { useContext, useMemo } from 'react';
import clsx from 'clsx';
import { ChoiceCtx, ChoiceMsgCtx, ChoiceLiveCtx } from './ChoiceList';

/** Ticket lists in answers: a ```tickets block becomes a card with one row per ticket. Design: tickets-ontwerp/ONTWERP-BUILDER.md */

export const COMPOSER_PREFILL_EVENT = 'composer-prefill';
const DEFAULT_URL = 'https://ticketing.example.com/#/ticketing/ticket/{nr}';
const MAX_ROWS = 25;

export interface TicketRow { nr: string; status: string; kind: 'o' | 'p' | 'w' | 'd' | 'n'; client: string; requester: string; subject: string; date: string; prio: boolean; tech: string }
export interface TicketSpec { title: string; url: string; rows: TicketRow[]; done: string[] }

function statusKind(s: string): TicketRow['kind'] {
  const t = s.trim().toLowerCase();
  if (t === 'open') return 'o';
  if (t === 'in behandeling') return 'p';
  if (t === 'wacht op klant') return 'w';
  if (t === 'opgelost') return 'd';
  return 'n';
}

export function parseTickets(src: string, dropLast = false): TicketSpec {
  let title = '';
  let url = DEFAULT_URL;
  const rows: TicketRow[] = [];
  const done: string[] = [];
  const lines = src.split('\n').map((l) => l.trim()).filter(Boolean);
  if (dropLast) lines.pop(); // streaming: the last line may be half written
  for (const line of lines) {
    let m = /^titel\s*:\s*(.+)$/i.exec(line);
    if (m) { title = m[1].trim(); continue; }
    m = /^url\s*:\s*(\S+)$/i.exec(line);
    if (m) { if (/^https?:\/\//i.test(m[1])) url = m[1]; continue; }
    m = /^opgelost\s*:\s*(.+)$/i.exec(line);
    if (m) { for (const n of m[1].split(/[,\s]+/)) { const k = n.replace(/^#/, ''); if (/^\d+$/.test(k) && done.length < 30) done.push(k); } continue; }
    const f = line.split('|').map((x) => x.trim());
    if (f.length >= 5 && /^#?\d+$/.test(f[0])) {
      rows.push({
        nr: f[0].replace('#', ''), status: f[1], kind: statusKind(f[1]), client: f[2], requester: f[3], subject: f[4],
        date: f[5] ?? '', prio: /^(hoog|kritiek)$/i.test(f[6] ?? ''), tech: f[7] ?? '',
      });
    }
  }
  return { title, url, rows, done };
}

export default function TicketList({ src }: { src: string }) {
  const ctx = useContext(ChoiceCtx);
  const msgId = useContext(ChoiceMsgCtx);
  const live = useContext(ChoiceLiveCtx);
  const open = live !== null && (live.match(/^\s*```/gm) ?? []).length % 2 === 1
    && live.slice(live.lastIndexOf('```tickets') + 10).trim() === src.trim();
  const spec = useMemo(() => parseTickets(src, open), [src, open]);

  if (!spec.rows.length && !open) return <pre className="!mt-2 !mb-2"><code>{src}</code></pre>;

  const hrefFor = (nr: string) => spec.url.replace('{nr}', encodeURIComponent(nr));
  // the pick-up button only works in the newest assistant message of a finished answer
  const lastAssistant = ctx?.messages ? [...ctx.messages].reverse().find((m) => m.role === 'assistant') : undefined;
  const canAct = live === null && !!msgId && lastAssistant?.id === msgId;
  const shown = spec.rows.slice(0, MAX_ROWS);
  const more = spec.rows.length - shown.length;

  function pickUp(r: TicketRow) {
    const what = [r.client, r.subject].filter(Boolean).join(': ');
    const text = what ? `Pak ticket #${r.nr} (${what}) op` : `Pak ticket #${r.nr} op`;
    window.dispatchEvent(new CustomEvent(COMPOSER_PREFILL_EVENT, { detail: { text } }));
  }

  return (
    <div className="tk-card">
      <div className="tk-head">
        <span className="tk-title">{spec.title || 'Tickets'}</span>
        <span className="tk-count">{spec.rows.length}</span>
      </div>
      {shown.map((r, i) => (
        <div key={r.nr} className={clsx('tk-row', `tk-${r.kind}`, live !== null && 'tk-in')} style={live !== null && i < 4 ? { animationDelay: `${i * 30}ms` } : undefined}>
          <a className="tk-hit" href={hrefFor(r.nr)} target="_blank" rel="noopener noreferrer" aria-label={`Open ticket #${r.nr}: ${r.subject}`} />
          <span className="tk-nr">#{r.nr}</span>
          <span className="tk-main">
            <span className="tk-sub">{r.prio && <span className="tk-prio" title="Hoge prioriteit">!</span>}{r.subject}</span>
            <span className="tk-meta"><b>{r.client}</b>{r.requester ? ` · ${r.requester}` : ''}{r.tech ? ` · ${r.tech}` : ''}</span>
          </span>
          <span className="tk-date">{r.date}</span>
          <span className="tk-pill">{r.status}</span>
          {canAct && (
            <button type="button" className="tk-act" aria-label={`Pak ticket #${r.nr} op`} title="Pak dit ticket op" onClick={() => pickUp(r)}>↳</button>
          )}
        </div>
      ))}
      {more > 0 && <div className="tk-more">+ {more} meer</div>}
      {spec.done.length > 0 && (
        <div className="tk-done">
          <span>Ook opgelost</span>
          {spec.done.map((n) => <a key={n} href={hrefFor(n)} target="_blank" rel="noopener noreferrer">#{n}</a>)}
        </div>
      )}
    </div>
  );
}
