'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from '@/lib/i18n';
import { sharepointApi, type SpTenant } from '@/lib/api';

type Site = { id: string; name: string };
type Crumb = { id: string; name: string };
type Row = { id: string; name: string; sub?: string };
type Phase = 'pick' | 'busy' | 'done' | 'conflict' | 'error';

const I = (d: string) => <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const FOLDER = 'M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z';
const SITE = 'M3 21h18M5 21V8l7-5 7 5v13M9 21v-6h6v6';
const LIB = 'M4 5a2 2 0 012-2h12v16H6a2 2 0 00-2 2V5zM4 19a2 2 0 002 2h12';

/** Location picker + upload of a chat file to SharePoint (user's own Microsoft 365 connector): site > library > folder. */
export function SharePointDialog({ convId, attId, name, tenants, onClose }: { convId: string; attId: string; name: string; tenants: SpTenant[]; onClose: () => void }) {
  const t = useTranslations('chat.file.sp');
  const [cid, setCid] = useState(tenants[0].id);
  const [site, setSite] = useState<Site | null>(null);
  const [drive, setDrive] = useState<Crumb | null>(null);
  const [trail, setTrail] = useState<Crumb[]>([]);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  const [phase, setPhase] = useState<Phase>('pick');
  const [pct, setPct] = useState(0);
  const [result, setResult] = useState<{ name: string; webUrl: string | null } | null>(null);
  const [newName, setNewName] = useState(name);
  const [asking, setAsking] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const folder = trail[trail.length - 1] ?? null;
  const level = !site ? 'sites' : !drive ? 'drives' : 'folders';

  // list for the current level
  useEffect(() => {
    if (phase !== 'pick') return;
    let dead = false; setRows(null); setErr('');
    const h = setTimeout(() => {
      const p = level === 'sites' ? sharepointApi.sites(cid, q.trim()).then((r) => r.sites.map((s) => ({ id: s.id, name: s.name })))
        : level === 'drives' ? sharepointApi.drives(cid, site!.id).then((r) => r.drives.map((d) => ({ id: d.id, name: d.name })))
        : sharepointApi.folders(cid, drive!.id, folder?.id ?? null).then((r) => r.items.map((f) => ({ id: f.id, name: f.name, sub: f.childCount ? String(f.childCount) : undefined })));
      p.then((r) => { if (!dead) setRows(r); }).catch((e) => { if (!dead) setErr((e as Error).message || t('loadError')); });
    }, level === 'sites' && q ? 300 : 0);
    return () => { dead = true; clearTimeout(h); };
  }, [cid, site, drive, folder?.id, q, phase, level]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && phase !== 'busy') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose, phase]);
  useEffect(() => { box.current?.focus(); }, []);

  const open = (r: Row) => {
    setQ('');
    if (level === 'sites') setSite({ id: r.id, name: r.name });
    else if (level === 'drives') { setDrive({ id: r.id, name: r.name }); setTrail([]); }
    else setTrail((x) => [...x, { id: r.id, name: r.name }]);
  };
  const crumbTo = (i: number) => { // -3 = sites, -2 = drives (site), -1 = library root, i = folder i
    setQ('');
    if (i === -3) { setSite(null); setDrive(null); setTrail([]); }
    else if (i === -2) { setDrive(null); setTrail([]); }
    else setTrail((x) => x.slice(0, i + 1));
  };

  const run = useCallback(async (fname: string, conflict: 'fail' | 'replace') => {
    if (!drive) return;
    setPhase('busy'); setPct(0); setErr(''); setAsking(false);
    try {
      const { jobId } = await sharepointApi.upload({ connectorId: cid, conversationId: convId, attachmentId: attId, driveId: drive.id, itemId: folder?.id ?? null, name: fname, conflict });
      for (;;) {
        await new Promise((r) => setTimeout(r, 500));
        if (!alive.current) return;
        const j = await sharepointApi.job(jobId);
        if (j.total) setPct(Math.round((j.sent / j.total) * 100));
        if (j.status === 'running') continue;
        if (j.status === 'done') { setResult(j.item); setPhase('done'); }
        else if (j.status === 'conflict') { setNewName(fname); setPhase('conflict'); }
        else { setErr(j.error || t('failed')); setPhase('error'); }
        return;
      }
    } catch (e) { if (alive.current) { setErr((e as Error).message || t('failed')); setPhase('error'); } }
  }, [cid, convId, attId, drive, folder?.id, t]);

  const path = [site?.name, drive?.name, ...trail.map((c) => c.name)].filter(Boolean).join(' / ');
  const crumbs: Array<{ label: string; i: number }> = [{ label: t('sites'), i: -3 }];
  if (site) crumbs.push({ label: site.name, i: -2 });
  if (drive) crumbs.push({ label: drive.name, i: -1 }, ...trail.map((c, i) => ({ label: c.name, i })));

  return createPortal(
    <div className="spu-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && phase !== 'busy') onClose(); }}>
      <div className="spu" role="dialog" aria-modal="true" aria-label={t('title')} ref={box} tabIndex={-1}>
        <div className="spu-h">
          <div className="spu-t">{t('title')}</div>
          <div className="spu-file" title={name}>{name}</div>
          <button type="button" className="spu-x" onClick={onClose} disabled={phase === 'busy'} aria-label={t('close')}>{I('M6 6l12 12M18 6L6 18')}</button>
        </div>

        {phase === 'pick' && (<>
          {tenants.length > 1 && (
            <select className="spu-sel" value={cid} aria-label={t('account')} onChange={(e) => { setCid(e.target.value); setSite(null); setDrive(null); setTrail([]); }}>
              {tenants.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          )}
          <nav className="spu-crumbs" aria-label={t('location')}>
            {crumbs.map((c, n) => (
              <span key={`${c.i}-${n}`} className="spu-crumb">
                {n > 0 && <span className="spu-sep" aria-hidden="true">/</span>}
                {n === crumbs.length - 1 ? <span aria-current="location">{c.label}</span> : <button type="button" onClick={() => crumbTo(c.i)}>{c.label}</button>}
              </span>
            ))}
          </nav>
          {level === 'sites' && <input className="spu-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('search')} aria-label={t('search')} />}
          <div className="spu-list" role="list">
            {err ? <div className="spu-msg bad" role="alert">{err}</div>
              : rows === null ? <div className="spu-msg"><span className="spu-spin" aria-hidden="true" />{t('loading')}</div>
              : rows.length === 0 ? <div className="spu-msg">{level === 'sites' ? t('noSites') : level === 'drives' ? t('noDrives') : t('noFolders')}</div>
              : rows.map((r) => (
                <button type="button" role="listitem" key={r.id} className="spu-row" onClick={() => open(r)}>
                  {I(level === 'sites' ? SITE : level === 'drives' ? LIB : FOLDER)}
                  <span className="spu-rn">{r.name}</span>
                  <svg className="spu-go" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
                </button>
              ))}
          </div>
          <div className="spu-f">
            <div className="spu-dest" title={path}>{drive ? <>{t('to')} <b>{path}</b></> : t('pickHint')}</div>
            <button type="button" className="spu-go-btn" disabled={!drive} onClick={() => void run(name, 'fail')}>{t('upload')}</button>
          </div>
        </>)}

        {phase === 'busy' && (
          <div className="spu-state" role="status" aria-live="polite">
            <div className="spu-st">{t('uploading')}</div>
            <div className="spu-bar" aria-hidden="true"><i style={{ width: `${Math.max(4, pct)}%` }} /></div>
            <div className="spu-sub">{pct}% · {path}</div>
          </div>
        )}

        {phase === 'done' && (
          <div className="spu-state" role="status">
            <div className="spu-ok" aria-hidden="true">{I('M5 13l4 4L19 7')}</div>
            <div className="spu-st">{t('done')}</div>
            <div className="spu-sub">{result?.name} · {path}</div>
            <div className="spu-acts">
              {result?.webUrl && <a className="spu-go-btn" href={result.webUrl} target="_blank" rel="noopener noreferrer">{t('open')}</a>}
              <button type="button" className="spu-ghost" onClick={onClose}>{t('close')}</button>
            </div>
          </div>
        )}

        {phase === 'conflict' && (
          <div className="spu-state">
            <div className="spu-st">{t('exists', { name: newName })}</div>
            <div className="spu-sub">{t('existsHint', { path })}</div>
            {asking ? (
              <form className="spu-rename" onSubmit={(e) => { e.preventDefault(); if (newName.trim()) void run(newName.trim(), 'fail'); }}>
                <input className="spu-q" value={newName} onChange={(e) => setNewName(e.target.value)} aria-label={t('newName')} autoFocus />
                <button type="submit" className="spu-go-btn" disabled={!newName.trim()}>{t('upload')}</button>
              </form>
            ) : (
              <div className="spu-acts">
                <button type="button" className="spu-warn" onClick={() => void run(newName, 'replace')}>{t('replace')}</button>
                <button type="button" className="spu-ghost" onClick={() => setAsking(true)}>{t('rename')}</button>
                <button type="button" className="spu-ghost" onClick={() => setPhase('pick')}>{t('back')}</button>
              </div>
            )}
          </div>
        )}

        {phase === 'error' && (
          <div className="spu-state" role="alert">
            <div className="spu-st bad">{t('failed')}</div>
            <div className="spu-sub">{err}</div>
            <div className="spu-acts">
              <button type="button" className="spu-go-btn" onClick={() => setPhase('pick')}>{t('back')}</button>
              <button type="button" className="spu-ghost" onClick={onClose}>{t('close')}</button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
