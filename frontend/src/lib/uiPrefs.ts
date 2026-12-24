'use client';

import { useCallback, useEffect } from 'react';
import { auth as authApi } from '@/lib/api';
import { useAuthStore } from '@/lib/store';

/** Layout choices (column width, pinned sidebar) live on the server in the profile preferences, so they follow the user to
 * another workplace. localStorage stays as a cache so the layout does not jump while the profile is loading. */
export type UiPrefKey = 'cl_col_w' | 'tm_col_w' | 'tm_side_pin' | 'cp_w';
type Val = number | boolean | null;

const LS: Record<UiPrefKey, string> = { cl_col_w: 'cl-col-w', tm_col_w: 'tm-col-w', tm_side_pin: 'tm-side-pin', cp_w: 'cp-w' };

export function readCache(k: UiPrefKey): string | null {
  try { return localStorage.getItem(LS[k]); } catch { return null; }
}
function writeCache(k: UiPrefKey, v: Val) {
  try {
    if (v == null) localStorage.removeItem(LS[k]);
    else localStorage.setItem(LS[k], typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  } catch { /* ignore */ }
}

/** The server value: undefined = never saved, null = reset to default. */
export function useServerPref(k: UiPrefKey): Val | undefined {
  return useAuthStore((s) => (s.user?.preferences as Record<string, Val> | null | undefined)?.[k]);
}

export function useSavePref() {
  return useCallback((k: UiPrefKey, v: Val) => {
    writeCache(k, v);
    const st = useAuthStore.getState();
    if (!st.user) return;
    st.setUser({ ...st.user, preferences: { ...(st.user.preferences ?? {}), [k]: v } as never });
    authApi.updateProfile({ preferences: { [k]: v } as never }).catch(() => { /* cache keeps the value; next save retries */ });
  }, []);
}

/** Once per key: a value that only exists in this browser is moved to the server (first load after this feature shipped). */
export function useMigrateCache(k: UiPrefKey, server: Val | undefined, parse: (raw: string) => Val | undefined) {
  const save = useSavePref();
  const loaded = useAuthStore((s) => !!s.user);
  useEffect(() => {
    if (!loaded || server !== undefined) return;
    const raw = readCache(k);
    const v = raw == null ? undefined : parse(raw);
    if (v !== undefined) save(k, v);
  }, [loaded, server, k, parse, save]);
}
