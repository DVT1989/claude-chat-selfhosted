/**
 * Claude Code Service Worker
 * Strategy:
 *  - Static assets (_next/static): cache-first with background refresh
 *  - API calls (/api/): network-only (SSE streaming must not be cached)
 *  - Pages: network-first, fall back to cache for offline shell
 *
 * v4: auto-refresh assets when new SW activates
 */

const CACHE = 'claude-code-v16';

const PRECACHE = [
  '/manifest.json',
  '/favicon.svg',
];

// ── Install ──────────────────────────────────────────────────
self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(PRECACHE)).then(() => self.skipWaiting()),
  );
});

// ── Activate ─────────────────────────────────────────────────
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== 'push-open').map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// ── Message: force clear cache (called periodically from app) ─
self.addEventListener('message', (e) => {
  if (e.data === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (e.data === 'CLEAR_CACHE') {
    caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k))));
  }
});

// ── Fetch ────────────────────────────────────────────────────
self.addEventListener('fetch', (e) => {
  const { request } = e;
  const url = new URL(request.url);


// Never intercept non-GET or cross-origin requests
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;


// API calls (including SSE streams): always network
  // Passwords (…/secrets/…/reveal) never enter the cache: also excluded by name
  if (url.pathname.startsWith('/api/') || url.pathname.includes('/secrets/')) return;


// Next.js static chunks: cache-first + background revalidate
  if (url.pathname.startsWith('/_next/static/')) {
    e.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        const networkPromise = fetch(request).then(res => {
          cache.put(request, res.clone());
          return res;
        });
        return cached ?? networkPromise;
      }),
    );
    return;
  }


// Pages and other assets: network-first, cache fallback
  e.respondWith(
    fetch(request)
      .then(res => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(request, clone));
        }
        return res;
      })
      .catch(() => caches.match(request)),
  );
});


// ── Push event ──────────────────────────────────────────────
self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let data = { title: 'Claude Chat', body: 'Bericht', url: '/chat', tag: 'default' };
    try {
      if (e.data) data = { ...data, ...e.data.json() };
    } catch (_) { /* fallback */ }


// Always show: the server only pushes when no app window is visible. Skipping the
// notification here makes iOS revoke the subscription after a few silent pushes.
    await self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-72.png',
      tag: data.tag,
      data: { url: data.url, actionUrl: data.actionUrl },
      // buttons (e.g. "Uitvoeren" under a task's proposal) where the platform supports them
      ...(Array.isArray(data.actions) && data.actions.length ? { actions: data.actions.slice(0, 2) } : {}),
      requireInteraction: false,
    });
    await syncBadge(data.badge);
  })());
});

// ── App badge: total of unread conversations, sent by the server in the push payload (Badging API;
// iOS 16.4+ PWA, Chrome/Edge installed PWA). The app keeps it up to date while it is open (SwRegister).
async function syncBadge(n) {
  if (!('setAppBadge' in navigator) || typeof n !== 'number') return;
  try {
    if (n > 0) await navigator.setAppBadge(n); else await navigator.clearAppBadge();
  } catch (_) { /* best effort */ }
}

// ── Notification click — open the conversation in an existing window or a new one ──
// The url is made absolute within the scope. An open window gets a postMessage (the app's
// router switches; most robust on iOS PWA) and navigate() as fallback when it does not answer.
let pendingAck = null;
const PENDING_CACHE = 'push-open';
const PENDING_KEY = '/__push-open';
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'OPEN_URL_ACK' && pendingAck) pendingAck();
});

self.addEventListener('notificationclose', (e) => { e.waitUntil(syncBadge()); });

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  e.waitUntil(syncBadge());
  let path = d.url || (d.conversationId ? '/chat/' + d.conversationId : '/chat');
  let target;
  try {
    const u = new URL(path, self.location.origin);
    target = u.origin === self.location.origin ? u.pathname + u.search + u.hash : '/chat';
  } catch (_) { target = '/chat'; }
  const abs = self.location.origin + target;
  e.waitUntil((async () => {
    // Remember the target: on iOS the PWA is often frozen or cold-started at start_url, so the
    // app picks this up itself when it becomes visible (SwRegister) if the message below is lost.
    try { const c = await caches.open(PENDING_CACHE); await c.put(PENDING_KEY, new Response(JSON.stringify({ url: target, at: Date.now() }))); } catch (_) { /* best effort */ }
    // an action button: run it (same origin, with the login cookie), then open the conversation to watch
    if (e.action && d.actionUrl) {
      try { await fetch(d.actionUrl, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (_) { /* the chat still shows the button */ }
    }
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = wins.find((c) => c.focused) || wins.find((c) => c.visibilityState === 'visible') || wins[0];
    if (w) {
      try { if ('focus' in w) await w.focus(); } catch (_) { /* iOS may refuse */ }
      const acked = new Promise((resolve) => { pendingAck = () => resolve(true); setTimeout(() => resolve(false), 800); });
      try { w.postMessage({ type: 'OPEN_URL', url: target, conversationId: d.conversationId }); } catch (_) { /* fall through */ }
      const ok = await acked;
      pendingAck = null;
      if (ok) { try { await (await caches.open(PENDING_CACHE)).delete(PENDING_KEY); } catch (_) { /* ignore */ } return; }
      try { if ('navigate' in w) { await w.navigate(abs); return; } } catch (_) { /* fall through */ }
    }
    if (self.clients.openWindow) await self.clients.openWindow(abs);
  })());
});
