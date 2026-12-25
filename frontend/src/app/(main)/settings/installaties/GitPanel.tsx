'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

type Refused = { path: string; reason: string };
type GitStatus = {
  branch: string; remote: string; ahead: number | null; behind: number | null;
  last: { hash: string; full: string; title: string; date: string } | null;
  changed: number; files: string[]; more: number; refused: Refused[];
};

const API = '/api/admin/git';
async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(API + path, {
    method, credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw Object.assign(new Error((data as { error?: string }).error ?? `Fout ${res.status}`), { data });
  return data;
}

const ico = {
  branch: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  check: 'M5 12l5 5L20 7',
  warn: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  spin: 'M21 12a9 9 0 1 1-6.2-8.6',
};
function Ico({ d, className = '', sw }: { d: string; className?: string; sw?: number }) {
  return <svg className={`in-ico ${className}`} viewBox="0 0 24 24" aria-hidden strokeWidth={sw}><path d={d} /></svg>;
}

function when(d: string): string {
  const dt = new Date(d);
  const t = dt.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
  const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(dt).setHours(0, 0, 0, 0)) / 86400000);
  if (days === 0) return `vandaag ${t}`;
  if (days === 1) return `gisteren ${t}`;
  return dt.toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function Fold({ open, children }: { open: boolean; children: React.ReactNode }) {
  return <div className={`in-fold ${open ? 'open' : ''}`} aria-hidden={!open}><div>{children}</div></div>;
}

function FileList({ files, more, label }: { files: string[]; more: number; label: string }) {
  return (
    <ul className={`gt-files ${files.length > 6 ? 'gt-scroll' : ''}`} aria-label={label}>
      {files.slice(0, 50).map((f) => { const i = f.lastIndexOf('/'); return <li key={f} title={f}><b>{f.slice(i + 1)}</b>{i > 0 && <span>{f.slice(0, i)}</span>}</li>; })}
      {(files.length > 50 || more > 0) && <li className="gt-more">+ {Math.max(0, files.length - 50) + more} meer</li>}
    </ul>
  );
}

export default function GitPanel({ say }: { say: (t: string, bad?: boolean) => void }) {
  const [st, setSt] = useState<GitStatus | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [busy, setBusy] = useState<'push' | 'commit' | null>(null);
  const [pushErr, setPushErr] = useState('');
  const [open, setOpen] = useState(false);
  const [dlg, setDlg] = useState(false);
  const [closing, setClosing] = useState(false);
  const [lastPushErr, setLastPushErr] = useState('');
  const openerRef = useRef<HTMLButtonElement>(null);
  const dlgRef = useRef<HTMLDivElement>(null);
  const [msg, setMsg] = useState('');
  const [cErr, setCErr] = useState('');
  const [refused, setRefused] = useState<Refused[]>([]);
  const [mounted, setMounted] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => setMounted(true), []);

  const load = useCallback(async () => {
    try { setSt(await api<GitStatus>('/status')); setLoadErr(''); }
    catch (e) { setLoadErr((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const closeDlg = useCallback(() => {
    setClosing(true);
    setTimeout(() => { setDlg(false); setClosing(false); openerRef.current?.focus(); }, 140);
  }, []);
  useEffect(() => {
    if (!dlg) return;
    if (!window.matchMedia('(pointer: coarse)').matches) setTimeout(() => inputRef.current?.focus(), 60);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && busy !== 'commit') { closeDlg(); return; }
      if (e.key !== 'Tab' || !dlgRef.current) return;
      const f = Array.from(dlgRef.current.querySelectorAll<HTMLElement>('input,button,[tabindex]:not([tabindex="-1"])')).filter((x) => !(x as HTMLButtonElement).disabled);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [dlg, busy, closeDlg]);

  async function push() {
    setBusy('push'); setPushErr('');
    try { const r = await api<{ message: string }>('/push', 'POST', {}); say(r.message); await load(); }
    catch (e) { setPushErr((e as Error).message); setLastPushErr((e as Error).message); }
    finally { setBusy(null); }
  }

  function openCommit() {
    setCErr(''); setRefused(st?.refused ?? []); setDlg(true);
  }
  async function commit() {
    if (!st) return;
    setBusy('commit'); setCErr('');
    try {
      const r = await api<{ hash: string }>('/commit', 'POST', { message: msg.trim(), files: st.files });
      setMsg(''); closeDlg(); say(`Gecommit: ${r.hash}`); await load();
    } catch (e) {
      const d = (e as { data?: { refused?: Refused[] } }).data;
      if (d?.refused) setRefused(d.refused);
      setCErr((e as Error).message);
    } finally { setBusy(null); }
  }

  const ahead = st?.ahead ?? 0;
  const blocked = (st?.refused.length ?? 0) > 0 || refused.length > 0;
  const clean = !!st && st.changed === 0;
  const refusedSet = new Set((st?.refused ?? []).map((r) => r.path));
  const okFiles = (st?.files ?? []).filter((f) => !refusedSet.has(f));

  return (
    <div className="pf-sec">
      <h2>Git</h2>
      <div className="pf-card gt-card" aria-busy={!st && !loadErr}>
        {!st && !loadErr && (
          <div className="gt-load" aria-label="Laden">
            <div className="in-sk" style={{ width: 120 }} /><div className="in-sk" style={{ width: '100%' }} />
            <div style={{ display: 'flex', gap: 8 }}><div className="in-sk" style={{ height: 40, flex: 1 }} /><div className="in-sk" style={{ height: 40, flex: 1 }} /></div>
          </div>
        )}
        {loadErr && (
          <div className="in-err" role="alert" style={{ margin: 0 }}>
            Git-status ophalen mislukt: {loadErr}{' '}
            <button type="button" className="pf-btn link" onClick={() => void load()}>Opnieuw</button>
          </div>
        )}
        {st && (<>
          <div className="gt-top">
            <span className="in-tile a"><Ico d={ico.branch} className="!w-5 !h-5" /></span>
            <b className="gt-br">{st.branch}</b>
            <span className="in-st new" style={{ ['--x' as string]: 0 }}>{st.remote}</span>
            <span className="gt-ahead" aria-live="polite">
              {st.ahead === null ? <span className="gt-mut">Remote onbekend</span>
                : ahead === 0 ? <span className="gt-ok"><Ico d={ico.check} sw={3} className="!w-[14px] !h-[14px]" />Alles gepusht</span>
                : <span className="gt-pill">{ahead} {ahead === 1 ? 'commit' : 'commits'} voor</span>}
            </span>
          </div>
          {!!st.behind && <p className="gt-warn"><Ico d={ico.warn} className="!w-4 !h-4" />Remote heeft {st.behind} {st.behind === 1 ? 'commit' : 'commits'} die hier ontbreken: pushen lukt alleen als fast-forward.</p>}
          {st.last && (
            <div className="gt-last">
              <code>{st.last.hash}</code><span className="gt-title" title={st.last.title}>{st.last.title}</span>
              <time dateTime={st.last.date} title={new Date(st.last.date).toLocaleString('nl-NL')}>{when(st.last.date)}</time>
            </div>
          )}
          <div>
          <button type="button" className="gt-fold" aria-expanded={open} disabled={clean} onClick={() => setOpen((v) => !v)}>
            <span>{clean ? 'Geen wijzigingen' : `${st.changed} niet-gecommitte ${st.changed === 1 ? 'bestand' : 'bestanden'}`}</span>
            {!clean && <i className={`in-chev ${open ? 'open' : ''}`} />}
          </button>
          <Fold open={open && !clean}><FileList files={st.files} more={st.more} label="Niet-gecommitte bestanden" /></Fold>
          </div>
          <div>
          <div className="gt-acts">
            <button type="button" className={`pf-btn ${ahead > 0 ? 'pri' : ''} gt-btn`} disabled={ahead === 0 || busy !== null} aria-busy={busy === 'push'} onClick={() => void push()}>
              {busy === 'push' ? <><Ico d={ico.spin} className="in-spin !w-4 !h-4" />Pushen…</> : 'Commits pushen'}
            </button>
            <button type="button" ref={openerRef} className="pf-btn gt-btn" disabled={clean || busy !== null} onClick={openCommit}>Wijzigingen committen</button>
          </div>
          <Fold open={!!pushErr}>
            <div className="in-err" role="alert"><span className="gt-errtxt">{pushErr || lastPushErr}</span>{' '}
              <button type="button" className="pf-btn link" onClick={() => void push()} disabled={busy !== null}>Opnieuw proberen</button></div>
          </Fold>
          </div>
        </>)}
      </div>

      {mounted && dlg && st && createPortal(
        <div className="pf in">
          <div className={`in-ov gt-ov ${closing ? 'gt-out' : ''}`} onMouseDown={(e) => { if (e.target === e.currentTarget && busy !== 'commit') closeDlg(); }}>
            <div ref={dlgRef} className="in-dlg gt-dlg" role="dialog" aria-modal="true" aria-labelledby="gt-t">
              <span className="gt-grab" aria-hidden />
              <h3 id="gt-t">Wijzigingen committen</h3>
              <div className="gt-body">
                <label className="gt-lbl" htmlFor="gt-msg">Commitbericht</label>
                <input id="gt-msg" ref={inputRef} className="pf-field" maxLength={200} value={msg} readOnly={busy === 'commit'} placeholder="Wat is er veranderd?"
                  onChange={(e) => setMsg(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && msg.trim() && !blocked && busy === null) void commit(); }} />
                <h5 className="gt-h">Wordt gecommit ({okFiles.length})</h5>
                <FileList files={okFiles} more={st.more} label="Bestanden die gecommit worden" />
                {blocked && (
                  <div className="gt-ref" role="alert" id="gt-ref">
                    <p>Deze bestanden mogen niet mee (geheimen, back-ups of builduitvoer). Verwijder of negeer ze eerst.</p>
                    <ul>{refused.map((r) => <li key={r.path} title={r.path}><Ico d={ico.warn} className="!w-4 !h-4" /><span>{r.path}<small>{r.reason}</small></span></li>)}</ul>
                  </div>
                )}
                {cErr && !blocked && <div className="in-err" role="alert" style={{ margin: '10px 0 0' }}>{cErr}</div>}
              </div>
              {blocked && <p className="gt-hint">Bevestigen kan pas als de rode lijst leeg is.</p>}
              <div className="in-acts">
                <button type="button" className="pf-btn" disabled={busy === 'commit'} onClick={closeDlg}>Annuleren</button>
                <button type="button" className="pf-btn pri" disabled={!msg.trim() || blocked || busy === 'commit'} aria-describedby={blocked ? 'gt-ref' : undefined} aria-busy={busy === 'commit'} onClick={() => void commit()}>
                  {busy === 'commit' ? <><Ico d={ico.spin} className="in-spin !w-4 !h-4" />Committen…</> : 'Committen'}
                </button>
              </div>
            </div>
          </div>
        </div>, document.body)}
    </div>
  );
}
