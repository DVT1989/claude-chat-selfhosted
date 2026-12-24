'use client';

import SwipeRow from '@/components/SwipeRow';
import { useEffect, useRef, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import Link from 'next/link';
import { createPortal } from 'react-dom';
import { format, formatDistanceToNow } from 'date-fns';
import { nl, enUS } from 'date-fns/locale';
import type { Locale } from 'date-fns';
import ChatRenameForm from './ChatRenameForm';
import { useLocale, useTranslations } from '@/lib/i18n';
import clsx from 'clsx';
import { useChatStore } from '@/lib/store';
import { conversations as convApi, projectsApi } from '@/lib/api';
import ConvAvatar, { BusyNames } from '@/components/ConvAvatar';
import AvatarDialog from '@/components/AvatarDialog';
import { useBusyConversations, useBusyWho } from '@/lib/useBusyConversations';
import { NavIcons } from '@/components/navItems';
import { useResizableCol, ResizeHandle } from '@/lib/useResizableCol';
import { AgentStrip, useChatAgents } from '@/components/chat/AgentChat';
import { AgentAvatar, findAgent } from '@/components/chat/AgentBubble';
import AvatarStack from '@/components/AvatarStack';
import ShareDialog from '@/components/ShareDialog';
import ProjectDialog, { ProjectTile, projectColor } from '@/components/ProjectDialog';
import type { Project } from '@/types';

/** WhatsApp-style time: 20:28 today, Gisteren, weekday this week, otherwise the date */
function timeLabel(iso: string, yesterday: string, loc: Locale): string {
  const d = new Date(iso);
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const DAY = 86_400_000;
  if (d >= startOfToday) return format(d, 'HH:mm');
  if (d.getTime() >= startOfToday.getTime() - DAY) return yesterday;
  // short weekday plus time ("wo 18:00"): the full name ("woensdag") did not fit the time column
  if (d.getTime() >= startOfToday.getTime() - 6 * DAY) return format(d, 'EEEEEE HH:mm', { locale: loc });
  return format(d, 'dd-MM-yy');
}

/**
 * The conversation list: header with "Chats" and a new-conversation button, search, rows.
 * variant "pane": the desktop column next to the rail. variant "page": the phone's Chats screen.
 */
export default function ConversationList({ variant }: { variant: 'pane' | 'page' }) {
  const router = useRouter();
  const t = useTranslations('conversations');
  const loc = useLocale().locale === 'nl' ? nl : enUS;
  const pathname = usePathname() ?? '';
  const { conversations, addConversation, removeConversation, updateConversation, projects, setProjects, listTab, openProjectId, setListView, listSub, setListSub } = useChatStore();
  const unreadAuto = useChatStore((s) => s.unreadAuto);
  const [search, setSearch] = useState('');
  // content search: from 3 characters, debounced, server-side (title hits stay client-side and instant)
  type ContentHit = Awaited<ReturnType<typeof convApi.searchContent>>['hits'][number];
  const [contentHits, setContentHits] = useState<ContentHit[]>([]);
  useEffect(() => {
    const q = search.trim();
    if (q.length < 3) { setContentHits([]); return; }
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      convApi.searchContent(q, ctl.signal).then((r) => setContentHits(r.hits)).catch(() => { /* aborted or failed: keep the title hits */ });
    }, 300);
    return () => { clearTimeout(timer); ctl.abort(); };
  }, [search]);
  // the staggered entrance only when the list first appears, not while searching
  const [entered, setEntered] = useState(false);
  useEffect(() => { const t = setTimeout(() => setEntered(true), 900); return () => clearTimeout(t); }, []);
  const activeId = pathname.split('/')[2];
  const [plusOpen, setPlusOpen] = useState(false);
  const [dialog, setDialog] = useState<'new' | 'edit' | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; view: 'main' | 'move' | 'rename' } | null>(null);
  const plusRef = useRef<HTMLDivElement>(null);

  // the open project stays rendered while the pane slides back, so it does not blank out mid-animation
  const [shareOpen, setShareOpen] = useState(false);
  const [avatarFor, setAvatarFor] = useState<string | null>(null);
  // rows that are folding away after (un)archiving, and the undo toast
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<{ id: string; kind: 'archived' | 'restored'; shown: boolean } | null>(null);
  const toastTimer = useRef<number | null>(null);
  useEffect(() => () => { if (toastTimer.current) window.clearTimeout(toastTimer.current); }, []);
  const busyIds = useBusyConversations();
  const busyWho = useBusyWho();
  const unreadProjects = useChatStore((s) => s.unreadProjects);
  const openProject = projects.find((p) => p.id === openProjectId) ?? null;
  const lastOpen = useRef<Project | null>(null);
  if (openProject) lastOpen.current = openProject;
  const shownProject = openProject ?? lastOpen.current;
  useEffect(() => {
    // a project that no longer exists (deleted elsewhere): back to the overview
    if (openProjectId && projects.length > 0 && !openProject) setListView('projects', null);
  }, [openProjectId, openProject, projects.length, setListView]);
  // Projects became Teams: the list only shows chats
  useEffect(() => { if (listTab !== 'chats') setListView('chats'); }, [listTab, setListView]);

  useEffect(() => {
    if (!plusOpen && !menu) return;
    const down = (e: MouseEvent) => {
      if (plusOpen && !plusRef.current?.contains(e.target as Node)) setPlusOpen(false);
      if (menu && !(e.target as HTMLElement).closest?.('[data-chat-menu]')) setMenu(null);
    };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setPlusOpen(false); setMenu(null); } };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  }, [plusOpen, menu]);

  async function refreshProjects() {
    try { setProjects((await projectsApi.list()).projects); } catch { /* ignore */ }
  }

  const chatAgents = useChatAgents();
  const col = useResizableCol<HTMLElement>('cl_col_w', 280, 560, 320);
  const recentAgentIds = Array.from(new Set(conversations.filter((c) => c.agent_id).map((c) => c.agent_id as string)));

  async function newConversation(projectId?: string) {
    setPlusOpen(false);
    try {
      const res = await convApi.create({ title: t('new'), ...(projectId ? { projectId } : {}) });
      addConversation(res.conversation);
      if (projectId) void refreshProjects();
      router.push(`/chat/${res.conversation.id}`);
    } catch { /* ignore */ }
  }

  async function moveConversation(id: string, projectId: string | null) {
    setMenu(null);
    try {
      await convApi.update(id, { projectId });
      updateConversation(id, { project_id: projectId });
      void refreshProjects();
    } catch { /* ignore */ }
  }

  // an empty chat that was left is deleted for good (ChatWindow): the row folds away like an archived one
  useEffect(() => {
    const onDiscarded = (e: Event) => {
      const id = (e as CustomEvent<{ id: string }>).detail?.id;
      if (!id) return;
      setLeaving((s) => new Set(s).add(id));
      window.setTimeout(() => {
        useChatStore.getState().removeConversation(id);
        setLeaving((s) => { const n = new Set(s); n.delete(id); return n; });
        void refreshProjects();
      }, 220);
    };
    window.addEventListener('cc:conv-discarded', onDiscarded);
    return () => window.removeEventListener('cc:conv-discarded', onDiscarded);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** archive or restore: the row folds away first (220 ms), then the store follows; archiving offers an undo */
  async function setArchived(id: string, archive: boolean, fromUndo = false) {
    setMenu(null);
    try {
      await (archive ? convApi.archive(id) : convApi.restore(id));
    } catch { return; }
    setLeaving((s) => new Set(s).add(id));
    window.setTimeout(() => {
      updateConversation(id, { status: archive ? 'archived' : 'active', archived_at: archive ? new Date().toISOString() : null });
      setLeaving((s) => { const n = new Set(s); n.delete(id); return n; });
    }, 220);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    if (archive && !fromUndo) {
      setToast({ id, kind: 'archived', shown: true });
      toastTimer.current = window.setTimeout(() => setToast((x) => (x ? { ...x, shown: false } : x)), 5000);
    } else {
      setToast((x) => (x ? { ...x, shown: false } : x));
    }
    void convApi.list().then((r) => useChatStore.getState().setUnread(r.unread_total ?? 0, r.unread_projects ?? {}, r.unread_auto ?? 0, r.unread_teams ?? 0, r.unread_admin ?? 0)).catch(() => {});
  }

  async function deleteConversation(e: React.SyntheticEvent | null, id: string, title: string, confirmed = false) {
    e?.preventDefault();
    e?.stopPropagation();
    if (!confirmed && !confirm(t('confirmDelete', { title }))) return;
    try {
      await convApi.delete(id);
      removeConversation(id);
      if (pathname === `/chat/${id}`) router.push('/chat');
    } catch { /* ignore */ }
  }

  // Phones have no hover (the ... button): hold a row for its menu; right-click does the same on desktop
  const press = useRef<{ timer: number | null; fired: boolean }>({ timer: null, fired: false });
  function startPress(id: string, x: number, y: number) {
    press.current.fired = false;
    press.current.timer = window.setTimeout(() => {
      press.current.fired = true;
      navigator.vibrate?.(12);
      setMenu({ id, x, y, view: 'main' });
    }, 550);
  }
  function cancelPress() {
    if (press.current.timer) window.clearTimeout(press.current.timer);
    press.current.timer = null;
  }

  const needle = search.trim().toLowerCase();
  const matches = (c: (typeof conversations)[number]) => !needle || c.title.toLowerCase().includes(needle) || (c.last_message?.preview ?? '').toLowerCase().includes(needle);
  // project chats live in their project; the general list only shows them in search results (with the project chip)
  // tabs: Chats (active, not automatic), Automatisch (active, automatic), Archief (archived); search stays within the tab
  const inTab = (c: (typeof conversations)[number]) =>
    listSub === 'archive' ? c.status === 'archived'
    : c.status !== 'archived' && (listSub === 'auto' ? c.list_kind === 'auto' && !c.action_needed : c.list_kind !== 'auto' || !!c.action_needed);
  const general = conversations.filter((c) => inTab(c) && (listSub !== 'chats' || !c.project_id || !!needle))
    .sort((a, b) => (listSub === 'chats' ? Number(!!b.action_needed) - Number(!!a.action_needed) : 0)); // 'Actie nodig' on top (stable)
  const visible = general.filter((c) => matches(c) && !leaving.has(c.id));
  // content-only hits sit under the title hits (those are in `visible` already); other tabs get a label
  const shownIds = new Set(visible.map((c) => c.id));
  const contentOnly = needle.length >= 3 ? contentHits.filter((h) => !shownIds.has(h.id)) : [];
  const hitLabel = (h: ContentHit) => h.status === 'archived' ? t('tabArchive') : h.project_id ? (projects.find((p) => p.id === h.project_id)?.name ?? t('tabProject')) : h.list_kind === 'auto' ? t('tabAuto') : '';
  const projectMatches = (p: Project) => !needle || p.name.toLowerCase().includes(needle);
  const projectVisible = projects.filter(projectMatches);
  const projectChats = conversations.filter((c) => c.project_id === shownProject?.id && c.status !== 'archived');
  const projectById = (id?: string | null) => projects.find((p) => p.id === id);
  const menuConv = menu ? conversations.find((c) => c.id === menu.id) : null;

  function openMenuFromButton(e: React.MouseEvent<HTMLElement>, id: string) {
    e.preventDefault();
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    setMenu(menu?.id === id ? null : { id, x: r.right, y: r.bottom + 4, view: 'main' });
  }

  function chatRow(conv: (typeof conversations)[number], i: number, folded: boolean) {
    const last = conv.last_message;
    const proj = projectById(conv.project_id);
    const rowAgent = conv.agent_id ? findAgent(chatAgents, conv.agent_id) : undefined;
    // unread = server state; never on the open chat and not while a run is going on (the busy text wins)
    const isBusy = busyIds.has(conv.id) && activeId !== conv.id;
    const needs = !!conv.action_needed && activeId !== conv.id;
    const isUnread = !!conv.is_unread && activeId !== conv.id && !needs;
    const srcIcon = conv.list_kind === 'auto' ? (conv.source === 'task' ? NavIcons.tasks : conv.source === 'telegram' ? NavIcons.send : conv.source === 'whatsapp' ? NavIcons.whatsapp : null) : null;
    return (
      // all rows stay in the list: a search folds the others away and opens them again smoothly
      <div key={conv.id} className={clsx('conv-row', (folded || leaving.has(conv.id)) && 'conv-row-hidden')} inert={folded || leaving.has(conv.id) || undefined}>
      <div>
      {/* rows slide in one after another when the list first appears (first screenful only) */}
      <SwipeRow title={conv.title} onDelete={() => deleteConversation(null, conv.id, conv.title, true)}>
      <div className={clsx('group relative', !entered && 'wa-row-in')} style={{ '--i': Math.min(i, 14) } as React.CSSProperties}>
        <Link
          href={`/chat/${conv.id}`}
          title={`${conv.title} · ${formatDistanceToNow(new Date(conv.updated_at), { addSuffix: true, locale: loc })}`}
          className={clsx('wa-row flex items-center gap-3 pl-4', needs && 'needs', needs && conv.action_kind === 'error' && 'needs-err', variant === 'pane' && activeId === conv.id && 'wa-row-on')}
          onTouchStart={(e) => startPress(conv.id, e.touches[0]?.clientX ?? 0, e.touches[0]?.clientY ?? 0)}
          onTouchMove={cancelPress}
          onTouchEnd={cancelPress}
          onContextMenu={(e) => { e.preventDefault(); cancelPress(); setMenu({ id: conv.id, x: e.clientX, y: e.clientY, view: 'main' }); }}
          onClick={(e) => { if (press.current.fired) { e.preventDefault(); press.current.fired = false; } }}
        >
          {rowAgent
            ? <AgentAvatar name={rowAgent.name} avatar={rowAgent.avatar} color={rowAgent.color} busy={busyIds.has(conv.id)} who={busyWho[conv.id]} className="w-12 h-12 text-base" />
            : <ConvAvatar id={conv.id} title={conv.title} avatar={conv.avatar} busy={busyIds.has(conv.id)} who={busyWho[conv.id]} />}
          {/* Fixed time column, so every title and preview ends at the same x */}
          <span className="wa-row-text flex-1 min-w-0 self-stretch grid grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_auto] content-center gap-x-2 gap-y-0.5 pr-4">
            <span className={clsx('conv-title truncate text-[15px] leading-5 text-(--text)', isUnread && 'is-unread')}>{rowAgent && <span className="font-medium mr-1.5" style={{ color: rowAgent.color }}>{rowAgent.name} ·</span>}{conv.title}</span>
            <span className={clsx('conv-time text-right text-xs leading-5 text-(--muted) whitespace-nowrap shrink-0 min-w-[3.4rem] tabular-nums', isUnread && 'is-unread')}>{timeLabel(conv.updated_at, t('yesterday'), loc)}</span>
            <span className="col-span-2 flex items-center gap-1.5 min-w-0 text-[13.5px] leading-5 text-(--muted) [@media(hover:hover)]:pr-8">
              {srcIcon && <span className="shrink-0 inline-flex text-(--muted)" title={t(`source_${conv.source}`)}>{srcIcon('w-[13px] h-[13px]')}</span>}
              {proj && <span className="proj-chip shrink-0" title={proj.name} style={{ '--pc': projectColor(proj.color) } as React.CSSProperties}>{NavIcons.folder('w-3 h-3')}</span>}
              <span className={clsx('conv-preview truncate', isUnread && 'is-unread')}>
                {isBusy
                  ? (busyWho[conv.id]?.length ? <BusyNames who={busyWho[conv.id]} baseColor={rowAgent?.color} /> : <span className="conv-busy-text">{t('busy')}</span>)
                  : last
                  ? <>{last.role === 'user' && <span>{t('you')}</span>}{last.preview || t('usedTools')}</>
                  : t('noMessages')}
              </span>
              {needs && <span className="needs-badge ml-auto" role="img" title={t(conv.action_kind === 'error' ? 'actionErrorHint' : 'actionQuestionHint')} aria-label={t(conv.action_kind === 'error' ? 'actionErrorHint' : 'actionQuestionHint')}>{conv.action_kind === 'error' ? NavIcons.alert('w-[11px] h-[11px]') : NavIcons.chat('w-[11px] h-[11px]')}{t('actionNeeded')}</span>}
              <span className={`unread-dot ${needs ? 'ml-2' : 'ml-auto'} shrink-0`} data-on={isUnread && !isBusy ? 'true' : 'false'} role={isUnread && !isBusy ? 'img' : undefined}
                aria-hidden={isUnread && !isBusy ? undefined : true} aria-label={isUnread && !isBusy ? t('newMessages', { n: conv.unread_messages || 1 }) : undefined}
                title={isUnread && !isBusy ? t('newMessages', { n: conv.unread_messages || 1 }) : undefined} />
            </span>
          </span>
        </Link>
        <button
          onClick={(e) => openMenuFromButton(e, conv.id)}
          title={t('moreFor', { title: conv.title })}
          aria-label={t('moreFor', { title: conv.title })}
          aria-haspopup="menu"
          className="absolute right-2 bottom-2.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity
                     w-7 h-7 flex items-center justify-center rounded-lg text-(--muted) hover:text-(--text) hover:bg-(--card-bg)"
        >
          {NavIcons.dots('w-4 h-4')}
        </button>
      </div>
      </SwipeRow>
      </div>
      </div>
    );
  }

  const countLabel = (n: number) => (n === 1 ? t('chatCountOne') : t('chatCount', { n }));
  const inProject = !!openProjectId;

  return (
    <section ref={variant === 'pane' ? col.ref : undefined} aria-label={t('list')} className={clsx('flex flex-col h-full min-h-0 overflow-hidden', variant === 'pane' ? 'wa-pane wa-pane-rs shrink-0 relative' : 'w-full')}
      style={variant === 'pane' && col.width ? ({ '--cl-w': `${col.width}px` } as React.CSSProperties) : undefined}>
      <div className="pv-viewport flex-1 min-h-0 relative overflow-hidden">
        <div className={clsx('pv-track', inProject && 'pv-open')}>

          {/* ── pane 1: Chats / Projecten ── */}
          <div className="pv-pane" inert={inProject || undefined} aria-hidden={inProject || undefined}>
            <div className="flex items-center justify-between gap-2 pl-4 pr-3 pb-3" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 14px)' }}>
              <h1 className="font-bold text-(--text) text-[22px] tracking-tight">{t('title')}</h1>
              <div className="flex items-center gap-2">
                <div ref={plusRef} className="relative">
                  <button onClick={() => void newConversation()} title={t('newChat')} aria-label={t('newChat')}
                    className="wa-new w-10 h-10 shrink-0 rounded-full flex items-center justify-center">
                    {NavIcons.plus('w-5 h-5')}
                  </button>
                </div>
              </div>
            </div>

            <div className="px-4 pb-3">
              <label className="wa-search flex items-center gap-3 w-full px-4 h-10 text-sm text-(--text) cursor-text">
                <span className="text-(--muted)">{NavIcons.search('w-4 h-4')}</span>
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={listTab === 'projects' ? t('searchProjects') : t('search')}
                  aria-label={t('searchLabel')}
                  autoComplete="off"
                  className="w-full bg-transparent text-sm text-(--text) placeholder:text-(--muted) focus:outline-none"
                />
              </label>
            </div>

            {listTab === 'chats' && (
              <div className="px-4 pb-3">
                <div className="seg seg-3" role="tablist" aria-label={t('list')}>
                  <span className="seg-ind" style={{ transform: `translateX(${['chats', 'auto', 'archive'].indexOf(listSub) * 100}%)` }} aria-hidden />
                  {(['chats', 'auto', 'archive'] as const).map((k) => (
                    <button key={k} role="tab" aria-selected={listSub === k} className={clsx('seg-btn', listSub === k && 'seg-btn-on')} onClick={() => setListSub(k)}>
                      {t(`tab_${k}`)}
                      {k === 'auto' && <span className="seg-badge" data-on={unreadAuto > 0 ? 'true' : 'false'} aria-hidden={unreadAuto > 0 ? undefined : true}
                        aria-label={unreadAuto > 0 ? t('unreadCount', { n: unreadAuto }) : undefined}><span className="unread-badge" role="img" aria-label={t('unreadCount', { n: unreadAuto })}>{unreadAuto > 99 ? '99+' : unreadAuto}</span></span>}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {listTab === 'chats' && listSub === 'chats' && <AgentStrip recentAgentIds={recentAgentIds} />}

            {listTab === 'chats' ? (
              <div key={`chats-${listSub}`} className="wa-list flex-1 overflow-y-auto overscroll-contain pv-fade">
                <div className={clsx('conv-row', (visible.length > 0 || contentOnly.length > 0) && 'conv-row-hidden')}>
                  <div>
                    {needle ? (
                      <p className="text-(--muted) text-xs text-center py-8 px-4">{t('nothingFound')}</p>
                    ) : listSub === 'chats' ? (
                      <p className="text-(--muted) text-xs text-center py-8 px-4">{t('empty')}</p>
                    ) : (
                      <div className="text-center py-10 px-6">
                        <span className="proj-empty-ic">{listSub === 'auto' ? NavIcons.tasks('w-6 h-6') : NavIcons.archive('w-6 h-6')}</span>
                        <p className="text-(--text) text-[15px] font-medium mt-3">{t(`empty_${listSub}_title`)}</p>
                        <p className="text-(--muted) text-[13px] leading-5 mt-1">{t(`empty_${listSub}_text`)}</p>
                      </div>
                    )}
                  </div>
                </div>
                {general.map((conv, i) => chatRow(conv, i, !matches(conv)))}
                {contentOnly.length > 0 && (
                  <div role="region" aria-label={t('inMessages')}>
                    <p className="px-4 pt-3 pb-1 text-[11.5px] uppercase tracking-wide text-(--muted)">{t('inMessages')}</p>
                    {contentOnly.map((h, i) => {
                      const label = hitLabel(h);
                      const at = h.snippet.toLowerCase().indexOf(h.hit.toLowerCase());
                      return (
                        <Link key={h.id} href={`/chat/${h.id}`} style={{ '--i': i } as React.CSSProperties}
                          className={clsx('wa-row wa-row-in block pl-4 pr-4 py-2.5', variant === 'pane' && activeId === h.id && 'wa-row-on')}>
                          <span className="flex items-baseline gap-2 min-w-0">
                            <span className="truncate text-[15px] leading-5 text-(--text)">{h.title || t('untitled')}</span>
                            {label && <span className="shrink-0 ml-auto text-[11.5px] leading-5 text-(--muted)">{label}</span>}
                          </span>
                          <span className="block text-[13.5px] leading-5 text-(--muted) line-clamp-2 break-words">
                            {at >= 0 ? <>{h.snippet.slice(0, at)}<mark className="bg-transparent text-(--text) font-medium">{h.snippet.slice(at, at + h.hit.length)}</mark>{h.snippet.slice(at + h.hit.length)}</> : h.snippet}
                          </span>
                        </Link>
                      );
                    })}
                  </div>
                )}
                {variant === 'page' && visible.length > 0 && (
                  <p className="text-[11.5px] text-(--muted) text-center py-4 px-6">{t('holdToDelete')}</p>
                )}
              </div>
            ) : (
              <div key="projects" className="wa-list flex-1 overflow-y-auto overscroll-contain px-3 pt-1 pb-4 pv-fade">
                {projectVisible.length === 0 && (
                  <div className="text-center py-8 px-4">
                    <span className="proj-empty-ic">{NavIcons.folder('w-6 h-6')}</span>
                    <p className="text-(--muted) text-[13px] leading-5 mt-3">{needle ? t('projectNothingFound') : t('noProjects')}</p>
                    {!needle && <button className="pd-btn pd-btn-primary mt-4 mx-auto" onClick={() => setDialog('new')}>{t('createProject')}</button>}
                  </div>
                )}
                {projectVisible.map((p, i) => (
                  <button key={p.id} onClick={() => { setSearch(''); setListView('projects', p.id); }}
                    className={clsx('proj-card', !entered && 'wa-row-in')} style={{ '--i': Math.min(i, 14), '--pc': projectColor(p.color) } as React.CSSProperties}>
                    <ProjectTile color={p.color} icon={p.icon} size={44} />
                    <span className="min-w-0 flex-1 text-left">
                      <span className="block truncate text-[15px] font-medium leading-5 text-(--text)">{p.name}</span>
                      <span className="block truncate text-[13px] leading-5 text-(--muted)">
                        {p.chat_count > 0
                          ? <>{countLabel(p.chat_count)}{p.last_activity && <> · {t('lastActivity', { time: timeLabel(p.last_activity, t('yesterday'), loc) })}</>}</>
                          : t('noChatsYet')}
                      </span>
                    </span>
                    {unreadProjects[p.id] > 0 && <span className="unread-badge" aria-label={t('unreadCount', { n: unreadProjects[p.id] })}>{unreadProjects[p.id]}</span>}
                    {p.members && <AvatarStack members={p.members} />}
                    <span className="text-(--muted) rotate-180">{NavIcons.back('w-4 h-4')}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* ── pane 2: the open project ── */}
          <div className="pv-pane" inert={!inProject || undefined} aria-hidden={!inProject || undefined}>
            {shownProject && (
              <>
                <div className="flex items-center gap-1.5 pl-2 pr-3 pb-3" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 14px)' }}>
                  <button onClick={() => setListView('projects', null)} aria-label={t('back')} title={t('back')} className="pv-icon-btn">
                    {NavIcons.back('w-5 h-5')}
                  </button>
                  <ProjectTile color={shownProject.color} icon={shownProject.icon} size={32} />
                  <div className="min-w-0 flex-1 pl-1">
                    <h1 className="truncate font-bold text-(--text) text-[19px] leading-6 tracking-tight">{shownProject.name}</h1>
                    <p className="truncate text-xs leading-4 text-(--muted)">{countLabel(projectChats.length)}</p>
                  </div>
                  {shownProject.members && <AvatarStack members={shownProject.members} className="mr-1" />}
                  <button onClick={() => setShareOpen(true)} aria-label={t('share')} title={t('share')} className="pv-icon-btn">
                    {NavIcons.users('w-5 h-5')}
                  </button>
                  <button onClick={() => setDialog('edit')} aria-label={t('projectSettings')} title={t('projectSettings')} className="pv-icon-btn">
                    {NavIcons.gear('w-5 h-5')}
                  </button>
                  <button onClick={() => void newConversation(shownProject.id)} title={t('newChatInProject')} aria-label={t('newChatInProject')}
                    className="wa-new w-10 h-10 shrink-0 rounded-full flex items-center justify-center">
                    {NavIcons.plus('w-5 h-5')}
                  </button>
                </div>
                <div className="wa-list flex-1 overflow-y-auto overscroll-contain">
                  {projectChats.length === 0
                    ? <p className="text-(--muted) text-[13px] leading-5 text-center py-10 px-6">{t('emptyProject')}</p>
                    : projectChats.map((conv, i) => chatRow(conv, i, false))}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* chat menu: popover on desktop, bottom sheet on phones */}
      {avatarFor && (() => { const c = conversations.find((x) => x.id === avatarFor); return c ? (
        <AvatarDialog conv={c} onClose={() => setAvatarFor(null)} onSaved={(avatar) => updateConversation(c.id, { avatar })} />
      ) : null; })()}
      {menu && menuConv && createPortal(
        <div className="cm-root">
          <div className="cm-backdrop" onMouseDown={() => setMenu(null)} />
          <div data-chat-menu role="menu" className="cm"
            style={{ '--x': `${Math.min(menu.x, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 248)}px`, '--y': `${Math.min(menu.y, (typeof window !== 'undefined' ? window.innerHeight : 800) - 300)}px` } as React.CSSProperties}>
            <p className="cm-title truncate">{menuConv.title}</p>
            {menu.view === 'main' ? (
              <>
                <button role="menuitem" className="pm-item" onClick={() => setMenu({ ...menu, view: 'move' })}>
                  {NavIcons.folder('w-[18px] h-[18px]')}<span className="flex-1 text-left">{t('moveToProject')}</span>
                  <span className="rotate-180 text-(--muted)">{NavIcons.back('w-4 h-4')}</span>
                </button>
                <button role="menuitem" className="pm-item" onClick={() => setMenu({ ...menu, view: 'rename' })}>
                  {NavIcons.pencil('w-[18px] h-[18px]')}<span>{t('renameChat')}</span>
                </button>
                <button role="menuitem" className="pm-item" onClick={() => { setMenu(null); setAvatarFor(menuConv.id); }}>
                  {NavIcons.chat('w-[18px] h-[18px]')}<span>{t('changeAvatar')}</span>
                </button>
                <button role="menuitem" className="pm-item" onClick={() => void setArchived(menuConv.id, menuConv.status !== 'archived')}>
                  {(menuConv.status === 'archived' ? NavIcons.restore : NavIcons.archive)('w-[18px] h-[18px]')}<span>{menuConv.status === 'archived' ? t('restore') : t('archive')}</span>
                </button>
                <button role="menuitem" className="pm-item pm-item-danger" onClick={(e) => { setMenu(null); void deleteConversation(e, menuConv.id, menuConv.title); }}>
                  {NavIcons.trash('w-[18px] h-[18px]')}<span>{t('delete')}</span>
                </button>
              </>
            ) : menu.view === 'rename' ? (
              <>
                <button role="menuitem" className="pm-item pm-item-sub" onClick={() => setMenu({ ...menu, view: 'main' })}>
                  {NavIcons.back('w-[18px] h-[18px]')}<span>{t('renameChat')}</span>
                </button>
                <ChatRenameForm id={menuConv.id} title={menuConv.title} onDone={() => setMenu(null)} className="px-2 pb-1 pt-1" />
              </>
            ) : (
              <>
                <button role="menuitem" className="pm-item pm-item-sub" onClick={() => setMenu({ ...menu, view: 'main' })}>
                  {NavIcons.back('w-[18px] h-[18px]')}<span>{t('moveToProject')}</span>
                </button>
                <div className="cm-scroll">
                  {menuConv.project_id && (
                    <button role="menuitem" className="pm-item" onClick={() => void moveConversation(menuConv.id, null)}>
                      {NavIcons.chat('w-[18px] h-[18px]')}<span>{t('removeFromProject')}</span>
                    </button>
                  )}
                  {projects.length === 0 && <p className="text-(--muted) text-[13px] px-3 py-3">{t('noProjectYet')}</p>}
                  {projects.map((p) => (
                    <button key={p.id} role="menuitemradio" aria-checked={menuConv.project_id === p.id} disabled={menuConv.project_id === p.id}
                      className="pm-item" onClick={() => void moveConversation(menuConv.id, p.id)}>
                      <ProjectTile color={p.color} icon={p.icon} size={24} /><span className="flex-1 text-left truncate">{p.name}</span>
                      {menuConv.project_id === p.id && <span className="text-(--accent)">{NavIcons.check('w-4 h-4')}</span>}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>,
        document.body,
      )}

      {toast && createPortal(
        <div className="arch-toast" data-shown={toast.shown ? 'true' : 'false'} role="status" onTransitionEnd={() => { if (!toast.shown) setToast(null); }}>
          <span>{t('archivedToast')}</span>
          <button onClick={() => void setArchived(toast.id, false, true)}>{t('undo')}</button>
        </div>,
        document.body,
      )}

      {shareOpen && shownProject && (
        <ShareDialog project={shownProject} onClose={() => setShareOpen(false)} onChanged={() => void refreshProjects()}
          onLeft={() => { setListView('projects', null); void refreshProjects(); void convApi.list().then((r) => useChatStore.getState().setConversations(r.conversations)).catch(() => {}); }} />
      )}

      {dialog && (
        <ProjectDialog
          project={dialog === 'edit' ? shownProject : null}
          onClose={() => setDialog(null)}
          onSaved={(p) => {
            void refreshProjects();
            if (dialog === 'new') { setListView('projects', p.id); }
          }}
          onDeleted={() => { setListView('projects', null); void refreshProjects(); void convApi.list().then((r) => useChatStore.getState().setConversations(r.conversations)).catch(() => {}); }}
        />
      )}
      {variant === 'pane' && <ResizeHandle label={t('resize')} dragging={col.dragging} width={col.width} {...col.handleProps} />}
    </section>
  );
}
