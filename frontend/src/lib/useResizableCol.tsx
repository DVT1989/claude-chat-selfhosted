'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { readCache, useMigrateCache, useSavePref, useServerPref, type UiPrefKey } from '@/lib/uiPrefs';

/** Kolom breder slepen (alleen desktop; de greep is onder 768 px verborgen). Breedte per gebruiker op de server (profiel-preferences), localStorage als cache; opslaan bij loslaten; dubbelklik = standaard. */
export function useResizableCol<T extends HTMLElement>(key: UiPrefKey, min: number, max: number, def: number) {
  const [w, setW] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const ref = useRef<T>(null);
  const server = useServerPref(key);
  const savePref = useSavePref();
  const valid = useCallback((v: unknown): v is number => typeof v === 'number' && v >= min && v <= max, [min, max]);
  // first paint: the cached value; then the server value wins (null = reset)
  useEffect(() => { const v = Number(readCache(key)); if (valid(v)) setW(v); }, [key, valid]);
  useEffect(() => { if (server === undefined || dragging) return; setW(valid(server) ? server : null); }, [server, valid, dragging]);
  useMigrateCache(key, server, useCallback((raw: string) => { const v = Number(raw); return valid(v) ? v : undefined; }, [valid]));
  const save = useCallback((v: number | null) => savePref(key, v), [key, savePref]);
  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const el = ref.current; if (!el) return;
    e.preventDefault();
    const left = el.getBoundingClientRect().left;
    let cur = el.offsetWidth;
    setDragging(true);
    document.documentElement.classList.add('col-dragging');
    const move = (ev: PointerEvent) => { cur = Math.round(Math.min(max, Math.max(min, ev.clientX - left))); setW(cur); };
    const up = () => {
      setDragging(false); save(cur);
      document.documentElement.classList.remove('col-dragging');
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  }, [min, max, save]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const step = e.shiftKey ? 48 : 16;
    const v = Math.min(max, Math.max(min, (w ?? def) + (e.key === 'ArrowRight' ? step : -step)));
    setW(v); save(v);
  };
  const reset = () => { setW(null); save(null); };
  return { ref, width: w, dragging, handleProps: { onPointerDown, onKeyDown, onDoubleClick: reset, 'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': w ?? def } };
}

export function ResizeHandle({ label, dragging, width, ...rest }: { label: string; dragging: boolean; width?: number | null } & React.HTMLAttributes<HTMLDivElement> & Record<string, unknown>) {
  // Tijdens slepen: de huidige kolombreedte in px naast de greep.
  return (
    <div role="separator" aria-orientation="vertical" aria-label={label} title={label} tabIndex={0} className={clsx('col-resize', dragging && 'col-resize-on')} {...rest}>
      {dragging && width ? <span className="col-resize-px" aria-hidden>{width} px</span> : null}
    </div>
  );
}
