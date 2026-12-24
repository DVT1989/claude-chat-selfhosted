'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { projectsApi } from '@/lib/api';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';

/** Owner-only team menu (three dots): settings and, separated and red, delete. */
export function TeamMenu({ onSettings, onDelete }: { onSettings: () => void; onDelete: () => void }) {
  const t = useTranslations('teams');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const c = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('keydown', k); window.addEventListener('mousedown', c);
    return () => { window.removeEventListener('keydown', k); window.removeEventListener('mousedown', c); };
  }, [open]);
  const pick = (fn: () => void) => () => { setOpen(false); fn(); };
  return (
    <div ref={ref} className="relative shrink-0">
      <button onClick={() => setOpen((o) => !o)} aria-label={t('teamMenu')} title={t('teamMenu')} aria-haspopup="menu" aria-expanded={open} className="pv-icon-btn">{NavIcons.dots('w-5 h-5')}</button>
      <div role="menu" className={clsx('pm-pop', open && 'pm-pop-on')} inert={!open || undefined}>
        <button role="menuitem" onClick={pick(onSettings)} className="pm-item">{NavIcons.gear('w-5 h-5')}<span>{t('settings')}</span></button>
        <div className="my-1.5 mx-2 border-t border-(--card-border)" role="separator" />
        <button role="menuitem" onClick={pick(onDelete)} className="pm-item pm-item-danger">{NavIcons.trash('w-5 h-5')}<span>{t('deleteTeam')}</span></button>
      </div>
    </div>
  );
}

/** Confirmation: delete button only becomes active after typing the exact team name. */
export function TeamDeleteDialog({ teamId, name, onClose, onDeleted }: { teamId: string; name: string; onClose: () => void; onDeleted: () => void }) {
  const t = useTranslations('teams');
  const [shown, setShown] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const closing = useRef(false);
  const close = () => { if (closing.current || busy) return; closing.current = true; setShown(false); setTimeout(onClose, 240); };
  useEffect(() => {
    const r = requestAnimationFrame(() => setShown(true));
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', k);
    const f = setTimeout(() => inputRef.current?.focus(), 150);
    return () => { cancelAnimationFrame(r); clearTimeout(f); window.removeEventListener('keydown', k); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy]);
  const ok = typed.trim() === name.trim();
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ok || busy) return;
    setBusy(true); setErr('');
    try { await projectsApi.delete(teamId); onDeleted(); }
    catch (x) { setErr((x as Error).message || t('deleteFailed')); setBusy(false); }
  }
  return createPortal(
    <div className={clsx('pd-root', shown && 'pd-on')} role="alertdialog" aria-modal="true" aria-labelledby="td-title" aria-describedby="td-desc">
      <div className="pd-backdrop" onClick={close} />
      <form className="pd-sheet" onSubmit={(e) => void submit(e)}>
        <h2 id="td-title" className="text-[18px] font-semibold text-(--text)">{t('deleteTitle', { name })}</h2>
        <div id="td-desc" className="mt-3 text-[14px] leading-6 text-(--muted)">
          <p>{t('deleteGone')}</p>
          <ul className="mt-2 list-disc pl-5"><li>{t('deleteGone1')}</li><li>{t('deleteGone2')}</li><li>{t('deleteGone3')}</li><li>{t('deleteGone4')}</li></ul>
          <p className="mt-2">{t('deleteStays')}</p>
          <p className="mt-2 font-medium text-(--text)">{t('deleteFinal')}</p>
        </div>
        <label className="block mt-4">
          <span className="pd-label">{t('deleteType', { name })}</span>
          <input ref={inputRef} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} className="pd-input mt-1.5" />
        </label>
        {err && <p role="alert" className="mt-2 text-[13px]" style={{ color: '#f87171' }}>{err}</p>}
        <div className="flex items-center justify-end gap-2 mt-5">
          <button type="button" onClick={close} className="pd-btn">{t('cancel')}</button>
          <button type="submit" disabled={!ok || busy} className="pd-btn td-danger">{NavIcons.trash('w-4 h-4')}<span>{t('deleteConfirm')}</span></button>
        </div>
      </form>
    </div>, document.body);
}
