'use client';

import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';

export default function SwRegister() {
  const router = useRouter();
  const pathname = usePathname();

  // Notification click while the app was frozen or closed (iOS): the service worker left the
  // target in a cache; open it once the app is visible and past the login page.
  useEffect(() => {
    if (typeof caches === 'undefined') return;
    const check = async () => {
      if (document.visibilityState !== 'visible' || window.location.pathname.startsWith('/login')) return;
      try {
        const c = await caches.open('push-open');
        const r = await c.match('/__push-open');
        if (!r) return;
        await c.delete('/__push-open');
        const d = (await r.json()) as { url?: string; at?: number };
        if (typeof d.url !== 'string' || !d.url.startsWith('/') || Date.now() - (d.at ?? 0) > 120_000) return;
        if (window.location.pathname + window.location.search !== d.url) router.push(d.url);
      } catch { /* best effort */ }
    };
    void check();
    const retry = setTimeout(check, 1500); // the worker may still be writing on a cold start
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => { clearTimeout(retry); document.removeEventListener('visibilitychange', check); window.removeEventListener('focus', check); };
  }, [router, pathname]);

  // Notification click: the service worker asks the open window to switch to the conversation
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMsg = (e: MessageEvent) => {
      const d = e.data as { type?: string; url?: string } | null;
      if (d?.type !== 'OPEN_URL' || typeof d.url !== 'string' || !d.url.startsWith('/')) return;
      navigator.serviceWorker.controller?.postMessage({ type: 'OPEN_URL_ACK' });
      router.push(d.url);
    };
    navigator.serviceWorker.addEventListener('message', onMsg);
    return () => navigator.serviceWorker.removeEventListener('message', onMsg);
  }, [router]);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    let refreshing = false;

    // When a new SW takes control, reload once to pick up fresh assets
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!refreshing) { refreshing = true; window.location.reload(); }
    });

    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        // Check for SW updates every 15 minutes
        setInterval(() => registration.update(), 15 * 60 * 1000);

        // Also check when the user returns to the tab after being away
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') registration.update();
        });
      })
      .catch(() => { /* SW is enhancement-only */ });
  }, []);

  return null;
}
