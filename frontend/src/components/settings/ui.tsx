'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

/** Shared bits for the settings pages (Designer ONTWERP-BUILDER v3). Styles: .pf-* in globals.css. */

const svg = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;
export const Ico = {
  trash: <svg {...svg}><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" /></svg>,
  download: <svg {...svg}><path d="M12 4v12M7 11l5 5 5-5M5 20h14" /></svg>,
  restore: <svg {...svg}><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /></svg>,
  edit: <svg {...svg}><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>,
  play: <svg {...svg}><path d="M7 4.5v15l12-7.5Z" /></svg>,
  chat: <svg {...svg}><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" /></svg>,
  bolt: <svg {...svg}><path d="M13 3 5 14h6l-1 7 8-11h-6Z" /></svg>,
  more: <svg {...svg}><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></svg>,
  check: <svg {...svg} strokeWidth={2.2}><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>,
  x: <svg {...svg} strokeWidth={2.2}><path d="M6 6l12 12M18 6 6 18" /></svg>,
  plus: <svg {...svg}><path d="M12 5v14M5 12h14" /></svg>,
  chev: <svg {...svg} strokeWidth={2}><path d="m6 9 6 6 6-6" /></svg>,
  copy: <svg {...svg}><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h8" /></svg>,
};

/** Icon button 32 px (44 on touch). aria-label and title are required. */
export function IconBtn({ label, children, onClick, disabled, tone, className, rv, title }: {
  label: string; children: ReactNode; onClick?: () => void; disabled?: boolean; tone?: 'bad' | 'acc'; className?: string; rv?: boolean; title?: string;
}) {
  return (
    <button type="button" aria-label={label} title={title ?? label} disabled={disabled} onClick={onClick}
      className={['pf-ico', tone, rv && 'rv', className].filter(Boolean).join(' ')}>{children}</button>
  );
}

/**
 * Inline confirmation instead of a modal: the trigger swaps (150 ms fade) for "Zeker? [Ja] [Nee]";
 * back after 4 s or Esc. `trigger` gets the function that opens it.
 */
export function ConfirmInline({ trigger, onConfirm, prompt = 'Zeker?', yes = 'Ja', no = 'Nee', onOpenChange }: {
  trigger: (open: () => void) => ReactNode; onConfirm: () => void; prompt?: string; yes?: string; no?: string; onOpenChange?: (o: boolean) => void;
}) {
  const [on, setOn] = useState(false);
  const noRef = useRef<HTMLButtonElement>(null);
  const set = useCallback((v: boolean) => { setOn(v); onOpenChange?.(v); }, [onOpenChange]);
  useEffect(() => {
    if (!on) return;
    noRef.current?.focus({ preventScroll: true });
    const id = setTimeout(() => set(false), 4000);
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') set(false); };
    window.addEventListener('keydown', key);
    return () => { clearTimeout(id); window.removeEventListener('keydown', key); };
  }, [on, set]);
  if (!on) return <span className="pf-fade inline-flex">{trigger(() => set(true))}</span>;
  return (
    <span className="pf-conf" role="group" aria-label={prompt}>
      <span>{prompt}</span>
      <button type="button" className="pf-btn dng" onClick={() => { set(false); onConfirm(); }}>{yes}</button>
      <button ref={noRef} type="button" className="pf-btn link" onClick={() => set(false)}>{no}</button>
    </span>
  );
}

/** Page head: description (h1 only on desktop; on phones the title is in the top bar) and the action. */
export function PfHead({ title, desc, children, two }: { title?: string; desc?: ReactNode; children?: ReactNode; two?: boolean }) {
  return (
    <div className="pf-head">
      <div>{title && <h1>{title}</h1>}{desc && <p>{desc}</p>}</div>
      {children && <div className={`pf-actions${two ? ' two' : ''}`}>{children}</div>}
    </div>
  );
}

/** Lege toestand (hergebruikt .tm-soon): icoon, titel, uitleg en optioneel een knop of link. */
export function EmptyState({ icon, title, desc, children }: { icon: ReactNode; title: string; desc?: string; children?: ReactNode }) {
  return (
    <div className="tm-soon" role="status">
      <span className="tm-soon-ico" aria-hidden>{icon}</span>
      <p className="tm-soon-t">{title}</p>
      {desc && <p className="tm-soon-d">{desc}</p>}
      {children}
    </div>
  );
}

/** Copy to clipboard with 1.5 s "Gekopieerd" feedback. */
export function CopyButton({ value, label = 'Kopieer', className = 'pf-btn' }: { value: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => { if (!done) return; const id = setTimeout(() => setDone(false), 1500); return () => clearTimeout(id); }, [done]);
  return (
    <button type="button" className={`${className}${done ? ' pf-copied' : ''}`}
      onClick={() => { void navigator.clipboard?.writeText(value).then(() => setDone(true)).catch(() => {}); }}>
      <span key={done ? 'y' : 'n'} className="pf-fade inline-flex items-center gap-1.5">
        {done ? <><span className="w-4 h-4 inline-flex">{Ico.check}</span>Gekopieerd</> : label}
      </span>
    </button>
  );
}

/** "Hoe werkt het?" disclosure: summary button with a chevron, content unfolds via grid rows (240 ms). */
export function Disclosure({ summary, children, count, attention, plain }: { summary: string; children: ReactNode; count?: number; attention?: boolean; plain?: boolean }) {
  const [open, setOpen] = useState(false);
  const auto = useRef(false);
  // attention arrives after loading: open once, then leave control to the user
  useEffect(() => { if (attention && !auto.current) { auto.current = true; setOpen(true); } }, [attention]);
  return (
    <div className="pf-disc">
      <button type="button" className="pf-disc-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {summary}{count !== undefined && <span className="pf-disc-n"> · {count}</span>}{attention && <span className="pf-disc-dot" aria-label="Aandacht nodig" />}<span className="chev" aria-hidden>{Ico.chev}</span>
      </button>
      <div className={`pf-fold${open ? ' open' : ''}`} aria-hidden={!open} {...(!open ? { inert: true } : {})}>
        <div><div className="pf-prose" style={plain ? { padding: '6px 0 2px' } : { fontSize: 13, lineHeight: 1.5, color: 'var(--muted)', padding: '6px 0 2px' }}>{children}</div></div>
      </div>
    </div>
  );
}

/** Numbered step: coral badge + title, content indented 34 px (not on phones). */
export function Step({ n, title, children, i = 0 }: { n: number; title: string; children?: ReactNode; i?: number }) {
  return (
    <section className="pf-card pf-step pf-in" style={{ '--i': i } as React.CSSProperties}>
      <h2><span className="pf-badge" aria-hidden>{n}</span>{title}</h2>
      {children && <div className="pf-step-body">{children}</div>}
    </section>
  );
}
