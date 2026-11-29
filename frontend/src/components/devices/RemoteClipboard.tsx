'use client';

/**
 * Klembord panel of the remote desktop: Plakken | Typen, plus what the device copied last.
 * Desktop: popover under the toolbar; phone: bottom sheet. Text only, max 100 KB, never stored here.
 */
import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { ghost, primary } from './shared';
import { Icon } from './ui';

export const CLIP_MAX = 100 * 1024;

export type ClipSend = (mode: 'paste' | 'type', text: string, opts: { delay: number; enter: boolean }) => void;

export function ClipboardPanel({ title, secure, remote, sync, onSync, sheet, onClose, onSend, onCopyRemote }: {
  title: string; secure: boolean; remote: string; sync: boolean; onSync: (v: boolean) => void; sheet: boolean;
  onClose: () => void; onSend: ClipSend; onCopyRemote: () => void;
}) {
  const [mode, setMode] = useState<'paste' | 'type'>(secure ? 'type' : 'paste');
  const [text, setText] = useState('');
  const [show, setShow] = useState(false);
  const [slow, setSlow] = useState(false);
  const [enter, setEnter] = useState(false);
  const [closing, setClosing] = useState(false);
  const [err, setErr] = useState('');
  const ta = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { if (secure) setMode('type'); }, [secure]);
  const close = () => { setClosing(true); setTimeout(onClose, 160); };
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  });
  useEffect(() => { ta.current?.focus({ preventScroll: true }); }, [mode]);

  const tooBig = new Blob([text]).size > CLIP_MAX;
  const readLocal = async () => {
    setErr('');
    try { setText((await navigator.clipboard.readText()).slice(0, CLIP_MAX)); }
    catch { setErr('Plakken uit je klembord is niet toegestaan. Plak de tekst hieronder zelf.'); }
  };
  const submit = () => {
    if (!text || tooBig) return;
    onSend(mode, text, { delay: slow ? 50 : 8, enter });
    setText('');
    close();
  };
  const maskedStyle = mode === 'type' && !show ? ({ WebkitTextSecurity: 'disc' } as React.CSSProperties) : undefined;

  const body = (
    <div className={clsx('rd-clip', sheet && 'sheet')} data-closing={closing || undefined} data-rd-toolbar role="dialog" aria-label="Klembord">
      {sheet && <span className="rd-clip-handle" aria-hidden />}
      <div className="flex items-center gap-2 mb-2.5">
        <p className="text-sm font-semibold text-(--text) flex-1 truncate">Klembord</p>
        <div className={clsx('rd-seg', mode === 'type' && 'bed')} role="group" aria-label="Soort">
          <span className="rd-seg-thumb" aria-hidden />
          <button aria-pressed={mode === 'paste'} disabled={secure} onClick={() => setMode('paste')}>Plakken</button>
          <button aria-pressed={mode === 'type'} onClick={() => setMode('type')}>Typen</button>
        </div>
      </div>
      {secure && <p className="text-xs mb-2 rd-clip-warn">Plakken werkt niet op dit scherm, daarom typen.</p>}
      {mode === 'paste' && (
        <button className={clsx(ghost, 'w-full mb-2 !h-11 sm:!h-9')} onClick={() => void readLocal()}><Icon name="clipboard" className="w-4 h-4" /> Plak van mijn klembord</button>
      )}
      <div className="relative">
        <textarea ref={ta} value={text} onChange={(e) => setText(e.target.value.slice(0, CLIP_MAX * 2))} rows={3} style={maskedStyle}
          placeholder={mode === 'paste' ? `Tekst om op ${title} te plakken` : 'Tekst of wachtwoord om te typen'}
          autoCapitalize="off" autoCorrect="off" spellCheck={false}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }}
          className="w-full rounded-lg border border-(--border) bg-(--bg) px-2 py-1.5 pr-9 text-base sm:text-sm text-(--text) outline-none font-mono resize-none" />
        {mode === 'type' && (
          <button className="absolute right-1 top-1 w-8 h-8 inline-flex items-center justify-center rounded-md text-(--muted)" onClick={() => setShow((s) => !s)}
            title={show ? 'Verberg tekst' : 'Toon tekst'} aria-label={show ? 'Verberg tekst' : 'Toon tekst'}><Icon name="eye" className="w-4 h-4" /></button>
        )}
      </div>
      <p className={clsx('text-[11px] mt-1 tabular-nums', tooBig ? 'text-(--bad)' : 'text-(--muted)')}>{tooBig ? 'Te lang, maximaal 100 KB' : `${text.length} tekens`}{err && <span className="block text-(--bad)">{err}</span>}</p>
      {mode === 'type' && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mt-2 text-[13px] text-(--text)">
          <label className="inline-flex items-center gap-2 min-h-8">Snelheid
            <span className={clsx('rd-seg', slow && 'bed')} role="group" aria-label="Snelheid"><span className="rd-seg-thumb" aria-hidden />
              <button aria-pressed={!slow} onClick={() => setSlow(false)}>Normaal</button><button aria-pressed={slow} onClick={() => setSlow(true)}>Langzaam</button></span>
          </label>
          <label className="inline-flex items-center gap-2 min-h-8"><input type="checkbox" checked={enter} onChange={(e) => setEnter(e.target.checked)} /> Enter na afloop</label>
        </div>
      )}
      <div className="flex justify-end gap-2 mt-3">
        <button className={ghost} onClick={close}>Annuleren</button>
        <button className={primary} disabled={!text || tooBig} onClick={submit}>{mode === 'paste' ? 'Plakken' : 'Typen'}</button>
      </div>

      <div className="rd-clip-from">
        <div className="flex items-center gap-2">
          <p className="text-xs font-semibold text-(--text) flex-1 truncate">Van {title}</p>
          <span className="text-[12px] text-(--muted)">Synchroniseren</span>
          <button type="button" role="switch" aria-checked={sync} aria-label="Klembord synchroniseren" className="ll-switch" onClick={() => onSync(!sync)} />
        </div>
        {remote
          ? <><p className="rd-clip-remote">{remote}</p><button className={clsx(ghost, 'mt-2 !h-9')} onClick={onCopyRemote}>Kopieer naar mijn klembord</button></>
          : <p className="text-xs text-(--muted) mt-1.5">Kopieer iets op de pc, het verschijnt hier.</p>}
      </div>
    </div>
  );

  return sheet ? (
    <div className="rd-clip-back" data-closing={closing || undefined} data-rd-toolbar onPointerDown={(e) => { if (e.target === e.currentTarget) close(); }}>{body}</div>
  ) : (
    <>
      <div className="fixed inset-0 z-10" data-rd-toolbar onPointerDown={close} />
      <div className="rd-clip-pop" data-rd-toolbar>{body}</div>
    </>
  );
}

/** Toast chip at the bottom: clipboard received or a screen fell away. */
export function ClipToast({ text, action, onAction, onGone }: { text: string; action?: string; onAction?: () => void; onGone: () => void }) {
  const [out, setOut] = useState(false);
  useEffect(() => {
    const a = setTimeout(() => setOut(true), 5800), b = setTimeout(onGone, 6000);
    return () => { clearTimeout(a); clearTimeout(b); };
  }, [onGone]);
  return (
    <div className="rd-toast" data-out={out || undefined} data-rd-toolbar role="status">
      <span className="truncate">{text}</span>
      {action && <button onClick={() => { onAction?.(); onGone(); }}>{action}</button>}
    </div>
  );
}
