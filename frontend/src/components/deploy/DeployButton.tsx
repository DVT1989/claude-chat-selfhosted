'use client';

import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { useTranslations } from '@/lib/i18n';
import { useDeploy } from './useDeploy';
import DeployOverlay from './DeployOverlay';
import { IcClock, IcRestart, IcUp } from './icons';

/**
 * Admin chat: amber button with badge left of the bell, only while changes wait for a rollout (hidden at 0,
 * slides in and out). Waiting for a quiet moment shows a clock, rolling out a turning arrow.
 * gap = the header gap in px, so the slot closes without a jump.
 */
export default function DeployButton({ gap = 12 }: { gap?: number }) {
  const t = useTranslations('deploy');
  const dep = useDeploy(false);
  const { state } = dep;
  const [open, setOpen] = useState(false);
  const want = dep.isAdmin && (state.count > 0 || state.applying);
  const [mounted, setMounted] = useState(false);
  const [on, setOn] = useState(false);
  const [pulse, setPulse] = useState(false);
  const last = useRef(0);

  useEffect(() => {
    if (want) {
      setMounted(true);
      const r = requestAnimationFrame(() => requestAnimationFrame(() => setOn(true)));
      return () => cancelAnimationFrame(r);
    }
    setOn(false);
    const id = setTimeout(() => setMounted(false), 260);
    return () => clearTimeout(id);
  }, [want]);

  // a new change: the ring pulses twice
  useEffect(() => {
    if (state.count > last.current && dep.loaded && last.current >= 0) { setPulse(true); const id = setTimeout(() => setPulse(false), 5000); last.current = state.count; return () => clearTimeout(id); }
    last.current = state.count;
  }, [state.count, dep.loaded]);

  if (!dep.isAdmin || !mounted) return null;
  const label = state.applying ? t('applyingTip') : state.waiting ? t('waitingTip') : state.count === 1 ? t('applyOne') : t('applyMany', { n: state.count });
  return (
    <>
      <div className={clsx('dq-slot', !on && 'off')} style={{ '--dq-gap': `${gap}px` } as React.CSSProperties}>
        <button type="button" className={clsx('dq-ib on', pulse && 'pulse')} onClick={() => setOpen(true)} disabled={state.applying}
          title={state.applying ? label : `${label}. ${t('applyTip', { s: state.etaSeconds })}`} aria-label={label} aria-haspopup="dialog">
          {state.applying ? <IcRestart className="w-[21px] h-[21px] dq-spin" /> : state.waiting ? <IcClock /> : <IcUp />}
          {!state.applying && state.count > 0 && <span className="dq-badge">{state.count}</span>}
        </button>
      </div>
      {open && <DeployOverlay dep={{ ...dep }} onClose={() => setOpen(false)} />}
    </>
  );
}
