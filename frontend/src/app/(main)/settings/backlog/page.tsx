'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuthStore } from '@/lib/store';
import { appBacklog, type BacklogItemData, type BacklogStatus, type BacklogPriority } from '@/lib/api';
import { EmptyState } from '@/components/settings/ui';
import { NavIcons } from '@/components/navItems';

const STATUS: Record<BacklogStatus, string> = { nieuw: 'Nieuw', gepland: 'Gepland', bezig: 'Bezig', klaar: 'Klaar', afgewezen: 'Afgewezen' };
const PRIO: Record<BacklogPriority, string> = { laag: 'Laag', normaal: 'Normaal', hoog: 'Hoog' };
const when = (d: string) => new Date(d).toLocaleString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' });

/** Eén item. Admin: status en prioriteit direct opslaan, notitie en changelog-regel met Opslaan. Gebruiker: alleen lezen. Tekst altijd als platte tekst. */
function Item({ it, admin, i, onSaved }: { it: BacklogItemData; admin: boolean; i: number; onSaved: (n: BacklogItemData) => void }) {
  const [note, setNote] = useState(it.dev_note ?? '');
  const [ref, setRef] = useState(it.changelog_ref ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { setNote(it.dev_note ?? ''); setRef(it.changelog_ref ?? ''); }, [it.dev_note, it.changelog_ref]);
  const dirty = note !== (it.dev_note ?? '') || ref !== (it.changelog_ref ?? '');
  async function save(patch: Parameters<typeof appBacklog.update>[1]) {
    setBusy(true); setErr('');
    try { onSaved(await appBacklog.update(it.id, patch)); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  async function pickup() {
    setBusy(true); setErr('');
    try { await appBacklog.pickup(it.id); onSaved({ ...it, status: 'bezig' }); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  return (
    <div className="pf-in rounded-xl border border-(--border) p-4 space-y-2" style={{ ['--i' as string]: i }}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[15px] font-semibold text-(--text) break-words">{it.title}</div>
          <div className="text-xs text-(--muted)">{admin && it.user_name ? `${it.user_name} · ` : ''}{it.agent ? `${it.agent} · ` : ''}{when(it.created_at)}{it.priority !== 'normaal' ? ` · prioriteit ${PRIO[it.priority].toLowerCase()}` : ''}</div>
        </div>
        {!admin && <span className="text-xs rounded-full px-2 py-0.5 border border-(--border) text-(--muted) shrink-0">{STATUS[it.status]}</span>}
      </div>
      {it.description && <p className="text-sm text-(--text) whitespace-pre-wrap break-words">{it.description}</p>}
      {!admin && it.dev_note && <p className="text-sm text-(--muted) whitespace-pre-wrap break-words">Notitie: {it.dev_note}</p>}
      {!admin && it.changelog_ref && <p className="text-xs text-(--muted) break-words">Wijziging: {it.changelog_ref}</p>}
      {admin && (
        <div className="space-y-2 pt-1">
          <div className="flex gap-2">
            <select value={it.status} disabled={busy} aria-label="Status" onChange={(e) => save({ status: e.target.value as BacklogStatus })} className="err-field flex-1 min-w-0">
              {(Object.keys(STATUS) as BacklogStatus[]).map((s) => <option key={s} value={s}>{STATUS[s]}</option>)}
            </select>
            <select value={it.priority} disabled={busy} aria-label="Prioriteit" onChange={(e) => save({ priority: e.target.value as BacklogPriority })} className="err-field flex-1 min-w-0">
              {(Object.keys(PRIO) as BacklogPriority[]).map((s) => <option key={s} value={s}>Prioriteit {PRIO[s].toLowerCase()}</option>)}
            </select>
          </div>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} rows={2} placeholder="Notitie" aria-label="Notitie" className="err-field w-full" style={{ height: 'auto', padding: '10px 12px' }} />
          <input value={ref} onChange={(e) => setRef(e.target.value)} maxLength={300} placeholder="Changelog-regel (bijv. 2026-12-16 Backlog, wachtrij #300)" aria-label="Changelog-regel" className="err-field w-full" />
          {dirty && <div className="flex gap-2"><button disabled={busy} onClick={() => save({ dev_note: note, changelog_ref: ref })} className="pf-btn pri pf-in">Opslaan</button></div>}
          {(it.status === 'nieuw' || it.status === 'gepland') && <div className="flex gap-2"><button disabled={busy} onClick={pickup} className="pf-btn pri pf-in">{busy ? 'Bezig…' : 'Oppakken'}</button></div>}
        </div>
      )}
      {err && <p className="text-sm text-(--bad)">{err}</p>}
    </div>
  );
}

export default function BacklogPage() {
  const user = useAuthStore((s) => s.user);
  const admin = user?.role === 'admin';
  const [items, setItems] = useState<BacklogItemData[]>([]);
  const [status, setStatus] = useState<BacklogStatus | ''>('');
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  const [loaded, setLoaded] = useState(false);
  const load = useCallback(() => {
    (admin ? appBacklog.all(status, q) : appBacklog.mine()).then((r) => { setItems(r.items); setErr(''); }).catch((e) => setErr(e.message)).finally(() => setLoaded(true));
  }, [admin, status, q]);
  useEffect(() => { if (!user) return; const t = setTimeout(load, q ? 250 : 0); return () => clearTimeout(t); }, [user, load, q]);
  if (!user) return null;
  const shown = admin ? items : items.filter((x) => !status || x.status === status);
  const counts = items.reduce<Record<string, number>>((a, x) => { a[x.status] = (a[x.status] ?? 0) + 1; return a; }, {});
  const replace = (n: BacklogItemData) => setItems((cur) => (admin && status && n.status !== status ? cur.filter((x) => x.id !== n.id) : cur.map((x) => (x.id === n.id ? { ...x, ...n } : x))));
  return (
    <div className="w-full space-y-3 page-in">
      <div>
        <h1 className="text-xl font-semibold text-(--text)">{admin ? 'Backlog' : 'Mijn wensen'}</h1>
        <p className="text-[12.5px] text-(--muted) mt-1">{admin ? 'Alle wijzigingswensen voor de app; er wordt pas gebouwd op jullie commando.' : 'Wensen voor wijzigingen die Claude voor je op de lijst heeft gezet, met de stand van zaken.'}</p>
      </div>
      <div className="err-chips-wrap">
        <div className="err-chips">
          <button className={`err-chip ${status === '' ? 'is-on' : ''}`} onClick={() => setStatus('')}>Alles</button>
          {(Object.keys(STATUS) as BacklogStatus[]).map((s) => (
            <button key={s} className={`err-chip ${status === s ? 'is-on' : ''}`} onClick={() => setStatus(status === s ? '' : s)}>{STATUS[s]}{!status && (counts[s] ?? 0) > 0 && <em>{counts[s]}</em>}</button>
          ))}
        </div>
      </div>
      {admin && <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoeken…" aria-label="Zoeken" className="err-field w-full" />}
      {err && <p className="text-sm text-(--bad)">Fout: {err}</p>}
      {loaded && !shown.length && !err && <EmptyState icon={NavIcons.tasks('w-10 h-10')} title="Geen items" />}
      <div className="space-y-3">
        {shown.map((it, i) => <Item key={it.id} it={it} admin={admin} i={i} onSaved={replace} />)}
      </div>
    </div>
  );
}
