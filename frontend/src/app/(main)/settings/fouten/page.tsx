'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuthStore } from '@/lib/store';
import { appErrorsApi, type AppErrorData, type AppErrorSource, type AppErrorStatus } from '@/lib/api';
import { EmptyState } from '@/components/settings/ui';
import { NavIcons } from '@/components/navItems';

const SOURCE: Record<AppErrorSource, string> = { backend: 'Backend', connector: 'Koppeling', frontend: 'Browser', build: 'Build/uitrol', agent: 'Agent', test: 'Test' };
const STATUS: Record<AppErrorStatus, string> = { new: 'Nieuw', known: 'Bekend', fixed: 'Opgelost', ignored: 'Genegeerd' };
const when = (d: string) => new Date(d).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const STRIPE: Record<AppErrorStatus, string> = { new: 'var(--bad)', known: 'var(--warn)', fixed: 'var(--ok)', ignored: 'var(--muted)' };

function Row({ e, i, open, onToggle, onChanged }: { e: AppErrorData; i: number; open: boolean; onToggle: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<AppErrorData | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [fixLink, setFixLink] = useState('');
  useEffect(() => { if (open && !detail) appErrorsApi.get(e.id).then((r) => setDetail(r.error)).catch((x) => setErr(x.message)); }, [open, detail, e.id]);
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setErr('');
    try { const r = await fn() as { delegationId?: string } | undefined; if (r?.delegationId) setFixLink(`/settings/adminprompt?delegation=${r.delegationId}`); onChanged(); }
    catch (x) { setErr((x as Error).message); }
    setBusy('');
  };
  const link = fixLink || (e.delegation_id && e.status === 'known' ? `/settings/adminprompt?delegation=${e.delegation_id}` : '');
  return (
    <div className="wa-row-in err-card" style={{ ['--i' as string]: i, ['--s' as string]: STRIPE[e.status] }}>
      <button type="button" onClick={onToggle} aria-expanded={open} className="err-head">
        <span className="err-title">{e.message}</span>
        <span className="err-meta block"><b>{STATUS[e.status]}</b> · {SOURCE[e.source]} · {e.location ?? 'plek onbekend'}</span>
        <span className="err-meta block">{e.count}x · laatst {when(e.last_seen)}</span>
        <svg className="err-chev" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 9l6 6 6-6" /></svg>
      </button>
      {open && (
        <div className="user-edit mx-4 mb-4 space-y-2">
          <div className="text-xs text-(--muted)">Eerste keer {when(e.first_seen)}{e.fixed_at ? ` · opgelost ${when(e.fixed_at)}` : ''}</div>
          {Object.keys(e.context ?? {}).length > 0 && (
            <pre className="text-xs bg-(--surface-2,rgba(128,128,128,.12)) rounded-lg p-2 overflow-x-auto whitespace-pre-wrap break-all">{JSON.stringify(e.context, null, 2)}</pre>
          )}
          {detail?.stack && <pre className="text-xs bg-(--surface-2,rgba(128,128,128,.12)) rounded-lg p-2 overflow-x-auto whitespace-pre-wrap break-all max-h-64">{detail.stack}</pre>}
          {err && <p className="text-sm text-(--bad)">{err}</p>}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {e.status !== 'fixed' && e.status !== 'ignored' && (
              <button disabled={!!busy} onClick={() => act('fix', () => appErrorsApi.fix(e.id))} className="px-3 py-1.5 rounded-lg text-sm bg-(--accent-strong) text-white disabled:opacity-50 transition-transform active:scale-95">{busy === 'fix' ? 'Bezig…' : 'Laat Builder fixen'}</button>
            )}
            {e.status !== 'fixed' && <button disabled={!!busy} onClick={() => act('resolve', () => appErrorsApi.resolve(e.id))} className="px-3 py-1.5 rounded-lg text-sm bg-emerald-600 text-white disabled:opacity-50">Opgelost</button>}
            {e.status !== 'ignored' && <button disabled={!!busy} onClick={() => act('ignore', () => appErrorsApi.ignore(e.id))} className="px-3 py-1.5 rounded-lg text-sm border border-(--border) text-(--text) disabled:opacity-50">Negeren</button>}
            {(e.status === 'fixed' || e.status === 'ignored') && <button disabled={!!busy} onClick={() => act('reopen', () => appErrorsApi.reopen(e.id))} className="px-3 py-1.5 rounded-lg text-sm border border-(--border) text-(--text) disabled:opacity-50">Heropenen</button>}
            {link && <Link href={link} className="text-sm text-(--accent-strong) underline">Bekijk het werk van Builder</Link>}
          </div>
        </div>
      )}
    </div>
  );
}

function Errors() {
  const router = useRouter();
  const params = useSearchParams();
  const user = useAuthStore((s) => s.user);
  const [status, setStatus] = useState('');
  const [source, setSource] = useState('');
  const [q, setQ] = useState('');
  const [items, setItems] = useState<AppErrorData[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [open, setOpen] = useState<string | null>(params.get('id'));
  const [err, setErr] = useState('');
  const chipsRef = useRef<HTMLDivElement>(null);
  const fadeChips = useCallback(() => {
    const el = chipsRef.current; if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    (el.parentElement ?? el).style.setProperty('--fr', max > 1 && el.scrollLeft < max - 1 ? '28px' : '0px');
  }, []);
  useEffect(() => {
    const el = chipsRef.current; if (!el) return;
    fadeChips();
    el.addEventListener('scroll', fadeChips, { passive: true }); window.addEventListener('resize', fadeChips);
    return () => { el.removeEventListener('scroll', fadeChips); window.removeEventListener('resize', fadeChips); };
  }, [fadeChips, user]);
  useEffect(() => { if (user && user.role !== 'admin') router.replace('/settings'); }, [user, router]);
  const load = useCallback(() => {
    appErrorsApi.list({ status, source, q }).then((r) => { setItems(r.errors); setCounts(r.counts); setErr(''); }).catch((e) => setErr(e.message));
  }, [status, source, q]);
  useEffect(() => { if (user?.role !== 'admin') return; const t = setTimeout(load, q ? 250 : 0); return () => clearTimeout(t); }, [user, load, q]);
  if (!user || user.role !== 'admin') return null;
  const on = (v: boolean) => (v ? 'is-on' : '');
  return (
    <div className="w-full space-y-3 page-in">
      <div>
        <h1 className="text-xl font-semibold text-(--text)">Fouten</h1>
        <p className="text-[12.5px] text-(--muted) mt-1">Eén regel per soort fout · opgeruimd na 30 dagen</p>
      </div>
      <div className="err-chips-wrap">
        <div ref={chipsRef} className="err-chips">
          <button className={`err-chip ${on(status === '')}`} onClick={() => setStatus('')}>Alles</button>
          {(Object.keys(STATUS) as AppErrorStatus[]).map((s) => (
            <button key={s} className={`err-chip ${on(status === s)}`} onClick={() => setStatus(status === s ? '' : s)}>{STATUS[s]}{(counts[s] ?? 0) > 0 && <em>{counts[s]}</em>}</button>
          ))}
        </div>
      </div>
      <div className="flex gap-2 items-center">
        <select value={source} onChange={(e) => setSource(e.target.value)} aria-label="Bron" className="err-field">
          <option value="">Alle bronnen</option>
          {(Object.keys(SOURCE) as AppErrorSource[]).map((s) => <option key={s} value={s}>{SOURCE[s]}</option>)}
        </select>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoeken…" aria-label="Zoeken" className="err-field flex-1 min-w-0" />
      </div>
      {err && <p className="text-sm text-(--bad)">Fout: {err}</p>}
      {items.length === 0 && !err ? <EmptyState icon={NavIcons.check('w-10 h-10')} title="Geen fouten" /> : (
        <div className="space-y-2">
          {items.map((e, i) => <Row key={e.id} e={e} i={i} open={open === e.id} onToggle={() => setOpen(open === e.id ? null : e.id)} onChanged={load} />)}
        </div>
      )}
    </div>
  );
}

export default function ErrorsPage() { return <Suspense fallback={null}><Errors /></Suspense>; }
