'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/lib/store';
import { useTranslations } from '@/lib/i18n';
import { navColor, BEHEER_HREF, type NavItem } from '@/components/navItems';
import { useNav } from '@/components/useNav';
import WatchdogMailCard from '@/components/settings/WatchdogMailCard';

/**
 * Beheer overview (rail tile and phone tab): the admin pages as tiles in two subgroups, fed by the same register
 * as the rail and the tab strips, so nothing can go missing here. A subgroup without items disappears, and with
 * only one subgroup left its heading goes too.
 */
export default function AdminToolsPage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const n = useTranslations('nav');
  const { groups } = useNav();
  useEffect(() => { if (user && user.role !== 'admin') router.replace('/settings'); }, [user, router]);
  if (!user || user.role !== 'admin') return null;

  const items = groups.flat().find((i) => i.href === BEHEER_HREF)?.children ?? [];
  const sections = ([['system', n('adminSystem')], ['users', n('adminUsersAccess')]] as const)
    .map(([id, title]) => ({ id, title, items: items.filter((i) => i.section === id) }))
    .filter((s) => s.items.length > 0);
  let idx = 0;

  return (
    <div className="w-full">
      <h1 className="hidden md:block text-xl font-semibold text-(--text) mb-5">{n('adminTools')}</h1>
      {sections.map((s) => (
        <section key={s.id} className="beheer-sec">
          {sections.length > 1 && <h2 className="beheer-sec-title">{s.title}</h2>}
          <div className="beheer-grid">
            {s.items.map((t: NavItem) => (
              <Link key={t.href} href={t.href} className="admin-card wa-row-in" style={{ '--i': idx++, '--c': navColor(t.href) } as React.CSSProperties}>
                <span className="rail-tile shrink-0">{t.icon('w-6 h-6')}</span>
                <span className="flex-1 min-w-0">
                  <span className="block text-[15px] font-semibold text-(--text)">{t.label}</span>
                  {t.desc && <span className="block text-[13px] text-(--muted) mt-0.5 leading-snug">{t.desc}</span>}
                </span>
                <svg className="w-4 h-4 text-(--muted) shrink-0 admin-card-chev" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </Link>
            ))}
          </div>
        </section>
      ))}
      <WatchdogMailCard />
    </div>
  );
}
