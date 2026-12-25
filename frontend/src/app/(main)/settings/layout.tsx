'use client';

import { Fragment, useCallback, useEffect, useRef } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import clsx from 'clsx';
import { WatchdogMailBanner } from '@/components/settings/WatchdogMailCard';
import { useTranslations } from '@/lib/i18n';
import { settingsGroups, isNavActive, visibleTabs, BEHEER_HREF, NavIcons, type NavItem } from '@/components/navItems';
import { useAuthStore, useChatStore } from '@/lib/store';
import MobileTopBar from '@/components/MobileTopBar';
import { useNavIndicator } from '@/components/useNavIndicator';

/**
 * Settings pages. Navigation lives in the rail (desktop) and tab bar (phone), so there is no
 * separate settings list any more; /settings itself is Profiel. Grouped items (Koppelingen) get tabs.
 */
export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  const user = useAuthStore((s) => s.user);
  const releaseUnread = useChatStore((s) => s.releaseUnread);
  const pathname = usePathname() ?? '';
  const t = useTranslations('settings.layout');
  const n = useTranslations('nav');

  const groups = settingsGroups(
    { profile: t('profile'), claudeCode: t('claudeCode'), connectors: t('connectors'), users: t('users'), n },
    user?.role === 'admin',
  );

  function isActiveItem(item: NavItem): boolean {
    if (item.href === '/settings/profiel' && pathname === '/settings') return true;
    return isNavActive(pathname, item.href) || (item.children ?? []).some((c) => isNavActive(pathname, c.href));
  }
  const current = groups.flatMap((g) => g.items).find((i) => isActiveItem(i));
  const currentChild = current?.children?.find((c) => isNavActive(pathname, c.href));
  // The admin chat brings its own header (title + Reset chat), so no second bar above it
  const ownHeader = pathname.startsWith('/settings/adminprompt');
  // Beheer: the overview page, and every page under it gets a back arrow to it (phone and desktop)
  const isAdminTools = pathname.startsWith(BEHEER_HREF);
  const isAdminSection = current?.href === BEHEER_HREF && !isAdminTools;
  // the admin chat also gets the Beheer tab strip, above its own chat header
  const tabs = visibleTabs(current, pathname);
  // Desktop: a readable column of at most 880px; wide tables keep the full width (Swarm follows the other Geheugen tabs)
  const wide = isNavActive(pathname, '/settings/taken');
  const fullWidth = ['/settings/admin/logs'].some((h) => isNavActive(pathname, h));

  // the highlighted pill glides from tab to tab
  const { ref: tabsRef, box: tabBox } = useNavIndicator<HTMLElement>(`${pathname}:${tabs.length}`);

  // Phones: the tab strip scrolls sideways; keep the active tab centred. The Beheer tabs arrive after the user
  // has loaded, hence tabs.length. scrollTo on the strip only, so the page never jumps.
  const fade = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    (el.parentElement ?? el).style.setProperty('--fl', max > 1 && el.scrollLeft > 1 ? '24px' : '0px');
    (el.parentElement ?? el).style.setProperty('--fr', max > 1 && el.scrollLeft < max - 1 ? '24px' : '0px');
  }, [tabsRef]);
  const lastPath = useRef<string | null>(null);
  const touched = useRef(false);
  useEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    const mark = () => { touched.current = true; };
    strip.addEventListener('pointerdown', mark, { passive: true });
    strip.addEventListener('wheel', mark, { passive: true });
    return () => { strip.removeEventListener('pointerdown', mark); strip.removeEventListener('wheel', mark); };
  }, [tabsRef, tabs.length]);
  useEffect(() => {
    const strip = tabsRef.current;
    const center = (smooth: boolean) => {
      const el = strip?.querySelector<HTMLElement>('.sub-tab-on');
      if (!strip || !el) return;
      const sr = strip.getBoundingClientRect(); const er = el.getBoundingClientRect();
      strip.scrollTo({ left: strip.scrollLeft + (er.left - sr.left) - (strip.clientWidth - er.width) / 2, behavior: smooth ? 'smooth' : 'auto' });
    };
    const timers: number[] = [];
    if (strip && strip.querySelector('.sub-tab-on')) {
      // first paint (and tabs that arrive later): jump; only a real tab switch glides
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const smooth = !reduce && lastPath.current !== null && lastPath.current !== pathname;
      touched.current = false;
      center(smooth);
      if (!smooth) {
        // layout may still settle (fonts, CSS, late tabs): repeat the jump until the user touches the strip
        const again = () => { if (!touched.current) { center(false); fade(); } };
        timers.push(window.setTimeout(again, 150), window.setTimeout(again, 500));
        void document.fonts?.ready.then(again);
      }
      lastPath.current = pathname;
    }
    fade();
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [pathname, tabs.length, tabsRef, fade]);
  useEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    strip.addEventListener('scroll', fade, { passive: true });
    window.addEventListener('resize', fade);
    return () => { strip.removeEventListener('scroll', fade); window.removeEventListener('resize', fade); };
  }, [tabsRef, fade, tabs.length]);

  return (
    <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
      {ownHeader ? (
        // the page portals its actions (deploy, bell, reset) into #admin-bar-right
        <MobileTopBar title={n('adminChat')} back={{ href: BEHEER_HREF, label: n('backToAdmin') }} right={<span id="admin-bar-right" className="contents" />} />
      ) : (
        <MobileTopBar
          title={pathname.startsWith('/settings/admin/logs') ? 'Auditlog' : isAdminTools ? n('adminTools') : (currentChild?.label ?? current?.label ?? t('title'))}
          back={isAdminSection ? { href: BEHEER_HREF, label: n('backToAdmin') } : undefined}
        />
      )}

      <WatchdogMailBanner />
      <main className={clsx('flex-1 min-h-0', ownHeader ? 'flex flex-col overflow-hidden' : 'overflow-y-auto overflow-x-clip')}>
        <div className={clsx('w-full', ownHeader ? 'admin-col flex-1 min-h-0 flex flex-col' : ['settings-body px-4 md:px-10 py-6 md:py-8', !fullWidth && (wide ? 'md:max-w-[1240px] md:mx-auto' : 'md:max-w-[960px] md:mx-auto')])}>
          {/* Desktop: back to the Beheer overview (phones have it in the top bar); next to the tab strip, so the column does not jump */}
          {(() => {
            const back = isAdminSection && !ownHeader && tabs.length === 0 ? (
              <Link href={BEHEER_HREF} className="settings-back hidden md:inline-flex">
                {NavIcons.back('w-4 h-4')}<span>{n('adminTools')}</span>
              </Link>
            ) : null;
            const strip = current && tabs.length > 0 ? (
              <div className="sub-tabs-wrap"><nav ref={tabsRef} aria-label={current.label} className="sub-tabs">
                {tabBox && (
                  <span aria-hidden className={clsx('sub-tab-pill', tabBox.animate && 'is-anim')}
                    style={{ transform: `translate(${tabBox.x}px, ${tabBox.y}px)`, width: tabBox.w, height: tabBox.h }} />
                )}
                {tabs.map((c, i) => {
                  const on = isNavActive(pathname, c.href);
                  // Claude per gebruiker: the white tile icon is invisible on a light tab; here the coral mark
                  const icon = c.icon === NavIcons.claudeWhite ? NavIcons.claude : c.icon;
                  return (
                    <Fragment key={c.href}>
                      {c.sep && i > 0 && <span aria-hidden className="sub-sep" />}
                      <Link href={c.href} aria-current={on ? 'page' : undefined} className={clsx('sub-tab', on && 'sub-tab-on')}>
                        {icon('w-4 h-4')}
                        <span>{c.short}</span>
                        {c.href === '/settings/nieuw' && releaseUnread > 0 && <span className="sub-tab-dot" role="img" aria-label={n('unreadNews')} />}
                      </Link>
                    </Fragment>
                  );
                })}
              </nav></div>
            ) : null;
            if (strip) return <div className={clsx('sub-row', ownHeader && 'sub-row-own')}>{strip}{ownHeader && <div id="admin-head-actions" className="admin-head-actions" />}</div>;
            return back ? <div className="hidden md:block">{back}</div> : null;
          })()}
          {/* a real page change fades in; switching tabs inside a group (Koppelingen, Assistent, Geheugen) does not,
              the sliding tab pill is the transition there (key = the group, not the tab) */}
          <div key={tabs.length ? `${current?.href}:${tabs[0].href}` : pathname} className={clsx('page-in', ownHeader && 'flex-1 min-h-0 flex flex-col')}>{children}</div>
        </div>
      </main>
    </div>
  );
}
