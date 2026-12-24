'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { downloadFile } from '@/lib/downloadFile';
import { useTranslations } from '@/lib/i18n';
import './PdfViewer.css';

/* Minimal pdf.js typing: the library is served as a static module (public/pdfjs), outside the bundler. */
interface PdfPage { getViewport(o: { scale: number }): { width: number; height: number }; render(o: { canvasContext: CanvasRenderingContext2D; viewport: unknown; transform?: number[] }): { promise: Promise<void>; cancel(): void } }
interface PdfDoc { numPages: number; getPage(n: number): Promise<PdfPage>; destroy(): Promise<void> }
interface PdfLib { getDocument(o: { data: Uint8Array }): { promise: Promise<PdfDoc> }; GlobalWorkerOptions: { workerSrc: string } }

let libPromise: Promise<PdfLib> | null = null;
function loadLib(): Promise<PdfLib> {
  if (!libPromise) {
    const url = '/pdfjs/pdf.min.mjs';
    libPromise = import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url).then((m: PdfLib) => {
      m.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.min.mjs';
      return m;
    });
    libPromise.catch(() => { libPromise = null; });
  }
  return libPromise;
}

/** PDF full screen without Collabora or the browser PDF plugin (works in a PWA on iOS and Android); the file is fetched and drawn by pdf.js. */
export function PdfViewer({ src, name, downloadUrl, onClose }: { src: string; name: string; downloadUrl: string; onClose: () => void }) {
  const t = useTranslations('chat.file');
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [width, setWidth] = useState(0);
  const [dlErr, setDlErr] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  // fetch and open
  useEffect(() => {
    let dead = false; let opened: PdfDoc | null = null;
    setState('loading'); setDoc(null);
    (async () => {
      const [lib, r] = await Promise.all([loadLib(), fetch(src, { credentials: 'include', cache: 'no-store' })]);
      if (!r.ok) throw new Error(String(r.status));
      const d = await lib.getDocument({ data: new Uint8Array(await r.arrayBuffer()) }).promise;
      if (dead) { void d.destroy(); return; }
      opened = d; setDoc(d);
    })().catch(() => { if (!dead) setState('error'); });
    return () => { dead = true; void opened?.destroy(); };
  }, [src, attempt]);

  // available width follows the window (rotation, resize)
  useEffect(() => {
    const el = scrollRef.current; if (!el) return;
    const upd = () => setWidth(Math.max(0, Math.min(el.clientWidth - 16, 1100)));
    upd();
    const ro = new ResizeObserver(upd); ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // draw the pages one after another
  useEffect(() => {
    const host = pagesRef.current;
    if (!doc || !host || width < 50) return;
    let dead = false; let task: ReturnType<PdfPage['render']> | null = null;
    host.replaceChildren();
    (async () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      for (let n = 1; n <= doc.numPages && !dead; n++) {
        const page = await doc.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const scale = width / base.width;
        const vp = page.getViewport({ scale });
        const c = document.createElement('canvas');
        c.className = 'pv-page';
        c.width = Math.floor(vp.width * dpr); c.height = Math.floor(vp.height * dpr);
        c.style.width = `${Math.floor(vp.width)}px`; c.style.height = `${Math.floor(vp.height)}px`;
        c.setAttribute('role', 'img'); c.setAttribute('aria-label', `${name} ${n}/${doc.numPages}`);
        host.appendChild(c);
        const ctx = c.getContext('2d'); if (!ctx) throw new Error('canvas');
        task = page.render({ canvasContext: ctx, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
        await task.promise;
        if (dead) return;
        requestAnimationFrame(() => c.classList.add('on'));
        if (n === 1) setState('ready');
      }
    })().catch((e: { name?: string }) => { if (!dead && e?.name !== 'RenderingCancelledException') setState('error'); });
    return () => { dead = true; task?.cancel(); };
  }, [doc, width, name]);

  const close = useCallback(() => onClose(), [onClose]);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', k);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', k); document.body.style.overflow = prev; opener?.focus?.(); };
  }, [close]);

  const download = () => { setDlErr(''); void downloadFile(downloadUrl).then(e => { if (e) setDlErr(t(e === 'denied' ? 'dlDenied' : e === 'missing' ? 'dlMissing' : 'dlFailed')); }); };

  return createPortal(
    <div className="dv" role="dialog" aria-modal="true" aria-label={name}>
      <div className="dv-bar">
        <div className="dv-title" aria-live="polite"><b>{name}</b><span>{t('viewOnly')}</span></div>
        <button type="button" className="dv-dl" onClick={download} aria-label={t('download')} title={t('download')}>
          <svg width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 20h14" /></svg>
        </button>
        <button ref={closeRef} type="button" className="dv-x" onClick={close} aria-label={t('close')} title={t('close')}>
          <svg width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </div>
      <div className="dv-main">
        <div className="pv-scroll" ref={scrollRef}><div className="pv-pages" ref={pagesRef} /></div>
        <div className={`dv-state${state === 'ready' ? ' off' : ''}`} aria-live="polite">
          {state === 'error' ? (
            <>
              <span>{t('noView')}</span>
              {dlErr && <span role="alert" style={{ color: 'var(--bad)', fontSize: 13 }}>{dlErr}</span>}
              <button type="button" className="dv-retry" onClick={download}>{t('download')}</button>
              <button type="button" className="dv-retry" onClick={() => setAttempt(a => a + 1)}>{t('retry')}</button>
            </>
          ) : (<><span className="dv-spin" /><span>{t('loading')}</span></>)}
        </div>
      </div>
    </div>,
    document.body,
  );
}
