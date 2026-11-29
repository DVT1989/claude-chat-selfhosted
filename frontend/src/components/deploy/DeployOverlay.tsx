'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { useTranslations } from '@/lib/i18n';
import { fmtClock, type DeployRun, type useDeploy } from './useDeploy';
import { IcBot, IcCal, IcChat, IcClock, IcInfo, IcNow, IcRestart, IcUp, IcX } from './icons';

type Dep = ReturnType<typeof useDeploy>;
type Row = { run: DeployRun; gone: boolean };
const KIND_ICON = { chat: IcChat, agent: IcBot, task: IcCal } as const;

/**
 * Confirmation for rolling out the queue (all-or-nothing). Nothing running: a plain confirmation. Something running:
 * the runs with their duration and the choice "Nu uitvoeren" (they continue by themselves after the restart) or
 * "Wachten tot alles klaar is" (rolls out automatically as soon as nothing runs).
 */
export default function DeployOverlay({ dep, onClose }: { dep: Dep; onClose: () => void }) {
  const t = useTranslations('deploy');
  const { state, at } = dep;
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState<'now' | 'wait' | 'cancel' | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(() => Date.now());
  const [rows, setRows] = useState<Row[]>(() => state.runs.map((run) => ({ run, gone: false })));
  const box = useRef<HTMLDivElement>(null);
  const closing = useRef(false);

  const close = () => {
    if (closing.current) return;
    closing.current = true; setShown(false);
    setTimeout(onClose, 200);
  };

  useEffect(() => {
    const r = requestAnimationFrame(() => setShown(true));
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', k);
    const id = setInterval(() => setTick(Date.now()), 1000);
    const prev = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>('button')?.focus();
    return () => { cancelAnimationFrame(r); window.removeEventListener('keydown', k); clearInterval(id); prev?.focus?.(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // runs that finish fade out instead of vanishing
  useEffect(() => {
    setRows((old) => {
      const ids = new Set(state.runs.map((r) => r.id));
      const next: Row[] = state.runs.map((run) => ({ run, gone: false }));
      for (const o of old) if (!ids.has(o.run.id)) next.push({ run: o.run, gone: true });
      return next;
    });
    const id = setTimeout(() => setRows((r) => r.filter((x) => !x.gone)), 300);
    return () => clearTimeout(id);
  }, [state.runs]);

  // the restart has been started: hand over to the restart screen
  useEffect(() => { if (state.applying && busy === 'now') close(); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.applying, busy]);

  async function act(kind: 'now' | 'wait' | 'cancel') {
    setBusy(kind); setError('');
    try {
      if (kind === 'cancel') await dep.cancelWait();
      else await dep.apply(kind);
      if (kind !== 'cancel') close();
    } catch (e) { setError((e as Error).message || t('error')); }
    finally { setBusy(null); }
  }

  const n = state.count;
  const live = state.runs.length;
  const phase: 'waiting' | 'busy' | 'idle' = state.waiting ? 'waiting' : live > 0 ? 'busy' : 'idle';
  const eta = state.etaSeconds;
  const secs = (r: DeployRun) => r.seconds + Math.max(0, (tick - at) / 1000);

  const head = (icon: React.ReactNode, title: string, sub: string) => (
    <div className="dq-hd"><div className="dq-hd-ic">{icon}</div><div className="min-w-0"><b>{title}</b><span>{sub}</span></div></div>
  );

  return createPortal(
    <div className={clsx('dq-scrim', shown && 'on')} onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div ref={box} className={clsx('dq-dlg', shown && 'on')} role="dialog" aria-modal="true" aria-label={t('dialog')}>
        <div key={phase} className="dq-phase">
          {phase === 'idle' && (<>
            {head(<IcUp />, n === 1 ? t('confirmTitleOne') : t('confirmTitleMany', { n }), t('confirmSub', { s: eta }))}
            <div className="dq-runs">
              {state.items.map((it) => (
                <div key={it.id} className="dq-run" title={it.title}>
                  <span className="dq-dot ok" /><span className="truncate">{it.title}</span><em>{it.services.join(' + ')}</em>
                </div>))}
            </div>
            <div className="dq-note calm"><IcInfo className="w-4 h-4" /><span>{t('idleNote')}</span></div>
            {error && <p className="dq-err">{error}</p>}
            <div className="dq-acts">
              <button type="button" className="dq-btn go" disabled={busy !== null || n === 0} onClick={() => void act('now')}>
                {busy === 'now' ? <IcRestart className="w-[21px] h-[21px] dq-spin" /> : <IcUp />}
                <span>{t('confirm')}<small>{t('eta', { s: eta })}</small></span>
              </button>
              <button type="button" className="dq-btn ghost" onClick={close}>
                <IcX /><span>{t('cancel')}<small>{t('cancelSub')}</small></span>
              </button>
            </div>
          </>)}
          {phase !== 'idle' && (<>
            {head(phase === 'waiting' ? <IcClock /> : <IcInfo />,
              phase === 'waiting' ? t('waitingTitle') : t('busyTitle'),
              phase === 'waiting' ? t('waitingSub') : n === 1 ? t('busyOne') : t('busyMany', { n }))}
            <div className="dq-runs">
              {rows.map(({ run, gone }) => { const I = KIND_ICON[run.kind]; return (
                <div key={run.id} className={clsx('dq-run', gone && 'out')} title={run.name}>
                  <span className="dq-dot" /><I className="w-4 h-4 shrink-0" /><span className="truncate">{run.name}</span><em>{fmtClock(secs(run))}</em>
                </div>); })}
            </div>
            <div className="dq-note"><IcInfo className="w-4 h-4" /><span>{t('note')}</span></div>
            {error && <p className="dq-err">{error}</p>}
            <div className="dq-acts">
              <button type="button" className="dq-btn warn" disabled={busy !== null} onClick={() => void act('now')}>
                {busy === 'now' ? <IcRestart className="w-[21px] h-[21px] dq-spin" /> : <IcNow />}
                <span>{t('now')}<small>{live === 1 ? t('nowOne', { s: eta }) : t('nowMany', { r: live, s: eta })}</small></span>
              </button>
              {phase === 'busy' ? (
                <button type="button" className="dq-btn ghost" disabled={busy !== null} onClick={() => void act('wait')}>
                  {busy === 'wait' ? <IcRestart className="w-[21px] h-[21px] dq-spin" /> : <IcClock />}
                  <span>{t('wait')}<small>{t('waitSub')}</small></span>
                </button>
              ) : (
                <button type="button" className="dq-btn ghost" disabled={busy !== null} onClick={() => void act('cancel')}>
                  <IcX /><span>{t('cancelWait')}</span>
                </button>
              )}
            </div>
          </>)}
        </div>
      </div>
    </div>,
    document.body,
  );
}
