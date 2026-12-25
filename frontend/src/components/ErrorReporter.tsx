'use client';

import { useEffect } from 'react';

// Reports unexpected browser errors to the error collector (POST /api/app-errors/client, logged-in users only).
// Client-side guards on top of the server's rate limit: at most 5 per minute, the same message once per session,
// and no network hiccups (also the 'server restarting' message of lib/api.ts, which has already retried reads for ~20 s), browser-extension scripts or ResizeObserver noise.
const NOISE = /ResizeObserver loop|^Script error\.?$|Failed to fetch|Failed to update a ServiceWorker|Load failed|NetworkError|AbortError|The user aborted|Non-Error promise rejection|chrome-extension:|moz-extension:|webkit-masked-url|De server start even opnieuw/i;
const sent = new Set<string>();
let windowStart = 0, inWindow = 0;

export function reportClientError(message: string, stack?: string, kind: 'error' | 'unhandledrejection' | 'boundary' = 'error'): void {
  try {
    if (typeof window === 'undefined' || !message || NOISE.test(message) || (stack && NOISE.test(stack))) return;
    if (window.location.pathname.startsWith('/login')) return;
    const key = `${kind}|${message}`;
    if (sent.has(key)) return;
    const now = Date.now();
    if (now - windowStart > 60_000) { windowStart = now; inWindow = 0; }
    if (++inWindow > 5) return;
    sent.add(key);
    void fetch('/api/app-errors/client', {
      method: 'POST', credentials: 'include', keepalive: true, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: message.slice(0, 1000), stack: stack?.slice(0, 8000), url: window.location.pathname, kind }),
    }).catch(() => undefined);
  } catch { /* the reporter must never cause errors itself */ }
}

// Describes a rejection reason that may not be an Error (undefined, string, Event, DOMException, plain object).
function describeReason(r: unknown): { message: string; stack?: string } {
  try {
    if (typeof r === 'string') return { message: r };
    if (r && typeof r === 'object') {
      const o = r as { message?: unknown; stack?: unknown; name?: unknown; type?: unknown; code?: unknown; constructor?: { name?: string } };
      const ctor = o.constructor?.name ?? 'Object';
      const msg = typeof o.message === 'string' && o.message ? o.message : '';
      if (msg) return { message: msg, stack: typeof o.stack === 'string' ? o.stack : undefined };
      let json = '';
      try { json = JSON.stringify(r) ?? ''; } catch { /* circular */ }
      const parts = [`Unhandled rejection: ${ctor}`, o.name ? `name=${String(o.name)}` : '', o.type ? `type=${String(o.type)}` : '', o.code != null ? `code=${String(o.code)}` : '', json && json !== '{}' ? json.slice(0, 300) : ''].filter(Boolean);
      return { message: parts.join(' '), stack: typeof o.stack === 'string' ? o.stack : undefined };
    }
    return { message: `Unhandled rejection: ${r === undefined ? 'undefined' : r === null ? 'null' : typeof r + ' ' + String(r)}` };
  } catch { return { message: 'Unhandled rejection' }; }
}

export default function ErrorReporter() {
  useEffect(() => {
    const onError = (e: ErrorEvent) => reportClientError(e.error?.message ?? e.message, e.error?.stack, 'error');
    const onRejection = (e: PromiseRejectionEvent) => {
      const { message, stack } = describeReason(e.reason);
      reportClientError(message, stack, 'unhandledrejection');
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => { window.removeEventListener('error', onError); window.removeEventListener('unhandledrejection', onRejection); };
  }, []);
  return null;
}
