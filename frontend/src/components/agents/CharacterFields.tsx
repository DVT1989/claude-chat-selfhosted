'use client';

import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { character as characterApi } from '@/lib/api';
import { useTranslations } from '@/lib/i18n';

const field = 'w-full px-3.5 py-2.5 rounded-control bg-(--input) border border-(--border) text-(--text) text-sm placeholder-(--muted) outline-none focus:border-(--accent) transition-colors';
const TONES = ['formeel', 'zakelijk', 'informeel', 'speels'];
const EMOTIONS = ['nuchter', 'rustig', 'warm', 'vrolijk', 'enthousiast'];
export const SOUL_MAX = 8000;

export interface CharacterValue { soul?: string | null; tone?: string | null; emotion?: string | null }

/**
 * Character: tone and emotional style (tap again to clear) plus the soul document (identity, values, style, limits)
 * with Genereren (from name, description and prompt) and Verfijnen (free instruction). Used for agents and for the main Claude.
 */
export default function CharacterFields({ value, onChange, readOnly, context, intro }: {
  value: CharacterValue; onChange: (p: Partial<CharacterValue>) => void; readOnly?: boolean;
  context: { name: string; description: string; prompt: string }; intro?: string;
}) {
  const t = useTranslations('ui');
  const [busy, setBusy] = useState<'gen' | 'refine' | null>(null);
  const [refineOpen, setRefineOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [err, setErr] = useState('');
  const soul = value.soul ?? '';
  const [prevSoul, setPrevSoul] = useState<string | null>(null);
  const [undoOn, setUndoOn] = useState(false);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (undoTimer.current) clearTimeout(undoTimer.current); }, []);
  const hideUndo = () => { if (undoTimer.current) clearTimeout(undoTimer.current); setUndoOn(false); };

  const label_ = (key: 'tone' | 'emotion', o: string) => { const k = `${key === 'tone' ? 'tones' : 'emotions'}.${o}`; const v = t(k); return v.startsWith('ui.') ? o : v; };
  const chip = (on: boolean) => clsx('min-h-9 pointer-coarse:min-h-11 rounded-full border px-3 py-1 text-sm transition-colors duration-200 disabled:cursor-default',
    on ? 'border-(--accent) bg-(--accent)/10 text-(--text)' : 'border-(--border) text-(--muted) hover:border-(--accent)/50 hover:text-(--text)');
  const row = (label: string, opts: string[], key: 'tone' | 'emotion') => {
    const cur = value[key] ?? '';
    const custom = cur && !opts.includes(cur);
    return (
      <div className="space-y-1.5">
        <span className="text-xs text-(--muted)">{label}</span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={label}>
          {[...opts, ...(custom ? [cur] : [])].map((o) => (
            <button key={o} type="button" disabled={readOnly} aria-pressed={cur === o} className={chip(cur === o)}
              onClick={() => onChange({ [key]: cur === o ? null : o })}>{label_(key, o)}</button>
          ))}
        </div>
      </div>
    );
  };

  async function run(kind: 'gen' | 'refine') {
    if (busy) return;
    setBusy(kind); setErr('');
    try {
      const r = await characterApi.generate({ ...context, tone: value.tone ?? null, emotion: value.emotion ?? null,
        ...(kind === 'refine' ? { current: soul, instruction: instruction.trim() } : {}) });
      setPrevSoul(soul); setUndoOn(true);
      if (undoTimer.current) clearTimeout(undoTimer.current);
      undoTimer.current = setTimeout(() => setUndoOn(false), 8000);
      onChange({ soul: r.soul });
      if (kind === 'refine') { setInstruction(''); setRefineOpen(false); }
    } catch (e) { setErr((e as Error).message || t('generateFailed')); } finally { setBusy(null); }
  }

  const btn = 'min-h-9 pointer-coarse:min-h-11 rounded-control border border-(--border) px-3 py-1 text-sm text-(--text) transition-colors duration-200 hover:border-(--accent)/60 disabled:opacity-50 disabled:cursor-default';
  return (
    <div className="space-y-3">
      {intro && <p className="text-xs text-(--muted)">{intro}</p>}
      {row(t('tone'), TONES, 'tone')}
      {row(t('emotion'), EMOTIONS, 'emotion')}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor="soul-text" className="text-xs text-(--muted)">{t('soulLabel')}</label>
          {!readOnly && (
            <div className="flex gap-1.5">
              <button type="button" className={btn} disabled={!!busy} onClick={() => run('gen')}>{busy === 'gen' ? t('generating') : t('generate')}</button>
              <button type="button" className={btn} disabled={!!busy || !soul.trim()} aria-expanded={refineOpen} onClick={() => setRefineOpen((o) => !o)}>{t('refine')}</button>
            </div>
          )}
        </div>
        <div className={clsx('grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none', refineOpen && !readOnly ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0')} aria-hidden={!refineOpen}>
          <div className="overflow-hidden">
            <div className="flex gap-1.5 pb-1.5">
              <input className={field} value={instruction} maxLength={1000} disabled={!!busy} tabIndex={refineOpen ? 0 : -1}
                onChange={(e) => setInstruction(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && instruction.trim()) run('refine'); }}
                placeholder={t('refinePlaceholder')} />
              <button type="button" className={btn} disabled={!!busy || !instruction.trim()} tabIndex={refineOpen ? 0 : -1} onClick={() => run('refine')}>{busy === 'refine' ? t('working') : t('apply')}</button>
            </div>
          </div>
        </div>
        <textarea id="soul-text" className={clsx(field, 'min-h-48 resize-y leading-relaxed transition-opacity duration-200 motion-reduce:transition-none disabled:opacity-100', busy && 'cf-shimmer')} rows={10}
          maxLength={SOUL_MAX} disabled={readOnly || !!busy} value={soul} onChange={(e) => { hideUndo(); onChange({ soul: e.target.value }); }}
          placeholder={t('soulPlaceholder')} />
        <div className="flex justify-between gap-2 text-[11px] text-(--muted)">
          <span role="status" className={clsx('transition-opacity duration-200 motion-reduce:transition-none', err ? 'opacity-100 text-(--bad)' : 'opacity-0')}>{err || ' '}</span>
          <span className="flex items-center gap-3">
            {prevSoul !== null && (
              <button type="button" tabIndex={undoOn ? 0 : -1} aria-hidden={!undoOn}
                className={clsx('rounded px-2 py-1 pointer-coarse:min-h-11 text-(--accent-text) underline-offset-2 hover:underline transition-opacity duration-200 motion-reduce:transition-none', undoOn ? 'opacity-100' : 'opacity-0 pointer-events-none')}
                onClick={() => { onChange({ soul: prevSoul }); setPrevSoul(null); hideUndo(); }}>{t('undo')}</button>
            )}
            <span className="tabular-nums">{soul.length.toLocaleString('nl-NL')} / {SOUL_MAX.toLocaleString('nl-NL')}</span>
          </span>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-(--muted)" aria-hidden>
          <span>Markdown mag</span>
          <span className="flex-1 h-[3px] rounded-full bg-(--border) overflow-hidden">
            <i className={clsx('block h-full rounded-full origin-left transition-[width,background-color] duration-300 ease-out motion-reduce:transition-none', soul.length > SOUL_MAX * 0.9 ? 'bg-(--warn)' : 'bg-(--accent)')} style={{ width: `${Math.min(100, (soul.length / SOUL_MAX) * 100)}%` }} />
          </span>
        </div>
      </div>
    </div>
  );
}
