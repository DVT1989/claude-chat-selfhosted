'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { secretsApi } from '@/lib/api';
import { useReveal, EyeIcon, CopyLabel, SECRETS_EVENT } from './PasswordCard';

type Item = { label: string; status: string; updated_at: string };
const reduced = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const KeyIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="8" cy="15" r="4" /><path d="M10.8 12.2L20 3M16 7l3 3M14 9l2 2" />
  </svg>
);

function fmt(d: string) {
  try { return new Date(d).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
}

/** One stored password. The value lives only in useReveal's state (30 s, tab switch, unmount wipe it). */
function Row({ convId, item }: { convId: string; item: Item }) {
  const r = useReveal(convId, item.label);
  return (
    <div className="pw-srow">
      <div className="pw-shead">
        <span className="pw-slabel">{item.label}</span>
        <span className="pw-smeta">{item.status === 'opgeslagen' ? 'Opgeslagen' : item.status} · {fmt(item.updated_at)}</span>
      </div>
      <div className={clsx('pw-pv', r.shown && 'pw-pv-on')} tabIndex={r.value !== null ? 0 : -1} aria-hidden={r.value === null}>
        {r.value !== null ? <span className="pw-val-t" data-out={r.closing || undefined}>{r.value}</span> : '••••••'}
      </div>
      <div className="pw-pbtns">
        <button type="button" className="pw-btn pw-t-btn" aria-pressed={r.shown} aria-busy={r.busy} onClick={() => void r.toggle()}><EyeIcon off={r.shown} /><span className="pw-lbl" data-w="tonen">{r.shown ? 'Verbergen' : 'Tonen'}</span></button>
        <button type="button" className="pw-btn pw-t-btn" aria-busy={r.busy} onClick={() => void r.copy()}><CopyLabel copied={r.copied} /></button>
      </div>
      {r.err && <div className="pw-err" role="alert">{r.err}</div>}
      {r.shown && <div key={r.stamp} className="pw-bar" aria-hidden="true" />}
    </div>
  );
}

/** Chat header key: the stored passwords of this conversation only (owner; hidden when there are none). */
export default function SecretsButton({ conversationId, streaming }: { conversationId: string; streaming: boolean }) {
  const [items, setItems] = useState<Item[]>([]);
  const [pop, setPop] = useState(false);
  const [out, setOut] = useState(false);
  const [pos, setPos] = useState({ top: 0, right: 16 });
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const outT = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(() => {
    secretsApi.list(conversationId).then((r) => setItems(r.secrets)).catch(() => setItems([]));
  }, [conversationId]);
  useEffect(() => { setItems([]); setPop(false); load(); }, [conversationId, load]);
  useEffect(() => { if (!streaming) load(); }, [streaming, load]);
  useEffect(() => {
    window.addEventListener(SECRETS_EVENT, load);
    return () => window.removeEventListener(SECRETS_EVENT, load);
  }, [load]);
  useEffect(() => () => { if (outT.current) clearTimeout(outT.current); }, []);

  const close = useCallback((refocus: boolean) => {
    setOut(true);
    if (outT.current) clearTimeout(outT.current);
    outT.current = setTimeout(() => { setPop(false); setOut(false); if (refocus) btn.current?.focus({ preventScroll: true }); }, reduced() ? 0 : 120);
  }, []);

  useEffect(() => {
    if (!pop) return;
    const down = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) close(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(true); } };
    const away = () => close(false);
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', away);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); window.removeEventListener('resize', away); };
  }, [pop, close]);

  function toggle() {
    if (pop) { close(false); return; }
    const b = btn.current!.getBoundingClientRect();
    setPos({ top: b.bottom + 6, right: Math.max(16, window.innerWidth - b.right) });
    load(); setOut(false); setPop(true);
  }

  if (!items.length) return null;
  return (
    <>
      <button ref={btn} type="button" className="cp-hbtn" onClick={toggle} aria-haspopup="dialog" aria-expanded={pop}
        title="Wachtwoorden van dit gesprek" aria-label="Wachtwoorden van dit gesprek"><KeyIcon /></button>
      {pop && createPortal(
        <div ref={box} className={clsx('pw-pop pw-spop', out && 'pw-pop-out')} role="dialog" aria-label="Wachtwoorden van dit gesprek" style={{ top: pos.top, right: pos.right }}>
          <div className="pw-sttl">Wachtwoorden van dit gesprek</div>
          {items.map((it) => <Row key={it.label} convId={conversationId} item={it} />)}
          <div className="pw-sfoot">Versleuteld bewaard bij dit gesprek en gewist als je het gesprek verwijdert.</div>
        </div>, document.body)}
    </>
  );
}
