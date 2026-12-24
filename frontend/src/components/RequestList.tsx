'use client';

import { useState } from 'react';
import { EmptyState } from '@/components/settings/ui';
import { NavIcons } from '@/components/navItems';
import { adminRequests, type AdminRequestData } from '@/lib/api';

const LABEL: Record<AdminRequestData['status'], string> = {
  pending: 'Wacht op beslissing', approved: 'Goedgekeurd', rejected: 'Afgewezen', done: 'Uitgevoerd', failed: 'Mislukt', expired: 'Verlopen',
};
const when = (d: string) => new Date(d).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Requests to the admins. With admin=true the buttons to decide and to report the outcome are shown. Text is rendered as plain text. */
export function RequestList({ items, admin, onChanged }: { items: AdminRequestData[]; admin?: boolean; onChanged?: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');
  async function run(id: string, fn: () => Promise<unknown>) {
    setBusy(id); setErr('');
    try { await fn(); } catch (e) { setErr((e as Error).message); }
    setBusy(null); onChanged?.();
  }
  if (!items.length) return <EmptyState icon={NavIcons.check('w-10 h-10')} title="Geen verzoeken" />;
  return (
    <div className="space-y-3">
      {err && <p className="text-sm text-(--bad)">{err}</p>}
      {items.map((r) => (
        <div key={r.id} className="rounded-xl border border-(--border) p-4 space-y-2">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-(--text) break-words">{r.title}</div>
              <div className="text-xs text-(--muted)">{admin && r.user_name ? `${r.user_name} · ` : ''}{when(r.created_at)}{r.decided_by_name ? ` · ${r.decided_by_name}` : ''}</div>
            </div>
            <span className="text-xs rounded-full px-2 py-0.5 border border-(--border) text-(--muted) shrink-0">{LABEL[r.status]}</span>
          </div>
          <p className="text-sm text-(--text) whitespace-pre-wrap break-words">{r.reason}</p>
          {r.command && <pre className="text-xs bg-(--surface-2,rgba(128,128,128,.12)) rounded-lg p-2 overflow-x-auto whitespace-pre-wrap break-all">{r.command}</pre>}
          {r.result && <p className="text-sm text-(--muted) whitespace-pre-wrap break-words">Uitkomst: {r.result}</p>}
          {admin && r.status === 'pending' && (
            <div className="flex gap-2 pt-1">
              <button disabled={busy === r.id} onClick={() => run(r.id, () => adminRequests.approve(r.id))} className="px-3 py-1.5 rounded-lg text-sm bg-emerald-600 text-white disabled:opacity-50">Goedkeuren</button>
              <button disabled={busy === r.id} onClick={() => run(r.id, () => adminRequests.reject(r.id))} className="px-3 py-1.5 rounded-lg text-sm border border-(--border) text-(--text) disabled:opacity-50">Afwijzen</button>
            </div>
          )}
          {admin && r.status === 'approved' && (
            <div className="flex gap-2 pt-1">
              <button disabled={busy === r.id} onClick={() => run(r.id, () => adminRequests.done(r.id, true, ''))} className="px-3 py-1.5 rounded-lg text-sm bg-emerald-600 text-white disabled:opacity-50">Afgerond</button>
              <button disabled={busy === r.id} onClick={() => run(r.id, () => adminRequests.done(r.id, false, ''))} className="px-3 py-1.5 rounded-lg text-sm border border-(--border) text-(--text) disabled:opacity-50">Mislukt</button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
