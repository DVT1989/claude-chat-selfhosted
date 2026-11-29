'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';

/** Small progress ring (Designer 2026-11-27): track text 14%, fill currentColor via --lv, fills in 0.5 s. */
export function MeterRing({ pct, size = 14, pulse = false }: { pct: number; size?: number; pulse?: boolean }) {
  const p = Math.max(0, Math.min(100, pct));
  return (
    <svg className={`mring${pulse ? ' is-pulse' : ''}`} width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <circle cx="8" cy="8" r="6" pathLength={100} className="mring-t" />
      <circle cx="8" cy="8" r="6" pathLength={100} className="mring-f" style={{ strokeDasharray: `${p} 100` }} />
    </svg>
  );
}

/** Popover state with exit animation: Esc and outside click close; unmounts 140 ms after closing. */
export function usePop(ref: RefObject<HTMLElement | null>) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    clearTimeout(t.current);
    if (open) setMounted(true);
    else t.current = setTimeout(() => setMounted(false), 140);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key); };
  }, [open, ref]);
  useEffect(() => () => clearTimeout(t.current), []);
  return { open, setOpen, mounted };
}
