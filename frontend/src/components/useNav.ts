'use client';

import { useEffect } from 'react';
import { useAuthStore, useChatStore } from '@/lib/store';
import { useTranslations } from '@/lib/i18n';
import { NavIcons, settingsGroups, type NavItem } from '@/components/navItems';

let releaseInFlight = false;
/** Unread count of "Wat is nieuw" into the store: on mount and whenever the tab becomes visible again. */
function useReleaseUnread(enabled: boolean) {
  const setReleaseUnread = useChatStore((s) => s.setReleaseUnread);
  useEffect(() => {
    if (!enabled) return;
    const load = async () => {
      if (releaseInFlight || document.visibilityState !== 'visible') return;
      releaseInFlight = true;
      try {
        const res = await fetch('/api/release-notes', { credentials: 'include' });
        if (res.ok) setReleaseUnread(((await res.json()) as { unread?: number }).unread ?? 0);
      } catch { /* the dot is optional */ } finally { releaseInFlight = false; }
    };
    void load();
    document.addEventListener('visibilitychange', load);
    return () => document.removeEventListener('visibilitychange', load);
  }, [enabled, setReleaseUnread]);
}

/**
 * The main navigation, shared by the desktop rail and the phone tab bar so both always show the
 * same buttons: Chats, then every settings section except Profiel (that is the avatar).
 */
export function useNav(): { top: NavItem[]; groups: NavItem[][]; phoneItems: NavItem[] } {
  const user = useAuthStore((s) => s.user);
  const t = useTranslations('settings.layout');
  const n = useTranslations('nav');
  const mentions = useChatStore((s) => s.teamMentions);
  const unreadTeams = useChatStore((s) => s.unreadTeams);
  // Chats shows the loose and personal chats only; unread chats of Teams are on the Teams icon
  const unreadAdmin = useChatStore((s) => s.unreadAdmin);
  const unreadChats = Math.max(0, useChatStore((s) => s.unreadTotal) - unreadTeams - unreadAdmin);
  const teamBadge = Math.max(unreadTeams, mentions);
  const sb = useTranslations('sidebar');
  const all = settingsGroups(
    { profile: t('profile'), claudeCode: t('claudeCode'), connectors: t('connectors'), users: t('users'), n },
    user?.role === 'admin',
  );
  const groups = all
    .map((g) => g.items.filter((i) => i.href !== '/settings/profiel'))
    // the Admin-chat item sits inside the Beheer tile: badge on the child and on the tile itself (rail and phone show the tile)
    .map((items) => items.map((i) => {
      if (unreadAdmin <= 0 || !(i.href === '/settings/adminprompt' || i.children?.some((c) => c.href === '/settings/adminprompt'))) return i;
      const mark = { badge: unreadAdmin, badgeLabel: sb('unreadChats', { n: unreadAdmin }) };
      return { ...i, ...mark, ...(i.children ? { children: i.children.map((c) => (c.href === '/settings/adminprompt' ? { ...c, ...mark } : c)) } : {}) };
    }))
    .filter((items) => items.length > 0);
  useReleaseUnread(!!user);
  const top: NavItem[] = [
    { href: '/chat', label: n('chats'), short: n('chats'), icon: NavIcons.chats, tint: '', badge: unreadChats, badgeLabel: sb('unreadChats', { n: unreadChats }) },
    { href: '/teams', label: n('teams'), short: n('teams'), icon: NavIcons.teams, tint: 'bg-[#7C6BD6]', color: '#7C6BD6', badge: teamBadge, badgeLabel: sb('unreadTeams', { n: teamBadge }) },
  ];
  // Phones: the same buttons as the rail (Beheer is one tile there too), Profiel sits behind the avatar
  const phoneItems = [...top, ...groups.flat()];
  return { top, groups, phoneItems };
}
