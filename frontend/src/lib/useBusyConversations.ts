'use client';

import { useEffect, useState } from 'react';
import { conversations as convApi, type BusyWho } from '@/lib/api';
import { useChatStore } from '@/lib/store';

/** One shared poll for every avatar: which of my chats has a Claude run (or an agent for it) going on. */
let ids = new Set<string>();
let whoMap: Record<string, BusyWho[]> = {};
const listeners = new Set<(s: Set<string>) => void>();
let timer: ReturnType<typeof setTimeout> | null = null;

async function poll() {
  timer = null;
  if (listeners.size === 0) return;
  if (document.visibilityState === 'visible') {
    try {
      const r = await convApi.busy();
      const next = new Set(r.ids);
      const nextWho = r.who ?? {};
      // who is busy changes the ring colours, so compare that as well
      const sig = (w: Record<string, BusyWho[]>) => JSON.stringify(Object.keys(w).sort().map((k) => [k, w[k].map((x) => x.key + x.color)]));
      const changed = next.size !== ids.size || [...next].some((x) => !ids.has(x)) || sig(nextWho) !== sig(whoMap);
      if (changed) { ids = next; whoMap = nextWho; listeners.forEach((l) => l(ids)); }
    } catch { /* offline or restarting: keep the last state */ }
  }
  // quicker while something runs, so the ring stops soon after the answer
  if (listeners.size > 0) timer = setTimeout(poll, ids.size ? 3000 : 6000);
}

function onVisible() { if (document.visibilityState === 'visible' && listeners.size) { if (timer) clearTimeout(timer); void poll(); } }

/** Per busy chat: who is working in it (first starter first). Empty = only a run of this browser, colour is then the accent. */
export function useBusyWho(): Record<string, BusyWho[]> {
  useBusyConversations(); // keeps the poll alive and re-renders on a change
  return whoMap;
}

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
