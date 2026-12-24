'use client';

import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { useTranslations } from '@/lib/i18n';

export interface PanelImage { id: string; name: string }
export const imgUrl = (cid: string, id: string) => `/api/conversations/${cid}/attachments/${id}/content`;
export const IMG_RE = /^\/api\/conversations\/[\w-]+\/attachments\/([\w-]+)\/content$/;

const Svg = ({ d }: { d: string }) => (
  <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
const I = {
  down: 'M12 4v11m0 0l-4-4m4 4l4-4M5 20h14',
  ext: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5',
  x: 'M6 6l12 12M18 6L6 18',
  img: 'M4 5h16a1 1 0 011 1v12a1 1 0 01-1 1H4a1 1 0 01-1-1V6a1 1 0 011-1zM8.5 10a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM21 16l-5-5-8 8',
};
export const ImgIcon = () => <Svg d={I.img} />;

/** Image panel body: same family as the code panel (cp-* classes), big image plus a strip of all images of the chat. */
export function ImagePanelView({ cid, cur, list, onSelect, onClose }: { cid: string; cur: { id: string | null; src: string; name: string }; list: PanelImage[]; onSelect: (i: PanelImage) => void; onClose: () => void }) {
  const t = useTranslations('chat.imagepanel');
  const [state, setState] = useState<'load' | 'ok' | 'err'>('load');
  const [zoom, setZoom] = useState(false);
  const [dims, setDims] = useState<string>('');
  const stage = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const idx = cur.id ? list.findIndex(i => i.id === cur.id) : -1;

  useEffect(() => { setState('load'); setZoom(false); setDims(''); stage.current?.scrollTo(0, 0); }, [cur.src]);
  // active thumbnail stays in view
  useEffect(() => {
    const el = strip.current?.querySelector<HTMLElement>('.cp-th.on'); if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [cur.id]);

  const go = (d: number) => { if (idx < 0) return; const n = list[idx + d]; if (n) onSelect(n); };
  // arrow keys switch (not while typing)
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.closest('[role="separator"]'))) return;
      // list is newest first: left = newer
      go(e.key === 'ArrowLeft' ? -1 : 1);
    };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  });

  // mobile: swipe down on the header closes, swipe sideways on the image switches
  const drag = useRef<{ x: number; y: number; part: 'head' | 'stage' } | null>(null);
  const start = (part: 'head' | 'stage') => (e: React.TouchEvent) => { const p = e.touches[0]; drag.current = { x: p.clientX, y: p.clientY, part }; };
  const end = (e: React.TouchEvent) => {
    const d = drag.current; drag.current = null; if (!d) return;
    const p = e.changedTouches[0]; const dx = p.clientX - d.x, dy = p.clientY - d.y;
    if (d.part === 'head' && dy > 70 && Math.abs(dy) > Math.abs(dx)) onClose();
    else if (d.part === 'stage' && !zoom && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1);
  };

  const meta = [dims, idx >= 0 ? t('pos', { n: idx + 1, total: list.length }) : null].filter(Boolean).join(' · ');
  return (
    <aside className="cp-panel cp-imgp" role="complementary" aria-label={`${t('aria')}: ${cur.name}`}>
      <header className="cp-head" onTouchStart={start('head')} onTouchEnd={end}>
        <i className="cp-grab" />
        <div className="cp-h1">
          <span className="cp-tile" aria-hidden="true"><Svg d={I.img} /></span>
          <div className="cp-nm"><b title={cur.name}>{cur.name}</b><small>{meta || ' '}</small></div>
          <div className="cp-acts">
            <a className="cp-ib" href={cur.src} target="_blank" rel="noreferrer" title={t('newTab')} aria-label={t('newTab')}><Svg d={I.ext} /></a>
            <a className="cp-ib" href={cur.src} download={cur.name} title={t('download')} aria-label={t('download')}><Svg d={I.down} /></a>
            <button type="button" className="cp-ib" onClick={onClose} title={t('close')} aria-label={t('close')}><Svg d={I.x} /></button>
          </div>
        </div>
      </header>
      <div ref={stage} className={clsx('cp-stage', zoom && 'zoom')} onTouchStart={start('stage')} onTouchEnd={end}>
        {state === 'err' ? <div className="cp-msg">{t('error')}</div> : (
          <>
            {state === 'load' && <div className="cp-msg" role="status">{t('loading')}</div>}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img key={cur.src} src={cur.src} alt={cur.name} className={clsx('cp-bigimg', state === 'ok' && 'ok')} draggable={false}
              onLoad={e => { setState('ok'); setDims(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`); }}
              onError={() => setState('err')}
              onClick={() => state === 'ok' && setZoom(z => !z)} title={zoom ? t('fit') : t('actual')} />
          </>
        )}
      </div>
      {list.length > 1 && (
        <nav className="cp-strip" ref={strip} aria-label={t('strip')}>
          {list.map((i, n) => (
            <button key={i.id} type="button" className={clsx('cp-th', i.id === cur.id && 'on')} aria-pressed={i.id === cur.id} aria-label={`${i.name} (${n + 1}/${list.length})`} title={i.name} onClick={() => onSelect(i)}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={imgUrl(cid, i.id)} alt="" loading="lazy" draggable={false} />
            </button>
          ))}
        </nav>
      )}
    </aside>
  );
}
