'use client';

import { useEffect, useState } from 'react';
import { conversations as convApi } from '@/lib/api';
import { useChatStore } from '@/lib/store';

/** One shared poll for every avatar: which of my chats has a Claude run (or an agent for it) going on. */
let ids = new Set<string>();
const listeners = new Set<(s: Set<string>) => void>();
let timer: ReturnType<typeof setTimeout> | null = null;

async function poll() {
  timer = null;
  if (listeners.size === 0) return;
  if (document.visibilityState === 'visible') {
    try {
      const r = await convApi.busy();
      const next = new Set(r.ids);
      if (next.size !== ids.size || [...next].some((x) => !ids.has(x))) { ids = next; listeners.forEach((l) => l(ids)); }
    } catch { /* offline or restarting: keep the last state */ }
  }
  // quicker while something runs, so the ring stops soon after the answer
  if (listeners.size > 0) timer = setTimeout(poll, ids.size ? 3000 : 6000);
}

function onVisible() { if (document.visibilityState === 'visible' && listeners.size) { if (timer) clearTimeout(timer); void poll(); } }

export function useBusyConversations(): Set<string> {
  const [state, setState] = useState(ids);
  // streams of this browser count at once, without waiting for the poll
  const local = useChatStore((s) => Object.entries(s.streams).filter(([, v]) => v.on).map(([k]) => k).join(','));
  useEffect(() => {
    listeners.add(setState);
    if (listeners.size === 1) { document.addEventListener('visibilitychange', onVisible); if (!timer) void poll(); }
    return () => {
      listeners.delete(setState);
      if (listeners.size === 0) { document.removeEventListener('visibilitychange', onVisible); if (timer) { clearTimeout(timer); timer = null; } }
    };
  }, []);
  // a local stream that just ended: ask the server again right away
  useEffect(() => { if (listeners.size && timer) { clearTimeout(timer); void poll(); } }, [local]);
  if (!local) return state;
  const all = new Set(state);
  local.split(',').forEach((x) => all.add(x));
  return all;
}
