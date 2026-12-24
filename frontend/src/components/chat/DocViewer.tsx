'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { downloadFile } from '@/lib/downloadFile';
import { useLocale, useTranslations } from '@/lib/i18n';

interface Session { action: string; wopiSrc: string; accessToken: string; ttl: number; mode: 'view' | 'edit' }

/** Office document full screen in Collabora (iframe, same origin via nginx /browser). Edit mode saves through the WOPI host. */
export function DocViewer({ convId = '', attId, name, mode, onClose, source, downloadUrl }: {
  convId?: string; attId: string; name: string; mode: 'view' | 'edit'; onClose: (saved: boolean) => void;
  /** other WOPI source (team files): endpoint and body instead of a chat attachment */
  source?: { url: string; body: Record<string, unknown> };
  /** direct download of the file: shown in the error state (and instead of retry when the file is too large to open) */
  downloadUrl?: string;
}) {
  const t = useTranslations('chat.file');
  const { locale } = useLocale();
  const [session, setSession] = useState<Session | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [everSaved, setEverSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [tooBig, setTooBig] = useState(false);
  const [dlErr, setDlErr] = useState('');
  const closeRef = useRef<HTMLButtonElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const saveWait = useRef<((ok: boolean) => void) | null>(null);
  const frameName = `dv-${attId}`;

  useEffect(() => {
    let dead = false;
    setState('loading'); setTooBig(false);
    fetch(source ? `/api${source.url}` : `/api/conversations/${convId}/attachments/${attId}/wopi`, {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(source?.body ?? {}), mode }),
    }).then(async r => {
      if (!r.ok) { if (r.status === 413) setTooBig(true); throw new Error(String(r.status)); }
      const s = (await r.json()) as Session;
      if (!dead) setSession(s);
    }).catch(() => { if (!dead) setState('error'); });
    return () => { dead = true; };
  }, [convId, attId, mode, attempt, source?.url]); // eslint-disable-line react-hooks/exhaustive-deps

  // post the form into the iframe once the session is known
  useEffect(() => { if (session) formRef.current?.submit(); }, [session]);

  // messages from Collabora (post message API)
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow) return;
      let m: { MessageId?: string; Values?: Record<string, unknown> };
      try { m = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
      if (!m?.MessageId) return;
      if (m.MessageId === 'App_LoadingStatus') {
        if (m.Values?.Status === 'Frame_Ready') frameRef.current?.contentWindow?.postMessage(JSON.stringify({ MessageId: 'Host_PostmessageReady' }), '*');
        if (m.Values?.Status === 'Document_Loaded') setState('ready');
      } else if (m.MessageId === 'Doc_ModifiedStatus') {
        setDirty(!!m.Values?.Modified);
      } else if (m.MessageId === 'Action_Save_Resp') {
        const ok = m.Values?.success !== false;
        if (ok) { setDirty(false); setEverSaved(true); }
        saveWait.current?.(ok);
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  // Collabora unreachable (nginx 502 page in the iframe) never reports Document_Loaded
  useEffect(() => {
    if (!session || state !== 'loading') return;
    const to = window.setTimeout(() => setState(s => (s === 'loading' ? 'error' : s)), 30000);
    return () => window.clearTimeout(to);
  }, [session, state]);

  const close = useCallback(async () => {
    if (mode === 'edit' && dirty && frameRef.current?.contentWindow) {
      setSaving(true);
      await new Promise<boolean>(res => {
        const to = window.setTimeout(() => res(false), 8000);
        saveWait.current = ok => { window.clearTimeout(to); res(ok); };
        frameRef.current!.contentWindow!.postMessage(JSON.stringify({ MessageId: 'Action_Save', Values: { DontTerminateEdit: true, DontSaveIfUnmodified: true, Notify: true } }), '*');
      });
      saveWait.current = null;
      onClose(true);
      return;
    }
    onClose(everSaved);
  }, [mode, dirty, everSaved, onClose]);

  // focus the close button on open, give focus back to the card button on close
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !saving) void close(); };
    window.addEventListener('keydown', k);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', k); document.body.style.overflow = prev; };
  }, [close, saving]);

  const src = session ? `${session.action}?WOPISrc=${encodeURIComponent(session.wopiSrc)}&lang=${encodeURIComponent(locale)}` : '';
  const status = saving ? t('saving') : mode === 'view' ? t('viewOnly') : '';

  return createPortal(
    <div className="dv" role="dialog" aria-modal="true" aria-label={name}>
      <div className="dv-bar">
        <div className="dv-title" aria-live="polite"><b>{name}</b>{status && <span>{saving && <i className="dv-spin" aria-hidden="true" />}{status}</span>}</div>
        <button ref={closeRef} type="button" className="dv-x" onClick={() => void close()} disabled={saving} aria-label={t('close')} title={t('close')}>
          <svg width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </div>
      <div className="dv-main">
        {session && (
          <>
            <form ref={formRef} action={src} method="post" target={frameName} style={{ display: 'none' }}>
              <input type="hidden" name="access_token" value={session.accessToken} />
              <input type="hidden" name="access_token_ttl" value={String(session.ttl)} />
            </form>
            <iframe ref={frameRef} name={frameName} title={name} className={state === 'ready' ? 'on' : ''}
              allow="clipboard-read; clipboard-write; fullscreen" onError={() => setState('error')} />
          </>
        )}
        <div className={`dv-state${state === 'ready' ? ' off' : ''}`} aria-live="polite">
          {state === 'error' ? (
            <>
              <span>{t('noView')}</span>
              {dlErr && <span role="alert" style={{ color: 'var(--bad)', fontSize: 13 }}>{dlErr}</span>}
              {downloadUrl && <button type="button" className="dv-retry" onClick={() => { setDlErr(''); void downloadFile(downloadUrl).then(e => { if (e) setDlErr(t(e === 'denied' ? 'dlDenied' : e === 'missing' ? 'dlMissing' : 'dlFailed')); }); }}>{t('download')}</button>}
              {!tooBig && <button type="button" className="dv-retry"
                onClick={() => { setSession(null); setAttempt(a => a + 1); }}>{t('retry')}</button>}
            </>
          ) : (<><span className="dv-spin" /><span>{t('loading')}</span></>)}
        </div>
      </div>
    </div>,
    document.body,
  );
}
