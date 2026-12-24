'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import clsx from 'clsx';
import { useChatStore, useAuthStore } from '@/lib/store';
import { conversations as convApi, projectsApi, teamsApi } from '@/lib/api';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import ProjectDialog, { ProjectTile } from '@/components/ProjectDialog';
import AvatarStack from '@/components/AvatarStack';
import ConvAvatar, { BusyNames } from '@/components/ConvAvatar';
import { useBusyConversations, useBusyWho } from '@/lib/useBusyConversations';
import UserAvatar from '@/components/UserAvatar';
import MobileTopBar from '@/components/MobileTopBar';
import ProjectGlyph, { InheritBar } from './ProjectGlyph';
import ProjectSettings from './ProjectSettings';
import TeamProjectLinksTab from './TeamProjectLinks';
import SwipeRow from '@/components/SwipeRow';
import TeamMembers, { inviteFocus } from './TeamMembers';
import TeamFiles, { useTeamFiles } from './TeamFiles';
import TeamKnowledge from './TeamKnowledge';
import TeamLinks from './TeamLinks';
import { TeamMenu, TeamDeleteDialog } from './TeamDelete';
import TeamChatMenu, { useChatPress, type ChatMenuState } from './TeamChatMenu';
import type { Project, Team, TeamProjectDetail } from '@/types';

type Tab = 'chats' | 'files' | 'knowledge' | 'links' | 'members';

/** One team or one project of a team (?p=): header, tabs, chat list and the open chat. */
export default function TeamView({ children }: { children: React.ReactNode }) {
  const t = useTranslations('teams');
  const router = useRouter();
  const pathname = usePathname() ?? '';
  const sp = useSearchParams();
  const [, , teamId, convId] = pathname.split('/');
  const team = useChatStore((s) => s.teams.find((x) => x.id === teamId));
  const setTeams = useChatStore((s) => s.setTeams);
  const conversations = useChatStore((s) => s.conversations);
  const addConversation = useChatStore((s) => s.addConversation);
  const tab = (sp.get('tab') as Tab) || 'chats';
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<TeamProjectDetail | null>(null);
  const [pSettings, setPSettings] = useState(false);
  const [project, setProject] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState(false);
  const me = useAuthStore((s) => s.user?.id);
  const [q, setQ] = useState('');
  const [chatMenu, setChatMenu] = useState<ChatMenuState | null>(null);
  const { rowProps } = useChatPress(setChatMenu);
  const [unread, setUnread] = useState<Record<string, number>>({});
  const busyIds = useBusyConversations();
  const busyWho = useBusyWho();
  const fs = useTeamFiles(teamId);
  const claudeBusy = fs.tk?.status === 'running' || fs.tk?.status === 'paused';

  const manage = team?.role === 'owner' || team?.role === 'admin';
  const conv = convId ? conversations.find((c) => c.id === convId) : undefined;
  // the scope: the team itself (null) or one of its projects; inside a chat the chat decides
  const wantTp = convId ? (conv?.team_project_id ?? null) : sp.get('p');
  const proj = team?.projects.find((p) => p.id === wantTp);
  const tp = proj?.id ?? null;
  const chats = conversations.filter((c) => c.project_id === teamId && (c.team_project_id ?? null) === tp);
  const needle = q.trim().toLowerCase();
  const shown = needle ? chats.filter((c) => c.title.toLowerCase().includes(needle) || (c.last_message?.preview ?? '').toLowerCase().includes(needle)) : chats;
  // writer or team owner: the same rule as the backend
  const canEdit = (c: { user_id?: string }) => team?.role === 'owner' || (!!me && c.user_id === me);
  const menuConv = chatMenu ? chats.find((c) => c.id === chatMenu.id) : undefined;

  const loadDetail = useCallback(() => {
    if (!teamId || !tp) { setDetail(null); return; }
    teamsApi.projects.get(teamId, tp).then(setDetail).catch(() => setDetail(null));
  }, [teamId, tp]);
  useEffect(() => { loadDetail(); }, [loadDetail]);

  useEffect(() => {
    if (!teamId) return;
    projectsApi.unread().then((r) => setUnread(r.unread ?? {})).catch(() => {});
  }, [teamId, conversations]);

  // the open chat was deleted (by the owner or the writer, seen through the list refresh): back to the channel
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!convId) { seen.current = null; return; }
    if (conv) { seen.current = convId; return; }
    if (seen.current === convId && teamId) { seen.current = null; router.replace(`/teams/${teamId}`); }
  }, [convId, conv, teamId, router]);

  async function reload() {
    try { const r = await teamsApi.list(); setTeams(r.teams, r.mentions); } catch { /* ignore */ }
  }
  const href = (o: { tab?: Tab }) => {
    const p = new URLSearchParams();
    if (tp) p.set('p', tp);
    if (o.tab && o.tab !== 'chats') p.set('tab', o.tab);
    const s = p.toString();
    return `/teams/${teamId}${s ? `?${s}` : ''}`;
  };

  async function newChat() {
    if (busy || !team) return;
    setBusy(true);
    try {
      const res = await convApi.create({ title: t('newChat'), projectId: team.id, teamProjectId: tp ?? undefined, claudeMode: team.members.length > 1 ? 'mention' : 'always' });
      addConversation(res.conversation);
      router.push(`/teams/${team.id}/${res.conversation.id}`);
    } finally { setBusy(false); }
  }
  async function openSettings() {
    try { const p = (await projectsApi.list()).projects.find((x) => x.id === teamId); if (p) setProject(p); } catch { /* ignore */ }
  }

  async function deleteChat(id: string) {
    try { await convApi.delete(id); useChatStore.getState().removeConversation(id); if (id === convId) router.replace(href({})); } catch { /* ignore */ }
  }

  if (!team) return <div className="flex-1" aria-busy />;
  const memberCount = proj && detail ? (detail.restricted ? detail.memberIds.length : team.members.length) : team.members.length;
  const tabs: Array<{ id: Tab; label: string; count?: number }> = [
    { id: 'chats', label: t('tabChats') }, { id: 'files', label: t('tabFiles') }, { id: 'knowledge', label: t('tabKnowledge') },
    { id: 'links', label: t('tabLinks') }, { id: 'members', label: t('tabMembers'), count: memberCount },
  ];
  const inConv = !!convId && tab === 'chats';

  return (
    <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
      {inConv && (
        <MobileTopBar back={{ href: href({}), label: t('back') }}>
          {conv && <ConvAvatar id={conv.id} title={conv.title} avatar={conv.avatar} busy={busyIds.has(conv.id)} who={busyWho[conv.id]} className="w-9 h-9 text-xs" />}
          <div className="min-w-0">
            <h1 className="truncate text-[16px] font-semibold text-(--text) leading-5">{conv?.title ?? t('newChat')}</h1>
            <p className="truncate text-[12px] text-(--muted) leading-4">{proj ? `${team.name} / ${proj.name}` : team.name}</p>
          </div>
        </MobileTopBar>
      )}
      <div className={clsx('shrink-0', inConv && 'hidden md:block')}>
        <div className="tm-head">
          <Link href="/teams" aria-label={t('back')} className="md:hidden w-10 h-10 -ml-2 shrink-0 flex items-center justify-center rounded-full text-(--accent) active:bg-(--input)">{NavIcons.back('w-6 h-6')}</Link>
          {proj
            ? <ProjectGlyph color={team.color} lock={proj.restricted} big />
            : <><span className="md:hidden flex"><ProjectTile color={team.color} icon={team.icon} size={38} /></span><span className="hidden md:flex"><ProjectTile color={team.color} icon={team.icon} size={44} /></span></>}
          <div className="min-w-0 flex-1">
            <h1 className="tm-head-h"><span className="truncate font-bold text-(--text) tm-head-title tracking-tight">{proj ? proj.name : team.name}</span><span className="tm-kind">{proj ? t('kindProject') : t('kindTeam')}</span></h1>
            <p className="tm-head-sub truncate text-(--muted)">{proj
              ? <><Link href={`/teams/${team.id}`} className="tm-crumb-link"><ProjectTile color={team.color} icon={team.icon} size={16} /> {team.name}</Link>{' · '}{`${chats.length === 1 ? t('chatOne') : t('chatsN', { n: chats.length })} · ${proj.restricted ? t('restrictedLabel') : t('accessAll')}`}</>
              : `${team.members.length === 1 ? t('memberOne') : t('memberCount', { n: team.members.length })} · ${t(team.role === 'owner' ? 'roleOwner' : team.role === 'admin' ? 'roleAdmin' : 'roleMember')}`}</p>
          </div>
          <AvatarStack members={team.members.map((m) => ({ ...m, is_owner: false }))} className="hidden sm:inline-flex" />
          {manage && !proj && <Link href={href({ tab: 'members' })} onClick={() => { inviteFocus.pending = true; window.dispatchEvent(new Event('cc:invite-focus')); }} className="pd-btn tm-invite-txt">{t('invite')}</Link>}
          {manage && !proj && <Link href={href({ tab: 'members' })} onClick={() => { inviteFocus.pending = true; window.dispatchEvent(new Event('cc:invite-focus')); }} aria-label={t('invite')} title={t('invite')} className="pv-icon-btn tm-invite-ic"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M19 8v6M22 11h-6" /></svg></Link>}
          {proj && manage && <button onClick={() => setPSettings(true)} aria-label={t('projSettings')} title={t('projSettings')} className="pv-icon-btn">{NavIcons.gear('w-5 h-5')}</button>}
          {!proj && manage && team.role !== 'owner' && <button onClick={openSettings} aria-label={t('settings')} title={t('settings')} className="pv-icon-btn">{NavIcons.gear('w-5 h-5')}</button>}
          {!proj && team.role === 'owner' && <TeamMenu onSettings={() => void openSettings()} onDelete={() => setDeleting(true)} />}
        </div>
        <div className="tm-tabs" role="tablist" aria-label={t('tabsLabel')}>
          {tabs.map((x) => (
            <Link key={x.id} role="tab" aria-selected={tab === x.id} href={href({ tab: x.id })} className={clsx('tm-tab', tab === x.id && 'tm-tab-on')}>
              {x.label}{x.count !== undefined && <span className="tm-pill">{x.count}</span>}{x.id === 'files' && claudeBusy && <i className="tm-tab-dot" role="img" aria-label={t('files.dotLabel')} />}
            </Link>
          ))}
        </div>
      </div>

      {tab === 'chats' && (
        <div className="flex-1 min-h-0 flex relative">
          <div className={clsx('tm-list', 'flex flex-col', inConv && 'hidden md:flex')}>
            {chats.length > 4 && (
              <label className="wa-search flex items-center gap-3 mx-2 mb-2 px-4 h-10 text-sm text-(--text) cursor-text">
                <span className="text-(--muted)">{NavIcons.search('w-4 h-4')}</span>
                <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('chatSearch')} aria-label={t('chatSearch')} className="flex-1 min-w-0 bg-transparent outline-none placeholder:text-(--muted)" />
              </label>
            )}
            <div className="tm-rows flex-1 min-h-0 overflow-y-auto pb-24 md:pb-4">
              {chats.length === 0 && <p className="tm-fade text-(--muted) text-[13px] text-center py-8 px-4">{t('noChats')}</p>}
              {chats.length > 0 && shown.length === 0 && <p className="tm-fade text-(--muted) text-[13px] text-center py-8 px-4">{t('chatNoMatch')}</p>}
              {shown.map((c, i) => (
                <SwipeRow key={c.id} title={c.title} disabled={!canEdit(c)} onDelete={() => deleteChat(c.id)}>
                <div className="group relative">
                <Link href={`/teams/${team.id}/${c.id}`} aria-current={c.id === convId ? 'page' : undefined}
                  className={clsx('tm-row', canEdit(c) && 'tm-row-more', c.id === convId && 'tm-row-on')} style={{ '--i': Math.min(i, 12) } as React.CSSProperties}
                  {...(canEdit(c) ? rowProps(c.id) : {})}>
                  <ConvAvatar id={c.id} title={c.title} avatar={c.avatar} busy={busyIds.has(c.id)} who={busyWho[c.id]} className="w-10 h-10 text-sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14.5px] font-semibold text-(--text)">{c.title}</span>
                    {busyIds.has(c.id) && busyWho[c.id]?.length
                      ? <span className="flex truncate text-[12.5px] text-(--muted)"><BusyNames who={busyWho[c.id]} /></span>
                      : c.last_message?.preview && <span className="block truncate text-[12.5px] text-(--muted)">{c.last_message.preview}</span>}
                  </span>
                  {unread[c.id] > 0 && <span className="unread-badge">{unread[c.id]}</span>}
                </Link>
                {canEdit(c) && (
                  <button onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setChatMenu(chatMenu?.id === c.id ? null : { id: c.id, x: r.right, y: r.bottom + 4 }); }}
                    title={t('chatMore', { title: c.title })} aria-label={t('chatMore', { title: c.title })} aria-haspopup="menu"
                    className="tm-more hidden md:flex absolute right-2 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity w-7 h-7 items-center justify-center rounded-lg text-(--muted) hover:text-(--text) hover:bg-(--card-bg)">
                    {NavIcons.dots('w-4 h-4')}
                  </button>
                )}
                </div>
                </SwipeRow>
              ))}
              {chats.some(canEdit) && <p className="md:hidden text-[11.5px] text-(--muted) text-center py-4 px-6">{t('chatHold')}</p>}
            </div>
            <button className="tm-fab md:hidden" onClick={newChat} disabled={busy}>{NavIcons.plus('w-5 h-5')}{t('newChat')}</button>
            <div className="hidden md:block p-2 border-t border-(--border)">
              <button className="pd-btn pd-btn-primary w-full justify-center" onClick={newChat} disabled={busy}>{NavIcons.plus('w-4 h-4')}{t('newChat')}</button>
            </div>
          </div>
          <main key={convId ?? 'none'} className={clsx('flex-1 min-w-0 min-h-0 overflow-hidden', convId ? 'chat-in' : 'hidden md:flex')}>
            {convId ? children : (
              <div className="tm-soon flex-1"><span className="text-(--muted)">{NavIcons.chat('w-9 h-9')}</span><p className="text-[14px]">{t('pickChat')}</p></div>
            )}
          </main>
        </div>
      )}

      {chatMenu && menuConv && (
        <TeamChatMenu team={team as Team} conv={menuConv} menu={chatMenu} onClose={() => setChatMenu(null)}
          onDeleted={(id) => { if (id === convId) router.replace(href({})); }} />
      )}

      {tab === 'members' && !proj && <TeamMembers team={team as Team} onChanged={reload} />}
      {tab === 'members' && proj && (
        <div className="flex-1 min-h-0 overflow-y-auto"><div className="tm-wrap tm-fade">
          <InheritBar text={proj.restricted ? t('accessSel') : t('accessAll')} />
          {team.members.filter((m) => !detail?.restricted || detail.memberIds.includes(m.id)).map((m) => (
            <div key={m.id} className="tm-lrow"><span className="tm-mav"><UserAvatar user={{ avatar: m.avatar, name: m.name, email: m.id }} /></span><span className="min-w-0 flex-1 truncate">{m.name}</span></div>
          ))}
        </div></div>
      )}

      {tab === 'files' && <TeamFiles key={tp ?? 'team'} team={team as Team} fs={fs} tp={tp} folder={detail?.folder ?? null} scopeName={proj?.name ?? team.name} onFolder={loadDetail} />}

      {tab === 'knowledge' && <>{proj && <div className="tm-wrap !pb-0 !pt-3"><InheritBar text={t('projectInherits')} /></div>}<TeamKnowledge key={tp ?? 'team'} team={team as Team} tp={tp} /></>}

      {tab === 'links' && (proj ? <TeamProjectLinksTab teamId={team.id} tp={proj.id} manage={manage} /> : <TeamLinks team={team as Team} fs={fs} />)}

      {pSettings && proj && detail && (
        <ProjectSettings team={team as Team} detail={detail} onClose={() => setPSettings(false)} onSaved={() => { void reload(); loadDetail(); }}
          onDeleted={() => { setPSettings(false); router.replace(`/teams/${team.id}`); void reload(); void convApi.list().then((r) => useChatStore.getState().setConversations(r.conversations)).catch(() => {}); }} />
      )}

      {deleting && (
        <TeamDeleteDialog teamId={team.id} name={team.name} onClose={() => setDeleting(false)}
          onDeleted={() => { setDeleting(false); router.push('/teams'); void reload(); void convApi.list().then((r) => useChatStore.getState().setConversations(r.conversations)).catch(() => {}); }} />
      )}

      {project && (
        <ProjectDialog team hideDelete project={project} onClose={() => setProject(null)} onSaved={() => void reload()}
          onDeleted={() => { void reload(); router.push('/teams'); void convApi.list().then((r) => useChatStore.getState().setConversations(r.conversations)).catch(() => {}); }} />
      )}
    </div>
  );
}
