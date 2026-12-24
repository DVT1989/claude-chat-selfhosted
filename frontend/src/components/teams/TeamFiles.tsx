'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { teamsApi } from '@/lib/api';
import { useAuthStore } from '@/lib/store';
import { downloadFile } from '@/lib/downloadFile';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import M365Connect from './M365Connect';
import { DocViewer } from '@/components/chat/DocViewer';
import type { Team, TeamDrive, TeamFileItem, TeamFilesStatus, TeamSite, TeamTakeover } from '@/types';

const OFFICE = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'csv', 'doc', 'xls', 'ppt', 'rtf', 'odg', 'pdf']);
/** pdf opens in Collabora but only for viewing */
const VIEW_ONLY = new Set(['pdf']);
/** larger Office files are not opened (the server refuses them too): download only */
const MAX_OPEN = 50 * 1024 * 1024;
const KNOWN = new Set(['docx', 'xlsx', 'pptx', 'pdf', 'csv', 'zip', 'odt', 'ods', 'odp', 'doc', 'xls', 'ppt', 'rtf', 'odg']);
/** colour class of the tile for the older formats */
const KIND: Record<string, string> = { doc: 'docx', rtf: 'docx', xls: 'xlsx', ppt: 'pptx', odg: 'pptx' };
const extOf = (n: string) => (n.split('.').pop() ?? '').toLowerCase();
const isActive = (t: TeamTakeover | null | undefined) => !!t && (t.status === 'running' || t.status === 'paused');

/** Link status and the Claude takeover of one team, kept current through the SSE events. */
export function useTeamFiles(teamId: string | undefined) {
  const [status, setStatus] = useState<TeamFilesStatus | null>(null);
  const [tk, setTk] = useState<TeamTakeover | null>(null);
  const reload = useCallback(async () => {
    if (!teamId) return null;
    try { const s = await teamsApi.files.status(teamId); setStatus(s); setTk(s.takeover); return s; } catch { return null; }
  }, [teamId]);
  useEffect(() => { setStatus(null); setTk(null); void reload(); }, [reload]);
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<TeamTakeover>).detail;
      if (d?.projectId === teamId) setTk(d);
    };
    window.addEventListener('cc:team-takeover', on);
    return () => window.removeEventListener('cc:team-takeover', on);
  }, [teamId]);
  return { status, tk, reload, setTk };
}
export type TeamFilesState = ReturnType<typeof useTeamFiles>;

type Loc = { site: TeamSite | null; drive: { id: string; name: string } | null; folder: string | null; trail: Array<{ id: string; name: string }> };
const ROOT: Loc = { site: null, drive: null, folder: null, trail: [] };

function Tile({ kind, ext, folder }: { kind: 'site' | 'drive' | 'folder' | 'file'; ext?: string; folder?: boolean }) {
  if (kind === 'file' && !folder) {
    const e = ext ?? '';
    return <span className="fc-tile" aria-hidden>{(KNOWN.has(e) ? e : e.slice(0, 4) || 'BEST').toUpperCase()}</span>;
  }
  return <span className="fc-tile tf-tile-plain" aria-hidden>{kind === 'site' ? NavIcons.teams('w-5 h-5') : NavIcons.folder('w-5 h-5')}</span>;
}

function fmtSize(n: number) { return n >= 1048576 ? `${(n / 1048576).toFixed(1).replace('.', ',')} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`; }

/** Tab Bestanden: SharePoint of the linked tenant, plus the takeover mode in which Claude operates the tab. */
export default function TeamFiles({ team, fs, tp, folder, scopeName, onFolder }: { team: Team; fs: TeamFilesState; tp?: string | null; folder?: { driveId: string; itemId: string | null; name: string } | null; scopeName: string; onFolder?: () => void }) {
  const channelId = tp ?? 'team';
  const t = useTranslations('teams.files');
  const me = useAuthStore((s) => s.user?.id);
  const { status, tk, reload, setTk } = fs;
  const [loc, setLoc] = useState<Loc>(ROOT);
  const [sites, setSites] = useState<TeamSite[] | null>(null);
  const [drives, setDrives] = useState<TeamDrive[] | null>(null);
  const [items, setItems] = useState<TeamFileItem[] | null>(null);
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  const [doc, setDoc] = useState<{ item: TeamFileItem; mode: 'view' | 'edit' } | null>(null);
  const [ask, setAsk] = useState(false);
  const [task, setTask] = useState('');
  const [mode, setMode] = useState<'operate' | 'watch'>('operate');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(false);
  const [menu, setMenu] = useState<null | 'more' | 'crumbs'>(null);
  const [searchOn, setSearchOn] = useState(false);
  const [snack, setSnack] = useState('');
  const [noView, setNoView] = useState<TeamFileItem | null>(null);
  const noViewTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const snackTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [phase, setPhase] = useState<'idle' | 'back' | 'done' | 'failed'>('idle');
  const [cursor, setCursor] = useState<{ x: number; y: number; n: number } | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lastStep = useRef(-1);
  const wasActive = useRef(false);

  const mine = !!tk && tk.by === me;
  const active = isActive(tk);
  const blocking = active && mine && tk?.mode === 'operate';
  const paused = tk?.status === 'paused';

  // ── data ──
  const linked = !!status?.linked;
  // status can be older than the server (unlinked in Koppelingen, or by another admin): refresh on entry, and forget the old location without a link
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => { if (status && !status.linked) { setLoc(ROOT); setSites(null); setDrives(null); setItems(null); } }, [status]);
  useEffect(() => {
    if (!linked || loc.drive || loc.site) return;
    let dead = false; setSites(null); setErr('');
    const h = setTimeout(() => {
      teamsApi.files.sites(team.id, q.trim()).then((r) => { if (!dead) setSites(r.sites); }).catch((e) => { if (!dead) setErr((e as Error).message || t('loadError')); });
    }, q ? 300 : 0);
    return () => { dead = true; clearTimeout(h); };
  }, [linked, team.id, loc.drive, loc.site, q]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!linked || !loc.site || loc.drive) return;
    let dead = false; setDrives(null); setErr('');
    teamsApi.files.drives(team.id, loc.site.id).then((r) => { if (!dead) setDrives(r.drives); }).catch((e) => { if (!dead) setErr((e as Error).message || t('loadError')); });
    return () => { dead = true; };
  }, [linked, team.id, loc.site, loc.drive]); // eslint-disable-line react-hooks/exhaustive-deps
  const driveId = loc.drive?.id; const folderId = loc.folder;
  useEffect(() => {
    if (!linked || !driveId) return;
    let dead = false; setItems(null); setErr('');
    const term = q.trim();
    const p = term.length >= 2 ? teamsApi.files.search(team.id, driveId, folderId, term) : teamsApi.files.children(team.id, driveId, folderId);
    const h = setTimeout(() => { p.then((r) => { if (!dead) setItems(r.items); }).catch((e) => { if (!dead) setErr((e as Error).message || t('loadError')); }); }, term ? 300 : 0);
    return () => { dead = true; clearTimeout(h); };
  }, [linked, team.id, driveId, folderId, q]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Claude steps move the view (what Claude does, you see) ──
  const goFolder = useCallback(async (dId: string, itemId: string | null) => {
    setQ('');
    setLoc((l) => ({ site: l.drive?.id === dId ? l.site : null, drive: { id: dId, name: l.drive?.id === dId ? l.drive.name : '' }, folder: itemId, trail: itemId ? l.trail : [] }));
    if (!itemId) return;
    try {
      const r = await teamsApi.files.item(team.id, dId, itemId);
      setLoc((l) => (l.drive?.id === dId && l.folder === itemId ? { ...l, drive: { id: dId, name: r.trail.driveName || l.drive.name }, trail: r.trail.trail } : l));
    } catch { /* the breadcrumb stays short */ }
  }, [team.id]);

  useEffect(() => {
    const l = tk?.last;
    if (!tk || !l || !active || tk.steps === lastStep.current) return;
    lastStep.current = tk.steps;
    if (l.kind === 'sites') { setLoc(ROOT); setQ(''); setTarget(null); }
    else if ((l.kind === 'list' || l.kind === 'search') && l.driveId) {
      setTarget(null);
      void goFolder(l.driveId, l.itemId ?? null).then(() => {
        const m = /"(.+)"/.exec(l.label);
        if (l.kind === 'search' && m) setQ(m[1]);
      });
    } else if ((l.kind === 'read' || l.kind === 'edit' || l.kind === 'open') && l.driveId && l.itemId) {
      setTarget(l.itemId);
      const dId = l.driveId; const iId = l.itemId;
      if (!(loc.drive?.id === dId && items?.some((x) => x.id === iId))) {
        void teamsApi.files.item(team.id, dId, iId).then((r) => goFolder(dId, r.item.parentId && r.trail.trail.length > 1 ? r.item.parentId : null)).catch(() => {});
      }
    }
  }, [tk, active, goFolder, loc.drive?.id, items, team.id]);

  // cursor to the target (or the first row) after every step
  useEffect(() => {
    if (!active || !tk || !wrap.current) { return; }
    const place = () => {
      const w = wrap.current; if (!w) return;
      const el = (target && w.querySelector<HTMLElement>(`[data-fid="${CSS.escape(target)}"]`)) || w.querySelector<HTMLElement>('[data-fid]') || w.querySelector<HTMLElement>('.tf-search');
      if (!el) return;
      const a = el.getBoundingClientRect(); const b = w.getBoundingClientRect();
      setCursor({ x: Math.max(24, Math.min(b.width - 24, a.left - b.left + Math.min(a.width * 0.5, 220))), y: a.top - b.top + a.height / 2, n: tk.steps });
    };
    const h = setTimeout(place, 220);
    return () => clearTimeout(h);
  }, [active, tk?.steps, target, items, sites, loc.drive?.id, loc.folder]); // eslint-disable-line react-hooks/exhaustive-deps

  // end of a takeover: short closing phase, then back to normal (own timer: later state updates must not cancel it)
  const phaseTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (active) { wasActive.current = true; clearTimeout(phaseTimer.current); setPhase('idle'); return; }
    if (!wasActive.current || !tk) return;
    wasActive.current = false;
    setCursor(null); setTarget(null);
    setPhase(tk.status === 'taken_back' ? 'back' : tk.status === 'failed' ? 'failed' : 'done');
    clearTimeout(phaseTimer.current);
    phaseTimer.current = setTimeout(() => setPhase('idle'), tk.status === 'taken_back' ? 1200 : 2600);
  }, [active, tk]);
  useEffect(() => () => clearTimeout(phaseTimer.current), []);

  // Takeover dialog: Esc or a click beside it closes it, focus returns to the Claude button
  const claudeBtn = useRef<HTMLButtonElement>(null);
  const closeAsk = useCallback(() => { setAsk(false); requestAnimationFrame(() => claudeBtn.current?.focus()); }, []);
  useEffect(() => {
    if (!ask) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); closeAsk(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [ask, closeAsk]);

  // Esc = take back, a click while Claude operates = hint
  const takeBack = useCallback(async () => {
    try { setTk(await teamsApi.files.takeoverAct(team.id, 'back')); } catch { void reload(); }
  }, [team.id, setTk, reload]);
  useEffect(() => {
    if (!blocking) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); void takeBack(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [blocking, takeBack]);
  function guardClick(e: React.SyntheticEvent) {
    if (!blocking) return;
    e.preventDefault(); e.stopPropagation();
    setToast(true); clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(false), 3200);
  }
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  async function pause() { try { setTk(await teamsApi.files.takeoverAct(team.id, paused ? 'resume' : 'pause')); } catch { void reload(); } }
  async function start() {
    if (busy || task.trim().length < 3) return;
    setBusy(true); setErr('');
    try {
      const where = loc.drive ? [loc.site?.name, loc.drive.name, ...loc.trail.map((x) => x.name)].filter(Boolean).join(' / ') : undefined;
      setTk(await teamsApi.files.takeover(team.id, { task: task.trim(), mode, teamProjectId: tp ?? undefined, where }));
      setAsk(false); setTask(''); lastStep.current = -1;
    } catch (e) { setErr((e as Error).message || t('takeoverBusy')); } finally { setBusy(false); }
  }

  // ── actions ──
  const lastKey = `tf-last:${team.id}:${channelId ?? ''}`;
  const chanFolder = (tp ? folder : status?.startFolder) ?? undefined;
  /** open a folder with the full path above it; a folder that no longer exists drops back to Sites without a word */
  const openChan = useCallback(async (cf: { driveId: string; itemId: string | null; name?: string }) => {
    setQ('');
    setLoc((l) => ({ site: l.drive?.id === cf.driveId ? l.site : null, drive: { id: cf.driveId, name: l.drive?.id === cf.driveId ? l.drive.name : '' }, folder: cf.itemId, trail: [] }));
    try {
      const r = (await teamsApi.files.where(team.id, cf.driveId, cf.itemId)).trail;
      setLoc((l) => (l.drive?.id === cf.driveId && l.folder === cf.itemId ? { site: r.site ?? l.site, drive: { id: cf.driveId, name: r.driveName || l.drive.name }, folder: cf.itemId, trail: r.trail } : l));
    } catch {
      setLoc((l) => (l.drive?.id === cf.driveId && l.folder === cf.itemId ? ROOT : l));
      try { sessionStorage.removeItem(lastKey); } catch { /* private mode */ }
    }
  }, [team.id, lastKey]);
  // the Bestanden tab opens in the default folder of the channel, else the last visited folder, else Sites (once per channel; takeover steers the view itself)
  const autoFor = useRef<string | null>(null);
  useEffect(() => {
    if (!linked || !channelId || active || autoFor.current === channelId) return;
    autoFor.current = channelId;
    let target: { driveId: string; itemId: string | null } | null = chanFolder ?? null;
    if (!target) {
      try { const v = JSON.parse(sessionStorage.getItem(lastKey) ?? 'null'); if (v?.driveId) target = { driveId: v.driveId, itemId: v.itemId ?? null }; } catch { /* no history */ }
    }
    if (target) void openChan(target);
  }, [linked, channelId, chanFolder, active, openChan, lastKey]);
  // remember the last visited folder per team and channel
  useEffect(() => {
    if (!driveId) return;
    try { sessionStorage.setItem(lastKey, JSON.stringify({ driveId, itemId: folderId })); } catch { /* private mode */ }
  }, [driveId, folderId, lastKey]);
  function say(m: string) { setSnack(m); clearTimeout(snackTimer.current); snackTimer.current = setTimeout(() => setSnack(''), 2400); }
  useEffect(() => () => { clearTimeout(snackTimer.current); clearTimeout(noViewTimer.current); }, []);
  const dlUrl = (it: TeamFileItem) => `/api/teams/${team.id}/files/download?driveId=${encodeURIComponent(it.driveId)}&itemId=${encodeURIComponent(it.id)}`;
  async function setFolder(clear: boolean) {
    if (!channelId || !loc.drive) return;
    const name = loc.trail.length ? loc.trail[loc.trail.length - 1].name : loc.drive.name || '/';
    try { await teamsApi.files.setFolder(team.id, tp ?? null, clear ? null : { driveId: loc.drive.id, itemId: loc.folder, name, siteName: loc.site?.name }); await reload(); onFolder?.(); say(clear ? t('defaultCleared') : t('defaultSet', { channel: chanName })); } catch (e) { setErr((e as Error).message); }
  }
  function open(it: TeamFileItem) {
    if (it.folder) { setQ(''); setLoc((l) => ({ ...l, folder: it.id, trail: [...l.trail, { id: it.id, name: it.name }] })); return; }
    const e = extOf(it.name);
    if (OFFICE.has(e) && it.size <= MAX_OPEN) setDoc({ item: it, mode: !VIEW_ONLY.has(e) && status?.write ? 'edit' : 'view' });
    else { setNoView(it); clearTimeout(noViewTimer.current); noViewTimer.current = setTimeout(() => setNoView(null), 12000); }
  }
  const chanName = scopeName;
  const crumbs = useMemo(() => {
    const c: Array<{ label: string; to: Loc | null }> = [{ label: t('root'), to: ROOT }];
    if (loc.site) c.push({ label: loc.site.name, to: { ...ROOT, site: loc.site } });
    if (loc.drive) {
      c.push({ label: loc.drive.name || '…', to: { ...loc, folder: null, trail: [] } });
      loc.trail.forEach((x, i) => c.push({ label: x.name, to: { ...loc, folder: x.id, trail: loc.trail.slice(0, i + 1) } }));
    }
    return c;
  }, [loc, t]);
  const go = (to: Loc | null) => { if (to) { setQ(''); setLoc(to); } };
  // menus close on Escape and on a press outside of them
  useEffect(() => {
    if (!menu) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    const d = (e: PointerEvent) => { if (!(e.target as HTMLElement).closest('.tf-pop, [data-tf-menu]')) setMenu(null); };
    window.addEventListener('keydown', k); window.addEventListener('pointerdown', d);
    return () => { window.removeEventListener('keydown', k); window.removeEventListener('pointerdown', d); };
  }, [menu]);

  // ── render ──
  if (!status) return <div className="flex-1" aria-busy />;

  if (!linked) return <M365Connect team={team} fs={fs} variant="empty" />;

  const atChan = !!chanFolder && loc.drive?.id === chanFolder.driveId && loc.folder === chanFolder.itemId;
  const list = loc.drive ? items : loc.site ? drives : sites;
  const level = loc.drive ? 'file' : loc.site ? 'drive' : 'site';
  const bar = (() => {
    if (active && tk) {
      const label = tk.mode === 'watch' ? t('barWatch') : mine ? t('barOperate') : t('barOther', { name: tk.byName });
      return (
        <div className={clsx('tf-bar', tk.mode === 'watch' && 'tf-bar-watch')} role="status" aria-live="polite">
          <span className="tf-bar-logo">{NavIcons.claude('w-5 h-5')}<i className={clsx('tf-dot', paused && 'tf-dot-off')} /></span>
          <span className="min-w-0 flex-1">
            <b className="block truncate text-[13.5px]">{paused ? `${label} · ${t('barPaused')}` : label}</b>
            <span className="block truncate text-[12px] opacity-80">{tk.last?.label ?? t('barStarting')}</span>
          </span>
          <span className="tf-dashes" aria-label={t('stepOf', { n: tk.steps })}>{Array.from({ length: 5 }, (_, i) => <i key={i} className={clsx(i < tk.steps % 6 || (tk.steps > 0 && tk.steps % 6 === 0) ? 'on' : '')} />)}</span>
          {mine && (
            <>
              <button className="tf-btn" onClick={pause}>{paused ? t('resume') : t('pause')}</button>
              <button className="tf-btn tf-btn-back" onClick={takeBack}>{t('takeBack')}<kbd className="hidden md:inline">Esc</kbd></button>
            </>
          )}
        </div>
      );
    }
    if (phase !== 'idle') {
      return (
        <div className={clsx('tf-bar tf-bar-end', phase === 'back' && 'tf-bar-back')} role="status">
          <span className="tf-bar-logo">{NavIcons.claude('w-5 h-5')}</span>
          <b className="text-[13.5px]">{phase === 'back' ? t('barBack') : phase === 'failed' ? t('barFailed') : t('barDone')}</b>
        </div>
      );
    }
    return null;
  })();

  return (
    <div className={clsx('tf', active && (tk?.mode === 'watch' ? 'tf-watching' : 'tf-operating'), phase === 'back' && 'tf-back')} ref={wrap}>
      {bar}
      {ask && !active && <div className="tf-scrim" aria-hidden onPointerDown={() => closeAsk()} />}
      {ask && !active && (
        <div className="tf-ask" data-mode={mode} role="dialog" aria-modal="false" aria-labelledby="tf-ask-t">
          <div className="tf-ask-h">
            <span className="tf-ask-logo" aria-hidden>{NavIcons.claude('w-5 h-5')}</span>
            <h2 id="tf-ask-t" className="tf-ask-t">{t('takeoverAsk')}</h2>
          </div>
          <textarea autoFocus value={task} onChange={(e) => setTask(e.target.value)} maxLength={500} rows={3} placeholder={t('takeoverPh')} aria-label={t('takeoverAsk')} />
          <div className="tf-choice" role="radiogroup">
            <button role="radio" aria-checked={mode === 'operate'} className={clsx(mode === 'operate' && 'on')} onClick={() => setMode('operate')}><b>{t('takeoverOperate')}</b><span>{t('takeoverOperateHint')}</span></button>
            <button role="radio" aria-checked={mode === 'watch'} className={clsx('watch', mode === 'watch' && 'on')} onClick={() => setMode('watch')}><b>{t('takeoverWatch')}</b><span>{t('takeoverWatchHint')}</span></button>
          </div>
          {err && <p role="alert" className="text-[12.5px] text-(--danger,#e5484d)">{err}</p>}
          <div className="flex gap-2 justify-end">
            <button className="pd-btn" onClick={() => closeAsk()}>{t('takeoverCancel')}</button>
            <button className="pd-btn pd-btn-primary" onClick={start} disabled={busy || task.trim().length < 3}>{t('takeoverStart')}</button>
          </div>
        </div>
      )}

      <div className="tf-body" onPointerDownCapture={guardClick} onClickCapture={guardClick} onKeyDownCapture={(e) => { if (blocking && e.key !== 'Escape') guardClick(e); }}>
        <div className={clsx('tf-top', searchOn && (level === 'file' || level === 'site') && 'tf-top-s')}>
          <nav className="tf-crumbs" aria-label={t('pathLabel')}>
            {crumbs.length > 2 && (
              <>
                <button className="tf-crumb tf-ell" data-tf-menu aria-haspopup="menu" aria-expanded={menu === 'crumbs'} aria-label={t('crumbsMore')} onClick={() => setMenu(menu === 'crumbs' ? null : 'crumbs')}>…</button>
                <span className="tf-sep" aria-hidden>›</span>
              </>
            )}
            {crumbs.length === 2 && (
              <>
                <button className="tf-crumb tf-ell tf-ell-m" data-tf-menu aria-haspopup="menu" aria-expanded={menu === 'crumbs'} aria-label={t('crumbsMore')} onClick={() => setMenu(menu === 'crumbs' ? null : 'crumbs')}>…</button>
                <span className="tf-sep tf-ell-m" aria-hidden>›</span>
              </>
            )}
            {crumbs.length > 1 && (
              <>
                <button className="tf-crumb tf-par" onClick={() => go(crumbs[crumbs.length - 2].to)}>{crumbs[crumbs.length - 2].label}</button>
                <span className="tf-sep tf-par" aria-hidden>›</span>
              </>
            )}
            <span className="tf-crumb on" aria-current="page">{crumbs[crumbs.length - 1].label}</span>
          </nav>
          {!status.write && <span className="tf-lock" title={t('roLong')}>{NavIcons.lock('w-3.5 h-3.5')}<span>{t('readOnlyPill')}</span></span>}
          {(level === 'file' || level === 'site') && (
            <>
              <label className="tf-srch">
                <span aria-hidden>{NavIcons.search('w-4 h-4')}</span>
                <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { setQ(''); setSearchOn(false); } }} placeholder={level === 'site' ? t('searchSites') : t('searchFiles')} aria-label={level === 'site' ? t('searchSites') : t('searchFiles')} />
              </label>
              <button className="tf-ib tf-ib-s" onClick={() => { if (searchOn) setQ(''); setSearchOn(!searchOn); }} aria-label={searchOn ? t('searchClose') : t('searchOpen')} aria-pressed={searchOn}>
                {searchOn ? <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M6 6l12 12M18 6 6 18" /></svg> : NavIcons.search('w-5 h-5')}
              </button>
            </>
          )}
          {!active && <button ref={claudeBtn} className="tf-ib tf-claude" onClick={() => setAsk((a) => !a)} aria-expanded={ask} aria-label={t('takeover')}>{NavIcons.claude('w-5 h-5')}<span className="tf-cl">{t('takeoverShort')}</span></button>}
          <button className={clsx('tf-ib', menu === 'more' && 'open')} data-tf-menu aria-haspopup="menu" aria-expanded={menu === 'more'} aria-label={t('more')} onClick={() => setMenu(menu === 'more' ? null : 'more')}>
            <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden><circle cx="12" cy="5" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="12" cy="19" r="1.8" /></svg>
          </button>
          {menu === 'crumbs' && (
            <div className="tf-pop tf-pop-l" role="menu">
              {chanFolder && <button role="menuitem" className="tf-mi" onClick={() => { setMenu(null); void openChan(chanFolder); }}>{NavIcons.folder('w-[18px] h-[18px]')}{t('menuDefault')}</button>}
              {crumbs.slice(0, -1).map((c, i) => (
                <button key={i} role="menuitem" className="tf-mi" style={{ paddingLeft: 10 + i * 18 }} onClick={() => { setMenu(null); go(c.to); }}><span className="truncate">{c.label}</span></button>
              ))}
            </div>
          )}
          {menu === 'more' && (() => {
            const by = team.members.find((m) => m.id === status.linkedBy)?.name;
            const linkedLine = [by ? t('linkedByOnly', { name: by }) : '', status.account ?? ''].filter(Boolean).join(' · ');
            return (
              <div className="tf-pop tf-pop-r" role="menu">
                <div className="tf-ph">
                  <b>{status.tenantName ? t('head', { tenant: status.tenantName }) : t('headPlain')}</b>
                  <span>{status.write ? t('rwLong') : t('roLong')}</span>
                  {linkedLine && <span>{linkedLine}</span>}
                </div>
                {channelId && chanFolder && !atChan && <button role="menuitem" className="tf-mi" onClick={() => { setMenu(null); void openChan(chanFolder); }}>{NavIcons.folder('w-[18px] h-[18px]')}{t('toDefault')}</button>}
                {channelId && atChan && <button role="menuitem" className="tf-mi tf-dis" disabled>{NavIcons.check('w-[18px] h-[18px] tf-ck')}{t('isDefault')}</button>}
                {channelId && status.canManage && !!loc.drive && !atChan && <button role="menuitem" className="tf-mi" onClick={() => { setMenu(null); void setFolder(false); }}>{NavIcons.hash('w-[18px] h-[18px]')}{t('setDefault', { channel: chanName })}</button>}
                {channelId && status.canManage && !!chanFolder && <button role="menuitem" className="tf-mi" onClick={() => { setMenu(null); void setFolder(true); }}>{NavIcons.trash('w-[18px] h-[18px]')}{t('chanFolderClear')}</button>}
              </div>
            );
          })()}
        </div>
        {level === 'file' && q.trim().length === 1 && <p className="tf-hint">{t('searchHint')}</p>}

        <div className="tf-list" role="list">
          {err && <div className="tf-note" role="alert">{err}<button className="tf-crumb" onClick={() => { setErr(''); setQ((x) => x + ''); void reload(); }}>{t('retry')}</button></div>}
          {!err && list === null && Array.from({ length: 5 }, (_, i) => <div key={i} className="tf-row tf-skel" style={{ '--i': i } as React.CSSProperties} />)}
          {!err && list !== null && list.length === 0 && <p className="tf-note">{level === 'site' ? t('noSites') : q ? t('noResults') : t('empty')}</p>}
          {!err && level === 'site' && (sites ?? []).map((s, i) => (
            <button key={s.id} role="listitem" data-fid={s.id} className="tf-row" style={{ '--i': Math.min(i, 12) } as React.CSSProperties} onClick={() => { setQ(''); setLoc({ ...ROOT, site: s }); }}>
              <Tile kind="site" /><span className="tf-main"><b>{s.name}</b><i>{t('sites')}</i></span><span className="tf-chev" aria-hidden>›</span>
            </button>
          ))}
          {!err && level === 'drive' && (drives ?? []).map((d, i) => (
            <button key={d.id} role="listitem" data-fid={d.id} className="tf-row" style={{ '--i': Math.min(i, 12) } as React.CSSProperties} onClick={() => setLoc((l) => ({ ...l, drive: { id: d.id, name: d.name }, folder: null, trail: [] }))}>
              <Tile kind="drive" /><span className="tf-main"><b>{d.name}</b><i>{t('libraries')}</i></span><span className="tf-chev" aria-hidden>›</span>
            </button>
          ))}
          {!err && level === 'file' && (items ?? []).map((it, i) => {
            const e = extOf(it.name);
            const sub = it.folder ? (it.childCount === 1 ? t('folderOne') : t('folderItems', { n: it.childCount ?? 0 })) : [fmtSize(it.size), it.modified ? new Date(it.modified).toLocaleDateString() : '', it.modifiedBy].filter(Boolean).join(' · ');
            return (
              <div key={it.id} role="listitem" data-fid={it.id} className={clsx('tf-row', 'tf-file', KNOWN.has(e) && (KIND[e] ?? e), target === it.id && 'tf-target')} style={{ '--i': Math.min(i, 12) } as React.CSSProperties}>
                <button className="tf-hit" onClick={() => open(it)} aria-label={`${t('open')} ${it.name}`} />
                <Tile kind="file" ext={e} folder={it.folder} />
                <span className="tf-main"><b>{it.name}</b><i>{sub}</i></span>
                {it.folder && <span className="tf-chev" aria-hidden>›</span>}
              </div>
            );
          })}
        </div>
      </div>

      {active && cursor && (
        <>
          <div className="tf-cursor" style={{ transform: `translate(${cursor.x}px, ${cursor.y}px)` }} aria-hidden>
            <svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l15 7.2-6.2 1.9L9.2 17.5z" fill="#D97757" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" /></svg>
            <span>{t('cursorLabel')}</span>
          </div>
          <span key={cursor.n} className="tf-ripple" style={{ left: cursor.x, top: cursor.y }} aria-hidden />
        </>
      )}
      {snack && <div className="tf-snack tm-fade" role="status">{snack}</div>}
      {noView && (
        <div className="tf-toast tm-fade" role="status">
          <span>{t('noView')}</span>
          <button className="tf-btn tf-btn-back" onClick={() => { const it = noView; setNoView(null); void downloadFile(dlUrl(it)).then((e) => { if (e) say(t(e === 'denied' ? 'dlDenied' : e === 'missing' ? 'dlMissing' : 'dlFailed')); }); }}>{t('download')}</button>
        </div>
      )}
      {toast && (
        <div className="tf-toast tm-fade" role="status">
          <span>{t('clickToast')}</span><button className="tf-btn tf-btn-back" onClick={takeBack}>{t('takeBack')}</button>
        </div>
      )}
      {doc && (
        <DocViewer downloadUrl={dlUrl(doc.item)} attId={doc.item.id} name={doc.item.name} mode={doc.mode} source={{ url: `/teams/${team.id}/files/wopi`, body: { driveId: doc.item.driveId, itemId: doc.item.id } }}
          onClose={(saved) => { setDoc(null); if (saved && driveId) void teamsApi.files.children(team.id, driveId, folderId).then((r) => setItems(r.items)).catch(() => {}); }} />
      )}
    </div>
  );
}
