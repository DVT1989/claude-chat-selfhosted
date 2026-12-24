'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import clsx from 'clsx';
import { useChatStore } from '@/lib/store';
import { teamsApi } from '@/lib/api';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import { useResizableCol, ResizeHandle } from '@/lib/useResizableCol';
import { readCache, useMigrateCache, useSavePref, useServerPref } from '@/lib/uiPrefs';
import ProjectDialog, { ProjectTile, projectColor } from '@/components/ProjectDialog';
import ProjectGlyph from './ProjectGlyph';

/**
 * Teams: the team column (search, teams, the open team folds out its chats and projects) next to the open team.
 * Phones: /teams is the team list, a team or chat fills the screen (stack navigation).
 */
export default function TeamsShell({ children }: { children: React.ReactNode }) {
  const t = useTranslations('teams');
  const router = useRouter();
  const pathname = usePathname() ?? '';
  const sp = useSearchParams();
  const teams = useChatStore((s) => s.teams);
  const setTeams = useChatStore((s) => s.setTeams);
  const teamId = pathname.split('/')[2];
  const convId = pathname.split('/')[3];
  const convTp = useChatStore((s) => (convId ? s.conversations.find((c) => c.id === convId)?.team_project_id ?? null : null));
  // the active project: from the open chat, else ?p=
  const activeP = convId ? convTp : sp.get('p');
  const [adding, setAdding] = useState<string | null>(null);
  const [pName, setPName] = useState('');
  const [pErr, setPErr] = useState('');
  const [q, setQ] = useState('');
  const [dialog, setDialog] = useState(false);
  // Unfolded teams (persistent). Teams are folded by default (Sam 2026-12-03); the user opens them via the chevron. An active project forces its team open.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  useEffect(() => {
    try { setExpanded(new Set(JSON.parse(localStorage.getItem('tm-expanded') || '[]'))); } catch { /* ignore */ }
  }, []);
  function setFold(id: string, fold: boolean) {
    setExpanded((prev) => {
      const n = new Set(prev);
      if (fold) n.delete(id); else n.add(id);
      try { localStorage.setItem('tm-expanded', JSON.stringify([...n])); } catch { /* ignore */ }
      return n;
    });
  }
  const needle = q.trim().toLowerCase();
  const shown = teams.filter((x) => !needle || x.name.toLowerCase().includes(needle));

  async function reload() {
    try { const r = await teamsApi.list(); setTeams(r.teams, r.mentions); } catch { /* ignore */ }
  }

  async function addProject(teamId: string) {
    const name = pName.trim();
    if (!name) return;
    setPErr('');
    try {
      const r = await teamsApi.projects.create(teamId, { name });
      await reload();
      setAdding(null); setPName('');
      router.push(`/teams/${teamId}?p=${r.id}`);
    } catch (e) { setPErr((e as Error).message || t('projectExists')); }
  }

  const col = useResizableCol<HTMLElement>('tm_col_w', 240, 560, 320);

  // Pinned (always visible) or auto-hide: a 64px rail that folds out as an overlay on hover. Desktop only (CSS >= 801px).
  const [pinned, setPinned] = useState(true);
  const [sideOpen, setSideOpen] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pinServer = useServerPref('tm_side_pin');
  const savePref = useSavePref();
  useEffect(() => { if (readCache('tm_side_pin') === '0') setPinned(false); }, []);
  useEffect(() => { if (typeof pinServer === 'boolean') setPinned(pinServer); }, [pinServer]);
  useMigrateCache('tm_side_pin', pinServer, useCallback((raw: string) => (raw === '0' ? false : raw === '1' ? true : undefined), []));
  const clearT = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } };
  useEffect(() => clearT, []);
  const busy = () => {
    const a = document.activeElement;
    return !!a && !!slotRef.current?.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
  };
  const closeSide = useCallback(() => { clearT(); setSideOpen(false); }, []);
  function togglePin() {
    const n = !pinned;
    setPinned(n);
    setSideOpen(!n); // unpinning while the mouse is here: stay open until it leaves
    savePref('tm_side_pin', n);
  }
  useEffect(() => {
    if (pinned || !sideOpen) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && adding === null) closeSide(); };
    const down = (e: PointerEvent) => { if (!slotRef.current?.contains(e.target as Node)) closeSide(); };
    window.addEventListener('keydown', key);
    document.addEventListener('pointerdown', down);
    return () => { window.removeEventListener('keydown', key); document.removeEventListener('pointerdown', down); };
  }, [pinned, sideOpen, adding, closeSide]);
  const slotHandlers = pinned ? {} : {
    onPointerEnter: (e: React.PointerEvent) => { if (e.pointerType !== 'mouse') return; clearT(); timer.current = setTimeout(() => setSideOpen(true), 120); },
    onPointerLeave: (e: React.PointerEvent) => { if (e.pointerType !== 'mouse') return; clearT(); timer.current = setTimeout(() => { if (!busy()) setSideOpen(false); }, 250); },
    onFocus: () => { clearT(); setSideOpen(true); },
    onBlur: (e: React.FocusEvent) => { if (!slotRef.current?.contains(e.relatedTarget as Node)) closeSide(); },
    onClickCapture: (e: React.MouseEvent) => { if ((e.target as HTMLElement).closest('.tm-team-main, .tm-proj')) closeSide(); },
  };
  // Phones: push/pop slide between list and team/project (both panes stay mounted; see DESIGNLOGBOEK 2026-12-03).
  const depth = teamId ? 1 : 0;
  const shellRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const depthRef = useRef(depth);
  const ghostRef = useRef<{ node: HTMLElement; at: number } | null>(null);
  const lastEdge = useRef(0);
  const tapped = useRef<HTMLElement | null>(null);
  const [mobile, setMobile] = useState(false);
  const [inertSide, setInertSide] = useState<'list' | 'detail' | null>(null);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const on = () => setMobile(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  // no transitions on first render: enable them after the first painted frames
  useEffect(() => {
    let r2 = 0;
    const r1 = requestAnimationFrame(() => { r2 = requestAnimationFrame(() => shellRef.current?.setAttribute('data-ready', '')); });
    return () => { cancelAnimationFrame(r1); cancelAnimationFrame(r2); };
  }, []);
  // capture the detail pane before the route swaps (back arrow, browser back); iOS edge swipe = no animation
  useEffect(() => {
    if (!mobile) return;
    const reduce = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const snap = () => {
      const el = detailRef.current;
      if (!el || depthRef.current !== 1 || reduce()) return;
      const g = el.cloneNode(true) as HTMLElement;
      g.classList.remove('tm-detail');
      g.classList.add('tm-ghost');
      g.setAttribute('inert', ''); g.setAttribute('aria-hidden', 'true');
      g.removeAttribute('id'); g.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
      ghostRef.current = { node: g, at: performance.now() };
    };
    const touch = (e: TouchEvent) => { if (e.touches[0] && e.touches[0].clientX < 24) lastEdge.current = performance.now(); };
    const pop = () => {
      if (performance.now() - lastEdge.current < 800) {
        shellRef.current?.setAttribute('data-instant', '');
        setTimeout(() => shellRef.current?.removeAttribute('data-instant'), 900);
      } else snap();
    };
    const click = (e: MouseEvent) => {
      const tg = e.target as HTMLElement | null;
      if (tg?.closest('a[href="/teams"]') && detailRef.current?.contains(tg)) snap();
      const row = tg?.closest('.tm-team-main, .tm-proj') as HTMLElement | null;
      if (row) tapped.current = row;
    };
    window.addEventListener('touchstart', touch, { passive: true, capture: true });
    window.addEventListener('popstate', pop, true);
    document.addEventListener('click', click, true);
    return () => {
      window.removeEventListener('touchstart', touch, true);
      window.removeEventListener('popstate', pop, true);
      document.removeEventListener('click', click, true);
    };
  }, [mobile]);
  useLayoutEffect(() => {
    const prev = depthRef.current;
    depthRef.current = depth;
    const shell = shellRef.current;
    if (!shell || !mobile) { setInertSide(null); return; }
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const instant = shell.hasAttribute('data-instant');
    const first = prev === depth;
    const dur = reduce ? 150 : depth ? 340 : 300;
    let t1: ReturnType<typeof setTimeout> | undefined;
    let t2: ReturnType<typeof setTimeout> | undefined;
    const side = depth ? 'list' : 'detail';
    if (first || instant || !shell.hasAttribute('data-ready')) setInertSide(side);
    else {
      setInertSide(null);
      shell.setAttribute('data-moving', '');
      t1 = setTimeout(() => { setInertSide(side); shell.removeAttribute('data-moving'); }, dur + 40);
    }
    if (!first) {
      const g = ghostRef.current; ghostRef.current = null;
      if (g && depth === 0 && !instant && !reduce && performance.now() - g.at < 2000) {
        shell.appendChild(g.node);
        void g.node.offsetWidth;
        g.node.classList.add('is-out');
        const rm = () => { g.node.remove(); };
        g.node.addEventListener('transitionend', rm, { once: true });
        t2 = setTimeout(rm, 450);
      }
      // focus: the detail heading after push, the tapped row after pop
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (depthRef.current !== depth) return;
        if (depth === 1) {
          const h = detailRef.current?.querySelector<HTMLElement>('.tm-head-title');
          if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
        } else if (tapped.current?.isConnected) tapped.current.focus({ preventScroll: true });
      }));
    }
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [depth, mobile]);
  const colW = col.width ? ({ '--tm-w': `${col.width}px` } as React.CSSProperties) : undefined;

  return (
    <div ref={shellRef} className="tm-shell" data-depth={depth}>
      <div ref={slotRef} className={clsx('tm-slot', pinned && 'is-pinned', sideOpen && 'is-open')} style={colW} {...slotHandlers}>
      <aside ref={col.ref} className="tm-col" inert={inertSide === 'list' || undefined} aria-label={t('title')} style={colW}>
        <div className="tm-rail-head" aria-hidden={pinned || sideOpen || undefined}>
          <button type="button" className="tm-expand" tabIndex={pinned || sideOpen ? -1 : 0} aria-label={t('openSide')} title={t('openSide')} onClick={() => { clearT(); setSideOpen(true); }}>
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m6 17 5-5-5-5M13 17l5-5-5-5" /></svg>
          </button>
          <button type="button" className="tm-expand tm-rail-search" tabIndex={-1} aria-label={t('search')} title={t('search')} onClick={() => { clearT(); setSideOpen(true); requestAnimationFrame(() => searchRef.current?.focus()); }}>
            {NavIcons.search('w-[18px] h-[18px]')}
          </button>
        </div>
        <div className="tm-col-head" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 14px)' }}>
          <h1 className="tm-col-title">{t('title')}</h1>
          <button type="button" className="tm-pin" onClick={togglePin} aria-pressed={pinned} aria-label={pinned ? t('unpin') : t('pin')} title={pinned ? t('unpin') : t('pin')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" /></svg>
          </button>
          <button onClick={() => setDialog(true)} title={t('newTeam')} aria-label={t('newTeam')}
            className="wa-new w-10 h-10 shrink-0 rounded-full flex items-center justify-center">{NavIcons.plus('w-5 h-5')}</button>
        </div>
        <div className="tm-search-wrap px-4 pb-3">
          <label className="wa-search flex items-center gap-3 w-full px-4 h-10 text-sm text-(--text) cursor-text">
            <span className="text-(--muted)">{NavIcons.search('w-4 h-4')}</span>
            <input ref={searchRef} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('search')} aria-label={t('search')} autoComplete="off"
              className="w-full bg-transparent text-sm text-(--text) placeholder:text-(--muted) focus:outline-none" />
          </label>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2 pb-4">
          {teams.length === 0 && (
            <div className="tm-soon">
              <p className="font-semibold text-(--text)">{t('empty')}</p>
              <p className="text-[13px] leading-5">{t('emptyHint')}</p>
              <button className="pd-btn pd-btn-primary mt-3" onClick={() => setDialog(true)}>{t('create')}</button>
            </div>
          )}
          {shown.map((tm, i) => {
            const active = tm.id === teamId;
            const canAdd = tm.role === 'owner' || tm.role === 'admin';
            const hasKids = tm.projects.length > 0 || adding === tm.id || canAdd;
            const forced = active && !!activeP && tm.projects.some((p) => p.id === activeP);
            const open = hasKids && (expanded.has(tm.id) || adding === tm.id || forced);
            const toggleLabel = open ? t('collapse') : t('expand');
            return (
              <div key={tm.id} className="tm-grp" style={{ '--tc': projectColor(tm.color) } as React.CSSProperties}>
                <div className={clsx('tm-team', active && !activeP && 'tm-team-on')} style={{ '--i': Math.min(i, 12) } as React.CSSProperties}
                  onClick={(e) => { if (e.target === e.currentTarget) { router.push(`/teams/${tm.id}`); } }}>
                  <Link href={`/teams/${tm.id}`} aria-current={active && !activeP ? 'page' : undefined} className="tm-team-main">
                    {tm.icon ? <ProjectTile color={tm.color} icon={tm.icon} size={34} /> : <span aria-hidden className="proj-tile tm-letter shrink-0" style={{ '--pc': projectColor(tm.color), width: 34, height: 34 } as React.CSSProperties}>{(tm.name.trim()[0] || '?').toUpperCase()}</span>}
                    {(tm.mentions > 0 || tm.unread > 0) && <span className="tm-dot" aria-hidden>{tm.mentions > 0 ? '@' : tm.unread > 99 ? '99+' : tm.unread}</span>}
                    <span className="tm-name min-w-0 truncate text-[15px] font-semibold">{tm.name}</span>
                    {tm.mentions > 0 ? <span className="tm-pill tm-pill-at">@ {tm.mentions}</span> : tm.unread > 0 ? <span className="tm-pill">{tm.unread}</span> : tm.projects.length > 0 && <span className="tm-count">{tm.projects.length}</span>}
                  </Link>
                  {canAdd && (
                    <button type="button" className="tm-add" title={t('newProject')} aria-label={t('newProject')}
                      onClick={() => { setFold(tm.id, false); setAdding(tm.id); setPName(''); setPErr(''); if (!active && window.matchMedia('(min-width: 768px)').matches) router.push(`/teams/${tm.id}`); }}>
                      {NavIcons.plus('w-4 h-4')}
                    </button>
                  )}
                  {tm.projects.length > 0 ? (
                    <button type="button" className="tm-chev-btn" aria-label={toggleLabel} title={toggleLabel} aria-expanded={open}
                      onClick={() => setFold(tm.id, open)}>
                      <svg className={clsx('tm-chev', open && 'tm-chev-open')} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m9 6 6 6-6 6" /></svg>
                    </button>
                  ) : <span className="tm-chev-btn tm-chev-gap" aria-hidden />}
                </div>
                {hasKids && (
                <div className={clsx('tm-chans', open && 'tm-chans-open')} inert={!open || undefined}>
                  <div>
                    {tm.projects.map((p) => {
                      const on = open && activeP === p.id;
                      return (
                        <Link key={p.id} href={`/teams/${tm.id}?p=${p.id}`} aria-current={on ? 'page' : undefined}
                          className={clsx('tm-chan tm-proj', on && 'tm-chan-on', p.unread > 0 && 'tm-chan-unread')}>
                          <ProjectGlyph color={tm.color} lock={p.restricted} />
                          <span className="min-w-0 truncate">{p.name}</span>
                          {p.mentions > 0 ? <span className="tm-pill tm-pill-at">@ {p.mentions}</span> : p.unread > 0 && <span className="tm-pill">{p.unread}</span>}
                        </Link>
                      );
                    })}
                    {canAdd && tm.projects.length === 0 && adding !== tm.id && (
                      <button type="button" className="tm-empty-add" onClick={() => { setFold(tm.id, false); setAdding(tm.id); setPName(''); setPErr(''); }}>
                        {NavIcons.plus('w-4 h-4')}<span>{t('newProject')}</span>
                      </button>
                    )}
                    {adding === tm.id ? (
                      <form className="tm-inp-wrap" onSubmit={(e) => { e.preventDefault(); void addProject(tm.id); }}>
                        <input autoFocus value={pName} onChange={(e) => setPName(e.target.value)} maxLength={60} placeholder={t('projectName')} aria-label={t('projectName')}
                          onKeyDown={(e) => { if (e.key === 'Escape') setAdding(null); }} onBlur={() => { setAdding(null); setPName(''); setPErr(''); }} className="tm-inp" />
                        <p className="tm-hint" role={pErr ? 'alert' : undefined}>{pErr || t('projectHint')}</p>
                      </form>
                    ) : null}
                  </div>
                </div>
                )}
              </div>
            );
          })}
        </div>
        <ResizeHandle label={t('resize')} dragging={col.dragging} width={col.width} {...col.handleProps} />
      </aside>
      </div>
      <section ref={detailRef} className="tm-detail flex flex-1 min-w-0 flex-col min-h-0" inert={inertSide === 'detail' || undefined}>
        {children}
      </section>
      {dialog && (
        <ProjectDialog team project={null} onClose={() => setDialog(false)}
          onSaved={(p) => { void reload(); router.push(`/teams/${p.id}`); }} />
      )}
    </div>
  );
}
