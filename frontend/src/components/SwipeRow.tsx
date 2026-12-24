'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';

const OPEN = 96;      // width of the red action
const THRESHOLD = 72; // swipe distance that opens the confirmation

/**
 * Phone list row: swipe left to reveal "Verwijderen". A full swipe (or a tap on the action) only opens a confirmation, nothing is deleted before that.
 * Not active above 800 px (desktop keeps the menu) or with a mouse.
 */
export default function SwipeRow({ title, onDelete, children, className, disabled }: { disabled?: boolean; title: string; onDelete: () => void | Promise<void>; children: React.ReactNode; className?: string }) {
  const t = useTranslations('teams');
  const [x, setX] = useState(0);
  const [drag, setDrag] = useState(false);
  const [ask, setAsk] = useState(false);
  const st = useRef({ sx: 0, sy: 0, mode: 'idle' as 'idle' | 'h' | 'v', moved: false });

  function start(e: React.TouchEvent) {
    const p = e.touches[0];
    st.current = { sx: p.clientX, sy: p.clientY, mode: !disabled && window.matchMedia('(max-width: 800px)').matches ? 'idle' : 'v', moved: false };
  }
  function move(e: React.TouchEvent) {
    const s = st.current;
    if (s.mode === 'v') return;
    const dx = e.touches[0].clientX - s.sx, dy = e.touches[0].clientY - s.sy;
    if (s.mode === 'idle') {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      s.mode = Math.abs(dx) > Math.abs(dy) * 1.2 && dx < 0 ? 'h' : 'v';
      if (s.mode === 'h') { setDrag(true); s.moved = true; }
      return;
    }
    // past the action width the row follows with resistance
    const raw = Math.min(0, dx);
    setX(raw < -OPEN ? -OPEN - (-raw - OPEN) * 0.25 : raw);
  }
  function end() {
    const s = st.current;
    if (s.mode === 'h') { setDrag(false); if (x <= -THRESHOLD) setAsk(true); setX(0); }
    s.mode = 'v';
  }
  useEffect(() => {
    if (!ask) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setAsk(false); };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [ask]);

  return (
    <div className={`sw${className ? ` ${className}` : ''}`}
      onTouchStart={start} onTouchMove={move} onTouchEnd={end} onTouchCancel={end}
      onClickCapture={(e) => { if (st.current.moved) { e.preventDefault(); e.stopPropagation(); st.current.moved = false; } }}>
      {!disabled && <button type="button" tabIndex={-1} aria-hidden className="sw-act" data-on={x < 0 || undefined} onClick={() => setAsk(true)}>
        {NavIcons.trash('w-5 h-5')}<span>{t('chatDelete')}</span>
      </button>}
      <div className={`sw-in${drag ? ' sw-drag' : ''}`} style={{ '--x': `${x}px` } as React.CSSProperties}>{children}</div>
      {ask && createPortal(
        <div className="sw-root" role="presentation">
          <div className="sw-scrim" onMouseDown={() => setAsk(false)} />
          <div className="sw-sheet" role="alertdialog" aria-modal="true" aria-label={t('chatDeleteSure', { title })}>
            <i className="sw-grip" aria-hidden />
            <h3>{t('chatDeleteSure', { title })}</h3>
            <div className="sw-btns">
              <button type="button" autoFocus className="sw-btn" onClick={() => setAsk(false)}>{t('chatDeleteCancel')}</button>
              <button type="button" className="sw-btn sw-btn-bad" onClick={() => { setAsk(false); void onDelete(); }}>{t('chatDelete')}</button>
            </div>
          </div>
        </div>, document.body)}
    </div>
  );
}
