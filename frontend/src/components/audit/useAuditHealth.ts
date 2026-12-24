'use client';

import { useEffect, useState } from 'react';

export type AuditHealth = {
  queued: number; written: number; failed: number; dropped: number; inFile: number; since?: string | null;
  attribution?: { proxyTotal: number; proxyNoRun: number; proxyNoAgent: number };
  disabledTypes: string[];
};

/** Points that need attention. Proxy lines without an agent or run are normal and deliberately not counted. */
export function auditAttention(h: AuditHealth | null): number {
  if (!h) return 0;
  return (h.failed > 0 ? 1 : 0) + (h.dropped > 0 ? 1 : 0) + (h.inFile > 0 ? 1 : 0) + (h.disabledTypes.length > 0 ? 1 : 0);
}

/** Write counters of the audit log (admin API, polled). null while loading or when the viewer may not see it. */
export function useAuditHealth(enabled: boolean): AuditHealth | null {
  const [h, setH] = useState<AuditHealth | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch('/api/admin/audit-health', { credentials: 'include' });
        if (!r.ok) return;
        const d = (await r.json()) as AuditHealth;
        if (alive) setH(d);
      } catch { /* the status is optional */ }
    };
    void load();
    const id = setInterval(load, 30000);
    return () => { alive = false; clearInterval(id); };
  }, [enabled]);
  return h;
}
