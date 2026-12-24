'use client';

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { ChoiceCtx, ChoiceLiveCtx, CHOICE_EVENT } from './ChoiceList';
import { secretsApi } from '@/lib/api';

/**
 * Passwords in the chat: a ```wachtwoord block (titel:, label:, host: optional) becomes a card with a dialog.
 * The value goes to POST/PUT /conversations/:id/secrets/:label (encrypted) and never into a message.
 * Claude hears "Wachtwoord <label> opgeslagen" or "Wachtwoord <label> niet opgegeven" (metadata.choice, no bubble).
 * In cleaned-up messages the value is replaced by the marker [[secret:<label>]], rendered as SecretChip.
 * Design: DESIGNLOGBOEK.md, sectie Wachtwoordkaart.
 */

export const SECRET_MARK_RE = /\[\[secret:([a-z0-9][a-z0-9_-]{0,63})\]\]/g;
const LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface PasswordSpec { title: string; label: string; host: string }

export function parsePasswordBlock(src: string): PasswordSpec | null {
  let title = '', label = '', host = '';
  for (const raw of src.split('\n')) {
    const m = /^\s*(titel|label|host)\s*:\s*(.+?)\s*$/i.exec(raw);
    if (!m) continue;
    const k = m[1].toLowerCase();
    if (k === 'titel') title = m[2]; else if (k === 'label') label = m[2].toLowerCase(); else host = m[2];
  }
  if (!LABEL_RE.test(label)) return null;
  return { title: title || 'Wachtwoord', label, host: host.slice(0, 80) };
}

/** Something typed in the composer that looks like "wachtwoord <value>": the value needs a digit or symbol, so plain words do not trigger it. */
export function findPasswordInText(text: string): { value: string; start: number; end: number } | null {
  const re = /\b(?:wachtwoord|password|passwd|pw)\b\s*(?:[:=]|\bis\b|\bvoor\b)?\s*["']?([^\s"']{6,})/gi;
  for (const m of text.matchAll(re)) {
    const v = m[1];
    if (!/[\d\W_]/.test(v) || /^\[\[secret:/.test(v)) continue;
    const start = (m.index ?? 0) + m[0].length - v.length;
    return { value: v, start, end: start + v.length };
  }
  return null;
}

/** remark plugin: [[secret:label]] in running text becomes <span data-secret> (code and code blocks stay untouched) */
type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> };
export function remarkSecret() {
  const walk = (n: MdNode) => {
    if (!n.children) return;
    const out: MdNode[] = [];
    for (const c of n.children) {
      if (c.type === 'text' && c.value && c.value.includes('[[secret:')) {
        let last = 0;
        for (const m of c.value.matchAll(SECRET_MARK_RE)) {
          const i = m.index ?? 0;
          if (i > last) out.push({ type: 'text', value: c.value.slice(last, i) });
          out.push({ type: 'secretChip', children: [], data: { hName: 'span', hProperties: { 'data-secret': m[1] } } });
          last = i + m[0].length;
        }
        if (last < c.value.length) out.push({ type: 'text', value: c.value.slice(last) });
      } else { walk(c); out.push(c); }
    }
    n.children = out;
  };
  return (tree: MdNode) => walk(tree);
}

export const LockIcon = ({ check, open }: { check?: boolean; open?: boolean }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2.5" /><path d={open ? 'M8 11V8a4 4 0 0 1 7.5-2' : 'M8 11V8a4 4 0 0 1 8 0v3'} />{check && <path className="pw-c" d="M9.5 15.5l1.8 1.8 3.4-3.6" />}</svg>
);
export const ShieldIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" /></svg>;
export const EyeIcon = ({ off }: { off?: boolean }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />{off && <path d="M4 4l16 16" />}</svg>;

export const CopyIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></svg>;

export const REVEAL_MS = 30000;
const OUT_MS = 140;
const reduced = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Show / copy a stored password (owner only). The value lives only in this hook's state while shown:
 * it closes after 30 s, on tab switch, on unmount, and is dropped right after copying without showing.
 */
export function useReveal(convId: string | undefined, label: string) {
  const [value, setValue] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState(false);
  const [stamp, setStamp] = useState(0); // restarts the countdown bar
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const valueRef = useRef<string | null>(null);

  const hide = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (valueRef.current === null) return;
    setClosing(true);
    if (outTimer.current) clearTimeout(outTimer.current);
    outTimer.current = setTimeout(() => { valueRef.current = null; setValue(null); setClosing(false); }, reduced() ? 0 : OUT_MS);
  }, []);
  const open = useCallback((v: string) => {
    if (outTimer.current) clearTimeout(outTimer.current);
    valueRef.current = v; setValue(v); setClosing(false); setStamp((n) => n + 1);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(hide, REVEAL_MS);
  }, [hide]);

  useEffect(() => {
    if (value === null) return;
    const v = () => { if (document.hidden) hide(); };
    document.addEventListener('visibilitychange', v);
    return () => document.removeEventListener('visibilitychange', v);
  }, [value, hide]);
  useEffect(() => () => { for (const t of [timer, outTimer, copyTimer]) if (t.current) clearTimeout(t.current); valueRef.current = null; }, []);

  async function fetchValue(): Promise<string | null> {
    if (!convId || busy) return null;
    setBusy(true); setErr('');
    try { return (await secretsApi.reveal(convId, label)).value; }
    catch (e) { setErr((e as { status?: number }).status === 429 ? 'Even wachten, te vaak opgevraagd. Probeer het zo opnieuw.' : 'Ophalen mislukt. Probeer opnieuw.'); return null; }
    finally { setBusy(false); }
  }
  const toggle = async () => {
    if (valueRef.current !== null && !closing) { hide(); return; }
    const v = await fetchValue();
    if (v !== null) open(v);
  };
  const copy = async () => {
    let v: string | null = valueRef.current;
    const wasOpen = v !== null;
    if (v === null) v = await fetchValue();
    if (v === null) return;
    try {
      await navigator.clipboard.writeText(v);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      if (!wasOpen) open(v); // clipboard blocked: show it so the user can select it
      setErr('Kopiëren lukte niet, selecteer en kopieer zelf.');
    }
    v = null;
  };
  return { value, shown: value !== null && !closing, closing, busy, err, copied, stamp, toggle, copy, hide };
}

export function CopyLabel({ copied }: { copied: boolean }) {
  return <>{copied ? <LockIcon check /> : <CopyIcon />}<span className="pw-lbl" data-w="kopieer">{copied ? 'Gekopieerd' : 'Kopiëren'}</span></>;
}

// which labels of this conversation the viewer may reveal (the list is 404 for non-owners); shared per conversation, short-lived
const labelCache = new Map<string, { at: number; p: Promise<Set<string>> }>();
export const SECRETS_EVENT = 'cc:secrets-changed';
export function forgetSecretLabels(convId?: string) { if (convId) labelCache.delete(convId); }
function ownedLabels(convId: string): Promise<Set<string>> {
  const c = labelCache.get(convId);
  if (c && Date.now() - c.at < 15000) return c.p;
  const p = secretsApi.list(convId).then((r) => new Set(r.secrets.map((x) => x.label))).catch(() => new Set<string>());
  labelCache.set(convId, { at: Date.now(), p });
  return p;
}

/** Marker in a cleaned-up message. Always six dots: the length reveals nothing. The owner gets a popover with Tonen and Kopiëren. */
export function SecretChip({ label }: { label?: string }) {
  const ctx = useContext(ChoiceCtx);
  const convId = ctx?.messages[0]?.conversation_id;
  const [mine, setMine] = useState(false);
  useEffect(() => {
    if (!convId || !label) return;
    let stop = false;
    void ownedLabels(convId).then((s) => { if (!stop) setMine(s.has(label)); });
    return () => { stop = true; };
  }, [convId, label]);
  if (!mine || !convId || !label) return <span className="pw-chip" tabIndex={0} role="img" aria-label="Wachtwoord verborgen" title="Wachtwoord verborgen"><LockIcon />••••••</span>;
  return <OwnChip convId={convId} label={label} />;
}

function OwnChip({ convId, label }: { convId: string; label: string }) {
  const r = useReveal(convId, label);
  const [pop, setPop] = useState(false);
  const [out, setOut] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const outT = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { hide } = r;

  const close = useCallback((refocus: boolean) => {
    hide();
    setOut(true);
    if (outT.current) clearTimeout(outT.current);
    outT.current = setTimeout(() => { setPop(false); setOut(false); if (refocus) btn.current?.focus({ preventScroll: true }); }, reduced() ? 0 : 120);
  }, [hide]);
  useEffect(() => () => { if (outT.current) clearTimeout(outT.current); }, []);
  // the value closing by itself (30 s, tab switch) also closes the popover
  const wasShown = useRef(false);
  useEffect(() => {
    if (r.value !== null) wasShown.current = true;
    else if (wasShown.current && pop && !out) { wasShown.current = false; close(false); }
  }, [r.value, pop, out, close]);

  useEffect(() => {
    if (!pop) return;
    const down = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) close(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(true); } };
    const away = () => close(false);
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    window.addEventListener('scroll', away, true);
    window.addEventListener('resize', away);
    box.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); window.removeEventListener('scroll', away, true); window.removeEventListener('resize', away); };
  }, [pop, close]);

  function toggle() {
    if (pop) { close(false); return; }
    const b = btn.current!.getBoundingClientRect();
    const w = Math.min(300, window.innerWidth - 32);
    setPos({ top: b.bottom + 6, left: Math.max(16, Math.min(b.left, window.innerWidth - w - 16)) });
    setOut(false); setPop(true);
  }
  const status = r.shown ? 'Wachtwoord getoond, verbergt over 30 seconden' : r.copied ? 'Gekopieerd' : '';
  return (
    <>
      <button ref={btn} type="button" className="pw-chip pw-chip-own" aria-haspopup="dialog" aria-expanded={pop} aria-label="Wachtwoord verborgen, tonen of kopiëren" onClick={toggle}><LockIcon open={r.shown} />{r.shown ? 'getoond' : '••••••'}</button>
      <span className="sr-only" role="status" aria-live="polite">{status}</span>
      {pop && createPortal(
        <div ref={box} className={clsx('pw-pop', out && 'pw-pop-out')} role="dialog" aria-label="Wachtwoord" style={{ top: pos.top, left: pos.left }}>
          <div className={clsx('pw-pv', r.shown && 'pw-pv-on')} tabIndex={r.value !== null ? 0 : -1} aria-hidden={r.value === null}>
            {r.value !== null ? <span className="pw-val-t" data-out={r.closing || undefined}>{r.value}</span> : '••••••'}
          </div>
          <div className="pw-pbtns">
            <button type="button" className="pw-btn pw-t-btn" aria-pressed={r.shown} aria-busy={r.busy} onClick={() => void r.toggle()}><EyeIcon off={r.shown} /><span className="pw-lbl" data-w="tonen">{r.shown ? 'Verbergen' : 'Tonen'}</span></button>
            <button type="button" className="pw-btn pw-t-btn" aria-busy={r.busy} onClick={() => void r.copy()}><CopyLabel copied={r.copied} /></button>
          </div>
          {r.err && <div className="pw-err" role="alert">{r.err}</div>}
          {r.shown && <div key={r.stamp} className="pw-bar" aria-hidden="true" />}
        </div>, document.body)}
    </>
  );
}

function useSecure(): boolean {
  const [ok] = useState(() => typeof CSS !== 'undefined' && CSS.supports?.('-webkit-text-security', 'disc'));
  return ok;
}

export function PasswordDialog({ title, host, heading, initial = '', onSave, onDone, onCancel }: {
  title: string; host?: string; heading?: string; initial?: string;
  onSave: (value: string) => Promise<void>; onDone: () => void; onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [closing, setClosing] = useState(false);
  const secure = useSecure();
  const [armed, setArmed] = useState(secure); // fallback: readOnly until the first focus (against password-manager autofill)
  const input = useRef<HTMLInputElement>(null);
  const dlg = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(typeof document !== 'undefined' ? document.activeElement : null);
  const name = useMemo(() => 'f' + Math.random().toString(36).slice(2, 10), []);
  const done = useRef(false);

  const close = useCallback((after: () => void) => {
    if (done.current) return;
    done.current = true;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setClosing(true);
    setTimeout(() => { after(); (opener.current as HTMLElement | null)?.focus?.({ preventScroll: true }); }, reduced ? 0 : 140);
  }, []);
  const cancel = useCallback(() => { setValue(''); close(onCancel); }, [close, onCancel]);

  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  // showing the value ends after 10 s and when the tab is left
  useEffect(() => {
    if (!shown) return;
    const t = setTimeout(() => setShown(false), 10000);
    const v = () => { if (document.hidden) setShown(false); };
    document.addEventListener('visibilitychange', v);
    return () => { clearTimeout(t); document.removeEventListener('visibilitychange', v); };
  }, [shown]);
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  async function save() {
    if (!value || busy) return;
    setBusy(true); setErr('');
    try { await onSave(value); setValue(''); close(onDone); }
    catch (e) { setErr((e as Error).message || 'Opslaan is niet gelukt. Probeer het opnieuw.'); setBusy(false); }
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!busy) cancel(); return; }
    if (e.key === 'Enter' && e.target === input.current) { e.preventDefault(); void save(); return; }
    if (e.key === 'Tab') { // focus trap
      const els = Array.from(dlg.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])') ?? []);
      if (!els.length) return;
      const first = els[0], last = els[els.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }

  const empty = !value;
  return createPortal(
    <div className={clsx('pw-scrim', closing && 'pw-out')} onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) cancel(); }} onKeyDown={onKey}>
      <div ref={dlg} className="pw-dlg" role="dialog" aria-modal="true" aria-labelledby="pw-dt">
        <div className="pw-grab" aria-hidden="true" />
        <div className="pw-hd">
          <div className="pw-tile"><LockIcon /></div>
          <div><h2 id="pw-dt">{heading ?? title}</h2>{(heading || host) && <div className="pw-sub">{heading && <span>{title}</span>}{host && <span className="pw-host">{host}</span>}</div>}</div>
        </div>
        <label className="pw-fl" htmlFor="pw-in">Wachtwoord</label>
        <div className="pw-fld">
          <input id="pw-in" ref={input} name={name} value={value} onChange={(e) => { setValue(e.target.value); if (err) setErr(''); }}
            type={secure || shown ? 'text' : 'password'} className={clsx(secure && !shown && 'pw-mask')}
            autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} readOnly={!armed} onFocus={() => setArmed(true)}
            data-1p-ignore="true" data-lpignore="true" data-bwignore="true" data-form-type="other"
            aria-invalid={!!err} aria-describedby={err ? 'pw-err' : undefined} />
          <button type="button" className="pw-eye" aria-pressed={shown} aria-label={shown ? 'Wachtwoord verbergen' : 'Wachtwoord tonen'} onClick={() => { setShown((s) => !s); input.current?.focus({ preventScroll: true }); }}><EyeIcon off={shown} /></button>
        </div>
        {err && <div id="pw-err" className="pw-err" role="alert">{err}</div>}
        <div className="pw-note"><ShieldIcon /><span>Versleuteld bewaard bij dit gesprek en gewist als je het gesprek verwijdert. Het komt niet in de chat te staan.</span></div>
        <div className="pw-row">
          <button type="button" className="pw-btn pw-q" onClick={cancel} disabled={busy}>Annuleren</button>
          <button type="button" className="pw-btn" onClick={() => void save()} aria-disabled={empty || busy} data-busy={busy || undefined}>{busy && <span className="pw-spin" aria-hidden="true" />}Opslaan</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

type PwState = 'laden' | 'wacht' | 'opgeslagen' | 'vergeten' | 'niet';

export default function PasswordCard({ src }: { src: string }) {
  const ctx = useContext(ChoiceCtx);
  const live = useContext(ChoiceLiveCtx);
  const open = live !== null && (live.match(/^\s*```/gm) ?? []).length % 2 === 1
    && live.slice(live.lastIndexOf('```wachtwoord') + 13).trim() === src.trim();
  const spec = useMemo(() => (open ? null : parsePasswordBlock(src)), [src, open]);
  const convId = ctx?.messages[0]?.conversation_id;
  const label = spec?.label ?? '';

  // what the thread already says about this label (reload): answered "opgeslagen" / "niet opgegeven"
  const said = useMemo(() => {
    let s: 'opgeslagen' | 'niet' | null = null;
    for (const m of ctx?.messages ?? []) {
      if (m.role !== 'user' || typeof m.content !== 'string') continue;
      if (m.content === `Wachtwoord ${label} opgeslagen`) s = 'opgeslagen';
      else if (m.content === `Wachtwoord ${label} niet opgegeven`) s = 'niet';
    }
    return s;
  }, [ctx?.messages, label]);

  const [state, setState] = useState<PwState>('laden');
  const [dlg, setDlg] = useState<null | 'new' | 'replace'>(null);
  const [conf, setConf] = useState(false);
  const [updated, setUpdated] = useState(false);
  const [mask, setMask] = useState(8);
  const first = useRef(true);
  const confTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const updTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const rv = useReveal(convId, label);

  useEffect(() => {
    if (!convId || !label) return;
    let stop = false;
    secretsApi.get(convId, label).then((r) => {
      if (stop) return;
      setState(r.status === 'opgeslagen' ? 'opgeslagen' : said === 'opgeslagen' ? 'vergeten' : said === 'niet' ? 'niet' : 'wacht');
    }).catch(() => { if (!stop) setState(said === 'niet' ? 'niet' : 'wacht'); });
    return () => { stop = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId, label]);
  useEffect(() => () => { if (confTimer.current) clearTimeout(confTimer.current); if (updTimer.current) clearTimeout(updTimer.current); }, []);
  useEffect(() => { if (state !== 'laden') first.current = false; }, [state]);

  if (!spec) return <pre className="!mt-2 !mb-2"><code>{src}</code></pre>;
  if (!convId || state === 'laden') return <div className="pw pw-wait" aria-busy="true"><div className="pw-tile"><LockIcon /></div><div className="pw-tx"><div className="pw-t">{spec.title}</div></div></div>;

  const say = (text: string) => window.dispatchEvent(new CustomEvent(CHOICE_EVENT, { detail: { text, choice: true } }));
  const wasWaiting = state !== 'opgeslagen';

  async function save(v: string) {
    await secretsApi.put(convId!, spec!.label, v);
    forgetSecretLabels(convId); window.dispatchEvent(new Event(SECRETS_EVENT)); rv.hide();
    setMask(8);
    if (wasWaiting) { setState('opgeslagen'); say(`Wachtwoord ${spec!.label} opgeslagen`); }
    else {
      setMask(10);
      setUpdated(true);
      if (updTimer.current) clearTimeout(updTimer.current);
      updTimer.current = setTimeout(() => setUpdated(false), 3000);
    }
  }
  function cancelDlg() {
    setDlg(null);
    if (state === 'wacht') { setState('niet'); say(`Wachtwoord ${spec!.label} niet opgegeven`); }
  }
  async function forget() {
    try { await secretsApi.remove(convId!, spec!.label); } catch { /* keep the state: it is still saved */ return; }
    forgetSecretLabels(convId); window.dispatchEvent(new Event(SECRETS_EVENT)); rv.hide();
    setConf(false); setState('vergeten');
  }
  function askForget() {
    setConf(true);
    if (confTimer.current) clearTimeout(confTimer.current);
    confTimer.current = setTimeout(() => setConf(false), 5000);
  }

  const ok = state === 'opgeslagen';
  const gone = state === 'vergeten' || state === 'niet';
  const sub = ok ? (updated ? 'Bijgewerkt' : 'Opgeslagen') : state === 'vergeten' ? 'Vergeten. Claude heeft het niet meer.' : state === 'niet' ? 'Niet opgegeven' : 'Wachtwoord nodig';
  const cardClick = state === 'wacht' ? () => setDlg('new') : undefined;

  return (
    <>
      <div ref={cardRef} className={clsx('pw kz-in', ok && 'pw-ok', ok && updated && 'pw-rep', gone && 'pw-gone', ok && conf && 'pw-conf', ok && !first.current && 'pw-anim')}
        {...(state === 'wacht'
          ? { role: 'button', tabIndex: 0, 'aria-label': `Wachtwoord invullen: ${spec.title}`, onClick: cardClick, onKeyDown: (e: React.KeyboardEvent) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setDlg('new'); } } }
          : { role: 'group', 'aria-label': `Wachtwoord: ${spec.title}` })}>
        <div className="pw-tile"><LockIcon check={ok} open={state === 'vergeten'} /></div>
        <div className="pw-tx">
          {ok && conf ? (<><div className="pw-t">Wachtwoord vergeten?</div><div className="pw-s">Claude kan het daarna niet meer gebruiken.</div></>) : (
            <><div className="pw-t">{spec.title}</div>
              <div className="pw-s" role="status" aria-live="polite"><span>{sub}</span>{ok && rv.value === null && <span className="pw-dots" aria-hidden="true">{'•'.repeat(mask)}</span>}{spec.host && state === 'wacht' && <span className="pw-host">{spec.host}</span>}</div>{ok && rv.value !== null && <div className="pw-val" data-out={rv.closing || undefined} tabIndex={0}>{rv.value}</div>}</>
          )}
        </div>
        {state === 'wacht' && <button type="button" className="pw-btn pw-p" onClick={(e) => { e.stopPropagation(); setDlg('new'); }}>Invullen</button>}
        {gone && <button type="button" className="pw-btn pw-q pw-p" onClick={() => setDlg('new')}>{state === 'vergeten' ? 'Opnieuw invullen' : 'Invullen'}</button>}
        {ok && !conf && <div className="pw-acts"><button type="button" className="pw-btn pw-prim" onClick={() => setDlg('replace')}>Vervangen</button><button type="button" className="pw-btn pw-sec" onClick={askForget}>Vergeten</button><button type="button" className="pw-btn pw-ter pw-rv" aria-pressed={rv.shown} aria-busy={rv.busy} onClick={() => void rv.toggle()}><EyeIcon off={rv.shown} /><span className="pw-lbl" data-w="tonen">{rv.shown ? 'Verbergen' : 'Tonen'}</span></button><button type="button" className="pw-btn pw-ter pw-rv" aria-busy={rv.busy} onClick={() => void rv.copy()}><CopyLabel copied={rv.copied} /></button></div>}
        {ok && conf && <div className="pw-acts"><button type="button" className="pw-btn pw-t-btn" onClick={() => setConf(false)}>Annuleren</button><button type="button" className="pw-btn pw-t-btn pw-bad" onClick={() => void forget()}>Vergeten</button></div>}
        {ok && rv.err && <div className="pw-err pw-err-card" role="alert">{rv.err}</div>}
        {ok && <span className="sr-only" role="status" aria-live="polite">{rv.shown ? 'Wachtwoord getoond, verbergt over 30 seconden' : rv.copied ? 'Gekopieerd' : ''}</span>}
        {ok && rv.shown && <div key={rv.stamp} className="pw-bar" aria-hidden="true" />}
      </div>
      {dlg && <PasswordDialog title={spec.title} host={spec.host} heading={dlg === 'replace' ? 'Wachtwoord vervangen' : undefined} onSave={save} onDone={() => setDlg(null)} onCancel={cancelDlg} />}
    </>
  );
}
