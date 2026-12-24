'use client';

import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ChoiceCtx, ChoiceMsgCtx, ChoiceLiveCtx } from './ChoiceList';
import { deviceLoginApi } from '@/lib/api';

/** Device-code login in answers: a ```devicelogin block becomes a card (open page, copy code, countdown). Design: devicelogin-ontwerp/ONTWERP-BUILDER.md */

export interface DeviceLoginSpec { title: string; url: string; host: string; code: string; expiresMs: number | null; durationMs: number | null }

/** "15 min", "900 s" or an ISO time. Relative values count from `startMs` (message created_at), not from now. */
function parseExpiry(v: string, startMs: number): { end: number; dur: number | null } | null {
  const m = /^(\d{1,4})\s*(min|m|s|sec)\b\.?$/i.exec(v.trim());
  if (m) {
    const dur = Number(m[1]) * (/^m/i.test(m[2]) ? 60000 : 1000);
    return dur > 0 ? { end: startMs + dur, dur } : null;
  }
  const t = Date.parse(v.trim());
  return Number.isFinite(t) ? { end: t, dur: null } : null;
}

export function parseDeviceLogin(src: string, startMs: number): DeviceLoginSpec | null {
  let title = '', url = '', code = '', exp = '';
  for (const raw of src.split('\n')) {
    const m = /^\s*(titel|url|code|verloopt)\s*:\s*(.+?)\s*$/i.exec(raw);
    if (!m) continue;
    const k = m[1].toLowerCase();
    if (k === 'titel') title = m[2];
    else if (k === 'url') url = m[2];
    else if (k === 'code') code = m[2].toUpperCase();
    else exp = m[2];
  }
  if (!/^[A-Z0-9-]{4,12}$/.test(code)) return null;
  let host = '';
  try { const u = new URL(url); if (u.protocol !== 'https:') return null; host = u.host + (u.pathname !== '/' ? u.pathname : ''); } catch { return null; }
  const e = exp ? parseExpiry(exp, startMs) : null;
  return { title: title || 'Inloggen met een apparaatcode', url, host: host.replace(/\/$/, ''), code, expiresMs: e?.end ?? null, durationMs: e?.dur ?? null };
}

export type DlStatus = 'wacht' | 'bezig' | 'gelukt' | 'mislukt';
const STATUS_RE = /```devicelogin-status[^\S\n]*\n([\s\S]*?)```/g;

/** Stored assistant messages are a JSON array of events. The marker can sit in any text source: own text, an agent report (agent_result, also nested agents) or a delegation report. Escaped newlines in raw JSON never match, so only parsed strings count. */
function plainText(t: string): string {
  if (!t.startsWith('[')) return t;
  try {
    const arr = JSON.parse(t) as Array<{ type?: string; text?: unknown; content?: unknown; report?: unknown }>;
    if (Array.isArray(arr)) {
      const out: string[] = [];
      for (const e of arr) {
        if (e?.type === 'text' && typeof e.text === 'string') out.push(e.text);
        else if ((e?.type === 'agent_result' || e?.type === 'delegation_result') && typeof e.content === 'string') out.push(e.content);
        else if (e?.type === 'delegation' && typeof e.report === 'string') out.push(e.report);
      }
      return out.join('\n\n');
    }
  } catch { /* not JSON: use as is */ }
  return t;
}

/** Agent marker blocks ```devicelogin-status (code: X, status: bezig|ingelogd|mislukt) for this code. "ingelogd" always wins. */
export function findDlStatus(texts: string[], code: string): DlStatus {
  let res: DlStatus = 'wacht';
  for (const raw of texts) {
    if (!raw || !raw.includes('devicelogin-status')) continue;
    const t = plainText(raw);
    for (const m of t.matchAll(STATUS_RE)) {
      const c = /^\s*code\s*:\s*(\S+)/im.exec(m[1])?.[1]?.toUpperCase();
      const st = /^\s*status\s*:\s*(\S+)/im.exec(m[1])?.[1]?.toLowerCase();
      if (c !== code) continue;
      if (st === 'ingelogd' || st === 'gelukt') return 'gelukt';
      if (st === 'mislukt') res = 'mislukt';
      else if (st === 'bezig') res = 'bezig';
    }
  }
  return res;
}

const spokenCode = (c: string) => c.split('').map((ch) => (ch === '-' ? 'streepje' : ch)).join(' ');
const fmt = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

const KeyIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4" /><path d="M11 12l8-8M16 7l3 3" /></svg>;
const ExtIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg>;
const CopyIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></svg>;
const OkIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7" /></svg>;

export default function DeviceLoginCard({ src }: { src: string }) {
  const ctx = useContext(ChoiceCtx);
  const msgId = useContext(ChoiceMsgCtx);
  const live = useContext(ChoiceLiveCtx);
  const open = live !== null && (live.match(/^\s*```/gm) ?? []).length % 2 === 1
    && live.slice(live.lastIndexOf('```devicelogin') + 14).trim() === src.trim();
  const createdAt = ctx?.messages.find((m) => m.id === msgId)?.created_at;
  const start = useMemo(() => { const t = createdAt ? Date.parse(createdAt) : NaN; return Number.isFinite(t) ? t : Date.now(); }, [createdAt]);
  const spec = useMemo(() => (open ? null : parseDeviceLogin(src, start)), [src, start, open]);

  const code = spec?.code ?? '';
  const textStatus = useMemo<DlStatus>(() => {
    if (!code) return 'wacht';
    const texts = (ctx?.messages ?? []).filter((m) => m.role === 'assistant').map((m) => m.content as string);
    if (live) texts.push(live);
    return findDlStatus(texts, code);
  }, [ctx?.messages, live, code]);
  // backend-polled logins (m365, gdap, outlook) report their outcome themselves, no marker from the model needed
  const [polled, setPolled] = useState<DlStatus>('wacht');
  const status: DlStatus = textStatus === 'gelukt' || polled === 'gelukt' ? 'gelukt' : polled !== 'wacht' ? polled : textStatus;
  // animate only on a live switch; a card that is already done at first render (reload) shows the rest state
  const wasDone = useRef(status === 'gelukt');
  const done = status === 'gelukt';
  const busy = status === 'bezig';
  const failed = status === 'mislukt';
  const animate = done && !wasDone.current;

  const [now, setNow] = useState(() => Date.now());
  const [visible, setVisible] = useState(true);
  const [copied, setCopied] = useState(false);
  const [copyFail, setCopyFail] = useState(false);
  const [big, setBig] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const codeRef = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const expiresMs = done ? null : (spec?.expiresMs ?? null);
  const expired = (expiresMs !== null && now >= expiresMs) || failed;

  useEffect(() => {
    const el = root.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, [spec]);

  useEffect(() => {
    if (expiresMs === null || !visible) return;
    setNow(Date.now());
    if (Date.now() >= expiresMs) return;
    const id = setInterval(() => { const n = Date.now(); setNow(n); if (n >= expiresMs) clearInterval(id); }, 1000);
    return () => clearInterval(id);
  }, [expiresMs, visible]);

  // poll only while the card is active: visible, not finished and a known expiry that has not passed
  const pollOn = !!code && expiresMs !== null && !expired && !done && visible;
  useEffect(() => {
    if (!pollOn) return;
    let stop = false;
    const tick = () => deviceLoginApi.status(code).then((r) => {
      if (stop) return;
      if (r.status === 'ingelogd') setPolled('gelukt');
      else if (r.status === 'mislukt') setPolled('mislukt');
    }).catch(() => { /* try again next round */ });
    void tick();
    const id = setInterval(() => void tick(), 4000);
    return () => { stop = true; clearInterval(id); };
  }, [pollOn, code]);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  if (!spec) return <pre className="!mt-2 !mb-2"><code>{src}</code></pre>;

  const left = expiresMs !== null ? expiresMs - now : 0;
  const warn = expiresMs !== null && !expired && left < 120000;
  const total = spec.durationMs ?? (expiresMs !== null ? Math.max(expiresMs - start, 1) : 1);
  const frac = expiresMs !== null ? Math.min(1, Math.max(0, left / total)) : 0;

  function flash() {
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  }
  async function copy() {
    if (!spec) return;
    try {
      await navigator.clipboard.writeText(spec.code);
      setCopyFail(false);
      flash();
    } catch {
      setCopyFail(true);
      const el = codeRef.current;
      if (el) { const r = document.createRange(); r.selectNodeContents(el); const s = window.getSelection(); s?.removeAllRanges(); s?.addRange(r); }
    }
  }

  return (
    <div ref={root} className={clsx('dl dl-card kz-in', warn && 'dl-warn', expired && 'dl-exp', copied && 'dl-copied', done && 'dl-ok', animate && 'dl-anim', busy && 'dl-busy')} role="group" aria-label={spec.title}>
      <div className="dl-head">
        <span className="dl-ic">
          <span className="dl-key"><KeyIcon /></span>
          {(busy || done) && <svg className="dl-ring" viewBox="0 0 34 34" aria-hidden="true"><circle cx="17" cy="17" r="16" /></svg>}
          {done && <svg className="dl-tick" viewBox="0 0 34 34" aria-hidden="true"><circle className="dl-disc" cx="17" cy="17" r="17" /><path className="dl-check" d="M10.5 17.5l4.5 4.5 8.5-9.5" /></svg>}
        </span>
        <div className="dl-ht"><div className="dl-t">{spec.title}</div><div key={done ? 'ok' : busy ? 'busy' : 'idle'} className={clsx('dl-s', done && 'dl-s-ok')} role="status" aria-live="polite">{done ? 'Ingelogd' : busy ? 'Wacht op bevestiging…' : big ? `Zeg: ga naar ${spec.host}` : 'Apparaatcode'}</div></div>
        {expired && !done && <span className="dl-chip" role="status">{failed ? 'Mislukt' : 'Verlopen'}</span>}
      </div>
      <div className="dl-fold" aria-hidden={done || expired || undefined}><div>
      <div className="dl-step">
        <span className="dl-n">1</span>
        <div className="dl-b">
          <p>Ga naar <b>{spec.host}</b> en voer de code in.</p>
          <a className="dl-btn" href={spec.url} target="_blank" rel="noopener noreferrer"><ExtIcon />Open loginpagina</a>
        </div>
      </div>
      <div className="dl-step">
        <span className="dl-n">2</span>
        <div className="dl-b">
          <p>Jouw code</p>
          {big ? (
            <div className="dl-code dl-big" aria-label={spokenCode(spec.code)}>
              {spec.code.split('').map((ch, i) => <i key={i} className={ch === '-' ? 'd' : undefined}>{ch}</i>)}
            </div>
          ) : (
            <button type="button" className="dl-codebox" onClick={() => void copy()} aria-label={`Kopieer code ${spokenCode(spec.code)}`}>
              <span ref={codeRef} className="dl-code">{spec.code}</span>
              <span className="dl-copy" role="status" aria-live="polite">{copied ? <OkIcon /> : <CopyIcon />}{copied ? 'Gekopieerd' : 'Kopieer'}</span>
            </button>
          )}
          {copyFail && <span className="dl-fail" role="status">Selecteer en kopieer zelf</span>}
          <div className="dl-tools">
            <span>Kan de pagina niet openen? Ga zelf naar {spec.host}</span>
            <button type="button" className="dl-link" onClick={() => setBig((b) => !b)}>{big ? 'Normaal' : 'Groot'}</button>
          </div>
        </div>
      </div>
      {(expiresMs !== null || failed) && (
        <div className="dl-foot">
          {failed ? 'Inloggen is mislukt. Vraag in de chat om een nieuwe code.' : expired ? 'Deze code werkt niet meer. Vraag in de chat om een nieuwe code.' : (
            <>Verloopt over <b>{fmt(left)}</b>{warn && ', maak snel af'}<div className="dl-bar"><i style={{ transform: `scaleX(${frac})` }} /></div></>
          )}
        </div>
      )}
      </div></div>
    </div>
  );
}
