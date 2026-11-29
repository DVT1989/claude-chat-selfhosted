'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuthStore } from '@/lib/store';

export interface DeployItem { id: number; services: string[]; title: string; files: string[]; who: string; createdAt: string }
export interface DeployRun { id: string; kind: 'chat' | 'agent' | 'task'; name: string; seconds: number }
export interface DeployState {
  items: DeployItem[]; count: number; services: string[]; runs: DeployRun[];
  etaSeconds: number; waiting: boolean; applying: boolean;
}
const EMPTY: DeployState = { items: [], count: 0, services: [], runs: [], etaSeconds: 45, waiting: false, applying: false };

/** Deploy queue (admins only): polls /api/admin/deploy, and refreshes at once on the 'deploy-queue' SSE ping. */
export function useDeploy(fast = false) {
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const [state, setState] = useState<DeployState>(EMPTY);
  const [at, setAt] = useState(() => Date.now());
  const [loaded, setLoaded] = useState(false);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const r = await fetch('/api/admin/deploy', { credentials: 'include', cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json() as DeployState;
      if (alive.current) { setState(d); setAt(Date.now()); setLoaded(true); }
    } catch { /* backend restarting */ }
  }, [isAdmin]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const on = () => void refresh();
    window.addEventListener('cc:deploy-queue', on);
    window.addEventListener('cc:hello', on);
    const t = setInterval(on, fast ? 3000 : 30_000);
    return () => { alive.current = false; window.removeEventListener('cc:deploy-queue', on); window.removeEventListener('cc:hello', on); clearInterval(t); };
  }, [refresh, fast]);

  const post = useCallback(async (path: string, body?: unknown) => {
    const r = await fetch(`/api/admin/deploy/${path}`, {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
    });
    const d = await r.json().catch(() => ({})) as DeployState & { error?: string };
    if (!r.ok) throw new Error(d.error || 'Fout');
    setState(d); setAt(Date.now());
    return d;
  }, []);

  return {
    isAdmin, state, at, loaded, refresh,
    apply: (mode: 'now' | 'wait') => post('apply', { mode }),
    cancelWait: () => post('cancel-wait'),
  };
}

export function fmtClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
