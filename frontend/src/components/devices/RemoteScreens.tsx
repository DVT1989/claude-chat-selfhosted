'use client';

/** Screen choice for a remote desktop with several monitors: schematic layout plus a list. */
import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { Icon } from './ui';

export type Mon = { id: number; x: number; y: number; w: number; h: number; primary: boolean };

export function screenLabel(mons: Mon[], screen: number) {
  if (!screen) return 'Alle schermen';
  const m = mons.find((x) => x.id === screen);
  return m ? `Scherm ${m.id}${m.primary ? ' (hoofd)' : ''} ${m.w}x${m.h}` : 'Alle schermen';
}

export function ScreenButton({ mons, screen, onPick, className }: { mons: Mon[]; screen: number; onPick: (n: number) => void; className: string }) {
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const close = () => { setClosing(true); setTimeout(() => { setOpen(false); setClosing(false); }, 140); };
  useEffect(() => {
    if (!open) return;
    const d = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) close(); };
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    document.addEventListener('pointerdown', d, true); window.addEventListener('keydown', k, true);
    return () => { document.removeEventListener('pointerdown', d, true); window.removeEventListener('keydown', k, true); };
  });
  const minX = Math.min(...mons.map((m) => m.x)), minY = Math.min(...mons.map((m) => m.y));
  const maxX = Math.max(...mons.map((m) => m.x + m.w)), maxY = Math.max(...mons.map((m) => m.y + m.h));
  const k = Math.min(168 / (maxX - minX), 72 / (maxY - minY));
  const pick = (n: number) => { onPick(n); close(); };
  return (
    <div className="relative" ref={box}>
      <button className={className} onClick={() => (open ? close() : setOpen(true))} title="Scherm kiezen" aria-label="Scherm kiezen" aria-expanded={open}>
        <span className="relative inline-flex"><Icon name="monitor" />
          <span className="rd-chip">{screen || 'Alle'}</span></span>
      </button>
      {open && (
        <div className="rd-screen-pop glass-menu" data-closing={closing || undefined} data-rd-toolbar role="menu">
          <div className="rd-screen-map" style={{ width: Math.round((maxX - minX) * k), height: Math.round((maxY - minY) * k) }}>
            {mons.map((m) => (
              <button key={m.id} role="menuitemradio" aria-checked={screen === m.id} className={clsx('rd-screen-mon', screen === m.id && 'on')}
                style={{ left: Math.round((m.x - minX) * k), top: Math.round((m.y - minY) * k), width: Math.round(m.w * k) - 2, height: Math.round(m.h * k) - 2 }}
                onClick={() => pick(m.id)} aria-label={`Scherm ${m.id}`}>{m.id}</button>
            ))}
          </div>
          <button role="menuitemradio" aria-checked={!screen} className="rd-screen-row glass-menu-item" onClick={() => pick(0)}>Alle schermen</button>
          {mons.map((m) => (
            <button key={m.id} role="menuitemradio" aria-checked={screen === m.id} className="rd-screen-row glass-menu-item" onClick={() => pick(m.id)}>
              Scherm {m.id}{m.primary ? ' (hoofd)' : ''} <span className="text-(--muted) ml-auto tabular-nums">{m.w}x{m.h}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
