import ClaudeLogo from '@/components/ClaudeLogo';

/** Line icons in one style (24px grid, 1.75 stroke, round caps), shared by the nav rail and the settings list.
 *  In the coloured tiles they render at exactly 24px with a 2px stroke (globals.css .rail-tile), so lines on the
 *  integer grid land on whole pixels (UI #8). Keep tile icons on integer coordinates. */
function Icon({ children, className = 'w-[22px] h-[22px]' }: { children: React.ReactNode; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {children}
    </svg>
  );
}

export const NavIcons = {
  chats: (c?: string) => <Icon className={c}><path d="M7.5 19.8A9 9 0 1 0 4.2 16.5L3 21Z" /><path d="M8 12h.01M12 12h.01M16 12h.01" /></Icon>,
  profile: (c?: string) => <Icon className={c}><circle cx="12" cy="8" r="4.5" /><path d="M20 21a8 8 0 0 0-16 0" /></Icon>,
  claude: (c?: string) => <ClaudeLogo className={c ?? 'w-[22px] h-[22px]'} />,
  /** White Claude mark for coloured tiles (the normal logo is orange) */
  claudeWhite: (c?: string) => <span className="claude-white inline-flex"><ClaudeLogo className={c ?? 'w-[22px] h-[22px]'} /></span>,
  connectors: (c?: string) => <Icon className={c}><path d="M12 22v-5" /><path d="M9 8V2M15 8V2" /><path d="M18 8v4a5 5 0 0 1-5 5h-2a5 5 0 0 1-5-5V8Z" /></Icon>,
  devices: (c?: string) => <Icon className={c}><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></Icon>,
  m365: (c?: string) => <Icon className={c}><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="m3.5 7 8.5 6 8.5-6" /></Icon>,
  bot: (c?: string) => <Icon className={c}><path d="M12 8V4H8" /><rect x="4" y="8" width="16" height="12" rx="3" /><path d="M2 14h2M20 14h2M15 13v2M9 13v2" /></Icon>,
  whatsapp: (c?: string) => <Icon className={c}><rect x="5" y="2" width="14" height="20" rx="3" /><path d="M12 18h.01" /></Icon>,
  skills: (c?: string) => <Icon className={c}><path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.13-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.13a.5.5 0 0 1 .96 0L14.06 8.5A2 2 0 0 0 15.5 9.94l6.13 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.13a.5.5 0 0 1-.96 0Z" /><path d="M20 3v4M22 5h-4" /></Icon>,
  /** light bulb: shared knowledge */
  knowledge: (c?: string) => <Icon className={c}><path d="M15 14c.2-1 .7-1.7 1.5-2.5A5.5 5.5 0 0 0 18 7.6 6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5" /><path d="M9 18h6M10 22h4" /></Icon>,
  /** brain: the user's own memory */
  memory: (c?: string) => <Icon className={c}><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" /><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" /><path d="M12 5v13" /></Icon>,
  /** circular arrows with a spark: the learning loop */
  learn: (c?: string) => <Icon className={c}><path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" /><path d="M11 8.5l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8Z" /></Icon>,
  /** person with a spark: the user's own agents */
  agents: (c?: string) => <Icon className={c}><circle cx="10" cy="8" r="4" /><path d="M2.5 21a7.5 7.5 0 0 1 12.3-5.7" /><path d="M18.5 13.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9Z" /></Icon>,
  terminal: (c?: string) => <Icon className={c}><rect x="2" y="4" width="20" height="16" rx="3" /><path d="m7 9 3 3-3 3M13 15h4" /></Icon>,
  users: (c?: string) => <Icon className={c}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></Icon>,
  /** two nodes with a two-way link: linked installations */
  groups: (c?: string) => <Icon className={c}><rect x="2" y="3" width="20" height="18" rx="4" /><circle cx="9" cy="10" r="2.5" /><circle cx="15.5" cy="10.5" r="2" /><path d="M5 18a4 4 0 0 1 8 0M13.5 17.5a3 3 0 0 1 5.5-1.6" /></Icon>,
  federation: (c?: string) => <Icon className={c}><rect x="2" y="3" width="8" height="7" rx="2" /><rect x="14" y="14" width="8" height="7" rx="2" /><path d="M6 10v4a3 3 0 0 0 3 3h5M18 14v-4a3 3 0 0 0-3-3h-5" /></Icon>,
  changelog: (c?: string) => <Icon className={c}><path d="M12 8v4l3 2" /><circle cx="12" cy="12" r="9" /></Icon>,
  backups: (c?: string) => <Icon className={c}><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path d="M3 12a9 3 0 0 0 18 0" /></Icon>,
  shield: (c?: string) => <Icon className={c}><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1Z" /><path d="m9 12 2 2 4-4" /></Icon>,
  logout: (c?: string) => <Icon className={c}><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="m16 17 5-5-5-5M21 12H9" /></Icon>,
  /** loose dots with a few links: the knowledge swarm */
  swarm: (c?: string) => <Icon className={c}><circle cx="6" cy="7" r="2.2" /><circle cx="17" cy="5.5" r="1.6" /><circle cx="15.5" cy="15.5" r="3" /><circle cx="5.5" cy="17.5" r="1.4" /><path d="M8 7.7 13 13M7 16.8l5.6-.9M16.6 7.1l-.6 5.4" /></Icon>,
  /** speech bubble with a spark: the assistant group (tasks, agents, skills) */
  assistant: (c?: string) => <Icon className={c}><path d="M7.5 19.8A9 9 0 1 0 4.2 16.5L3 21Z" /><path d="M12 8c.5 2 1.5 3 3.5 3.5-2 .5-3 1.5-3.5 3.5-.5-2-1.5-3-3.5-3.5 2-.5 3-1.5 3.5-3.5Z" /></Icon>,
  /** clock with a turning arrow: scheduled tasks */
  tasks: (c?: string) => <Icon className={c}><path d="M20.5 12a8.5 8.5 0 1 1-2.5-6" /><path d="M20.5 3.5V8H16" /><path d="M12 7.5V12l3 2" /></Icon>,
  /** circular arrow with a clock hand: session reset */
  sessions: (c?: string) => <Icon className={c}><path d="M21 12a8.5 8.5 0 0 1-12.4 7.5L3.5 21l1.5-4.6A8.5 8.5 0 1 1 21 12Z" /><path d="M9 10.5a3.5 3.5 0 1 1 1 3.5" /><path d="M9 8v2.5h2.5" /></Icon>,
  /** three people: a team */
  teams: (c?: string) => <Icon className={c}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><circle cx="17.5" cy="9" r="2.5" /><path d="M17 14.2a5.5 5.5 0 0 1 4.5 5.3" /></Icon>,
  /** box with a lid and a down arrow: archive */
  archive: (c?: string) => <Icon className={c}><rect x="3" y="4" width="18" height="4.5" rx="1.2" /><path d="M5 8.5V18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5" /><path d="M12 11.5v5M9.8 14.6l2.2 2.2 2.2-2.2" /></Icon>,
  /** paper plane: Telegram source */
  send: (c?: string) => <Icon className={c}><path d="M21 3 10.5 13.5" /><path d="M21 3 14.5 21l-4-7.5L3 9.5Z" /></Icon>,
  /** counter-clockwise arrow: restore */
  restore: (c?: string) => <Icon className={c}><path d="M3.5 12a8.5 8.5 0 1 1 2.5 6" /><path d="M3.5 20.5V16H8" /></Icon>,
  /** pencil: rename */
  pencil: (c?: string) => <Icon className={c}><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16Z" /><path d="m13.5 6.5 4 4" /></Icon>,
  /** tray with arrow: export / download */
  download: (c?: string) => <Icon className={c}><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5" /><path d="M4 19h16" /></Icon>,
  hash: (c?: string) => <Icon className={c}><path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16" /></Icon>,
  lock: (c?: string) => <Icon className={c}><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></Icon>,
  plus: (c?: string) => <Icon className={c}><path d="M12 5v14M5 12h14" /></Icon>,
  /** map with a tab: project */
  folder: (c?: string) => <Icon className={c}><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5Z" /></Icon>,
  back: (c?: string) => <Icon className={c}><path d="m15 18-6-6 6-6" /></Icon>,
  gear: (c?: string) => <Icon className={c}><path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" /></Icon>,
  dots: (c?: string) => <Icon className={c}><circle cx="5.5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="18.5" cy="12" r="1.2" /></Icon>,
  chat: (c?: string) => <Icon className={c}><path d="M21 12a8.5 8.5 0 0 1-12.4 7.5L3.5 21l1.5-4.6A8.5 8.5 0 1 1 21 12Z" /></Icon>,
  gift: (c?: string) => <Icon className={c}><rect x="3" y="8" width="18" height="4" rx="1" /><path d="M5 12v8h14v-8M12 8v12M12 8H8.5a2.5 2.5 0 1 1 0-5C11 3 12 8 12 8Zm0 0h3.5a2.5 2.5 0 1 0 0-5C13 3 12 8 12 8Z" /></Icon>,
  alert: (c?: string) => <Icon className={c}><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /><path d="M12 9.5v4M12 17h.01" /></Icon>,
  check: (c?: string) => <Icon className={c}><path d="m5 12.5 4.5 4.5L19 7.5" /></Icon>,
  trash: (c?: string) => <Icon className={c}><path d="M4 7h16M10 11v6M14 11v6M6 7l.9 12a2 2 0 0 0 2 1.9h6.2a2 2 0 0 0 2-1.9L18 7M9 7V4.5A.5.5 0 0 1 9.5 4h5a.5.5 0 0 1 .5.5V7" /></Icon>,
  search: (c?: string) => <Icon className={c}><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></Icon>,
};

/** tint: Tailwind class for the phone settings list; color: tile colour in the nav rail */
export type NavItem = {
  href: string; label: string; short: string; icon: (c?: string) => React.ReactNode; tint: string; color?: string;
  /** Sub-pages shown as tabs; the item counts as active on any of them */
  children?: NavItem[];
  /** count shown as a small pill on the tile (unread @mentions) */
  badge?: number;
  /** screen reader text of the badge (default: unread mentions) */
  badgeLabel?: string;
  /** child only: a divider before this tab in the tab strip (start of a second subgroup) */
  sep?: boolean;
  /** Beheer children: subgroup on the overview page; tabs only show siblings of the same subgroup */
  section?: 'users' | 'system';
  /** Beheer children: tile text on the overview page */
  desc?: string;
};

/** Active check that also covers an item's sub-pages */
export function isItemActive(pathname: string, item: NavItem): boolean {
  return isNavActive(pathname, item.href) || (item.children ?? []).some((c) => isNavActive(pathname, c.href));
}

const COLORS: Record<string, string> = {
  '/chat': '#CC785C',
  '/teams': '#7C6BD6',
  '/settings/profiel': '#71717a',
  '/settings/claude': '#D97757',
  '/settings/connectors': '#3b82f6',
  '/settings/m365': '#0369a1',
  '/settings/telegram': '#0ea5e9',
  '/settings/whatsapp': '#22c55e',
  '/settings/skills': '#8b5cf6',
  '/settings/taken': '#8b5cf6',
  '/settings/sessies': '#8b5cf6',
  '/settings/apparaten': '#0d9488',
  '/settings/agent': '#0d9488',
  '/settings/agents': '#a855f7',
  '/settings/swarm': '#ec4899',
  '/settings/geheugen': '#ec4899',
  '/settings/leerlus': '#ec4899',
  '/settings/adminprompt': '#475569',
  '/settings/admin': '#10b981',
  '/settings/backups': '#14b8a6',
  '/settings/changelog': '#f59e0b',
  '/settings/auditlog': '#0369a1',
  '/settings/verzoeken': '#8b5cf6',
  '/settings/fouten': '#e11d48',
  '/settings/nieuw': '#f59e0b',
  '/settings/backlog': '#0ea5e9',
  '/settings/gebruiker-claude': '#D97757',
  '/settings/mijn-claude': '#71717a',
  '/settings/installaties': '#8b5cf6',
  '/settings/groepen': '#0ea5e9',
  '/settings/kennis': '#f59e0b',
  '/settings/beheer': '#64748b',
};
export function navColor(href: string): string {
  return COLORS[href] ?? 'var(--accent)';
}
export type NavGroup = { title: string; items: NavItem[] };

type Labels = { profile: string; claudeCode: string; connectors: string; users: string; n?: (key: string) => string };

export const BEHEER_HREF = '/settings/beheer';

/**
 * One register for the rail, the phone tab bar, the tab strips and the Beheer overview (Designer 2026-11-27).
 * Rail: Chats | Koppelingen, Assistent, Apparaten | Beheer (admins) + avatar. Missing items (e.g. no SSO on an
 * installation) simply drop out: empty subgroups and groups disappear, nothing relies on counts or positions.
 */
export function settingsGroups(l: Labels, isAdmin: boolean): NavGroup[] {
  const n = l.n ?? ((k: string) => k);
  const beheer: NavItem[] = isAdmin ? [
    // Systeem
    { href: '/settings/adminprompt', label: n('adminChat'), short: n('adminShort'), icon: NavIcons.terminal, tint: 'bg-slate-600', section: 'system', desc: n('descAdminChat') },
    { href: '/settings/backups', label: n('backups'), short: n('backups'), icon: NavIcons.backups, tint: 'bg-teal-500', section: 'system', desc: n('descBackups') },
    { href: '/settings/installaties', label: n('installations'), short: n('installations'), icon: NavIcons.federation, tint: 'bg-violet-500', section: 'system', desc: n('descInstallations') },
    { href: '/settings/fouten', label: n('errors'), short: n('errors'), icon: NavIcons.alert, tint: 'bg-rose-600', section: 'system', desc: n('descErrors') },
    { href: '/settings/backlog', label: n('backlog'), short: n('backlog'), icon: NavIcons.tasks, tint: 'bg-sky-500', section: 'system', desc: n('descBacklog') },
    { href: '/settings/changelog', label: n('changelog'), short: n('changelog'), icon: NavIcons.changelog, tint: 'bg-amber-500', section: 'system', desc: n('descChangelog') },
    // Gebruikers en toegang
    { href: '/settings/admin', label: l.users, short: n('users'), icon: NavIcons.users, tint: 'bg-emerald-500', section: 'users', desc: n('descUsers') },
    { href: '/settings/groepen', label: n('groups'), short: n('groups'), icon: NavIcons.groups, tint: 'bg-sky-500', section: 'users', desc: n('descGroups') },
    { href: '/settings/verzoeken', label: n('requests'), short: n('requests'), icon: NavIcons.check, tint: 'bg-violet-500', section: 'users', desc: n('descRequests') },
    { href: '/settings/gebruiker-claude', label: n('userClaude'), short: n('userClaude'), icon: NavIcons.claudeWhite, tint: 'bg-[#D97757]', section: 'users', desc: n('descUserClaude') },
    { href: '/settings/auditlog', label: n('auditlog'), short: n('auditlog'), icon: NavIcons.shield, tint: 'bg-sky-700', section: 'users', desc: n('descAuditlog') },
  ] : [];
  return [
    { title: 'Account', items: [
      { href: '/settings/profiel', label: l.profile, short: n('profile'), icon: NavIcons.profile, tint: 'bg-zinc-500', color: '#71717a', children: [
        { href: '/settings/profiel', label: l.profile, short: n('profile'), icon: NavIcons.profile, tint: 'bg-zinc-500' },
        { href: '/settings/nieuw', label: n('whatsNew'), short: n('whatsNew'), icon: NavIcons.gift, tint: 'bg-amber-500' },
        ...(isAdmin ? [] : [{ href: '/settings/backlog', label: n('myBacklog'), short: n('myBacklog'), icon: NavIcons.tasks, tint: 'bg-sky-500' }]),
        { href: '/settings/auditlog', label: n('auditlog'), short: n('auditlog'), icon: NavIcons.shield, tint: 'bg-sky-700' },
        { href: '/settings/mijn-claude', label: n('myClaude'), short: n('myClaude'), icon: NavIcons.claude, tint: 'bg-[#3a2a24]' },
      ] },
    ] },
    { title: 'Werk', items: [
      // Koppelingen: Claude Code, Connectoren, Microsoft 365 | Telegram, WhatsApp, Agent installeren
      { href: '/settings/claude', label: n('connections'), short: n('connections'), icon: NavIcons.connectors, tint: 'bg-blue-500', color: '#3b82f6', children: [
        { href: '/settings/claude', label: l.claudeCode, short: n('claudeCode'), icon: NavIcons.claude, tint: 'bg-[#3a2a24]' },
        { href: '/settings/connectors', label: l.connectors, short: n('connectors'), icon: NavIcons.connectors, tint: 'bg-blue-500' },
        { href: '/settings/m365', label: n('m365'), short: n('m365'), icon: NavIcons.m365, tint: 'bg-sky-600' },
        { href: '/settings/telegram', label: n('telegram'), short: n('telegram'), icon: NavIcons.bot, tint: 'bg-sky-400', sep: true },
        { href: '/settings/whatsapp', label: n('whatsapp'), short: n('whatsapp'), icon: NavIcons.whatsapp, tint: 'bg-green-500' },
        { href: '/settings/agent', label: n('installAgent'), short: n('installAgent'), icon: NavIcons.devices, tint: 'bg-teal-600' },
      ] },
      // Assistent: Agents, Skills, Taken | Geheugen, Swarm, Leerlus, Gedeelde kennis (admins). Opens on Agents (first tab).
      { href: '/settings/agents', label: n('assistant'), short: n('assistant'), icon: NavIcons.assistant, tint: 'bg-violet-500', color: '#8b5cf6', children: [
        { href: '/settings/agents', label: n('agents'), short: n('agents'), icon: NavIcons.agents, tint: 'bg-purple-500' },
        { href: '/settings/skills', label: n('skills'), short: n('skills'), icon: NavIcons.skills, tint: 'bg-violet-500' },
        { href: '/settings/taken', label: n('tasks'), short: n('tasks'), icon: NavIcons.tasks, tint: 'bg-violet-500' },
        { href: '/settings/sessies', label: 'Sessies', short: 'Sessies', icon: NavIcons.sessions, tint: 'bg-violet-500' },
        { href: '/settings/geheugen', label: n('memory'), short: n('memory'), icon: NavIcons.memory, tint: 'bg-pink-500', sep: true },
        { href: '/settings/swarm', label: n('swarm'), short: n('swarm'), icon: NavIcons.swarm, tint: 'bg-pink-500' },
        { href: '/settings/leerlus', label: n('learningLoop'), short: n('learningLoop'), icon: NavIcons.learn, tint: 'bg-pink-500' },
        ...(isAdmin ? [{ href: '/settings/kennis', label: n('sharedKnowledge'), short: n('sharedKnowledge'), icon: NavIcons.knowledge, tint: 'bg-amber-500' }] : []),
      ] },
      { href: '/settings/apparaten', label: n('devices'), short: n('devices'), icon: NavIcons.devices, tint: 'bg-teal-600', color: '#0d9488' },
    ] },
    ...(beheer.length ? [{ title: 'Beheer', items: [
      { href: BEHEER_HREF, label: n('adminTools'), short: n('adminTools'), icon: NavIcons.gear, tint: 'bg-slate-600', color: '#64748b', children: beheer },
    ] }] : []),
  ];
}

/** Tabs to show for the current group: Beheer only shows the siblings of the open page's subgroup (none on the overview). */
export function visibleTabs(item: NavItem | undefined, pathname: string): NavItem[] {
  if (!item?.children) return [];
  if (item.href !== BEHEER_HREF) return item.children;
  const open = item.children.find((c) => isNavActive(pathname, c.href));
  if (!open) return [];
  const sib = item.children.filter((c) => c.section === open.section);
  return sib.length > 1 ? sib : [];
}

export function isNavActive(pathname: string, href: string): boolean {
  if (href === '/chat') return pathname === '/chat' || pathname.startsWith('/chat/');
  if (href === '/settings/profiel') return pathname === '/settings/profiel';
  return pathname === href || pathname.startsWith(href + '/');
}
