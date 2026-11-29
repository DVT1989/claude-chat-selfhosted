'use client';

import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { useTranslations } from '@/lib/i18n';
import { useDeploy } from './useDeploy';
import DeployOverlay from './DeployOverlay';
import { IcClock, IcFile, IcRestart, IcUp } from './icons';

function ago(iso: string, t: (k: string, v?: Record<string, number>) => string): string {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (m < 1) return t('justNow');
  if (m < 60) return t('min', { n: m });
  if (m < 1440) return t('hour', { n: Math.round(m / 60) });
  return t('day', { n: Math.round(m / 1440) });
}

/** Changelog page: the waiting changes with the apply button on top (all-or-nothing, so no selection). */
export default function DeployPending() {
  const t = useTranslations('deploy');
  const dep = useDeploy(false);
  const { state } = dep;
  const [open, setOpen] = useState(false);
  const [, setNow] = useState(0);
  useEffect(() => { const id = setInterval(() => setNow((n) => n + 1), 60_000); return () => clearInterval(id); }, []);
  if (!dep.isAdmin) return null;
  const show = state.count > 0;
  return (
    <div className={clsx('dq-pend-wrap', show && 'open')} aria-hidden={!show}>
      <div className="dq-pend-in">
        <section className="dq-pend">
          <div className="dq-pend-hd">
            <h2>{t('queued')}<span className="dq-badge static">{state.count}</span></h2>
            <button type="button" className="dq-btn go compact" disabled={state.applying || !show} onClick={() => setOpen(true)}
              title={state.waiting ? t('waitingTip') : t('applyTip', { s: state.etaSeconds })}
              aria-label={state.count === 1 ? t('applyOne') : t('applyMany', { n: state.count })}>
              {state.applying ? <IcRestart className="w-[19px] h-[19px] dq-spin" /> : state.waiting ? <IcClock /> : <IcUp />}<span>{state.count}</span>
            </button>
          </div>
          <ul>
            {state.items.map((i) => (
              <li key={i.id}>
                <span className="dq-tile"><IcFile className="w-4 h-4" /></span>
                <div className="min-w-0">
                  <b className="truncate" title={i.title}>{i.title}</b>
                  <small className="truncate" title={i.files.join(', ')}>{i.who} · {i.services.join(' + ')} · {t('files', { n: i.files.length })}</small>
                </div>
                <em>{ago(i.createdAt, t as never)}</em>
              </li>
            ))}
          </ul>
          <p className="dq-scope">{t('scope')}</p>
        </section>
      </div>
      {open && <DeployOverlay dep={{ ...dep }} onClose={() => setOpen(false)} />}
    </div>
  );
}
