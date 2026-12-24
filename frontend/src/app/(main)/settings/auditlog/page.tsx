'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from '@/lib/i18n';
import { useAuthStore } from '@/lib/store';
import { isAdminRole } from '@/lib/roles';
import { useAuditHealth, auditAttention } from '@/components/audit/useAuditHealth';

type Row = {
  id: string; ts: string; actor_type: string; user_id: string | null; user_name: string | null; agent_name: string | null; task_name?: string | null;
  conversation_id: string | null; delegation_id: string | null; run_id: string | null; attribution?: string | null; trigger: string | null; source: string | null;
  system_type: string; system_name: string | null; action: string; target: string | null; status: string; risk: string | null;
  duration_ms: number | null; truncated?: boolean; error?: string | null; output_preview?: string | null;
  input?: unknown; output?: string | null; ip?: string | null; content_hidden?: boolean;
};
type LegacyRow = { id: string; ts: string; user_name: string | null; action: string; resource_type: string | null; resource_id: string | null; ip: string | null; metadata: unknown };
type Meta = {
  visibility: 'all' | 'own' | 'admin'; isAdmin: boolean; systemTypes: string[]; actorTypes: string[]; statuses: string[]; risks: string[];
  disabledTypes: string[]; hiddenContentTypes: string[]; retentionDays: number; users: { id: string; name: string }[]; agents: { agent_id: string | null; agent_name: string }[];
};
type Period = '' | 'today' | '7' | '30' | 'custom';
type Filters = { q: string; period: Period; from: string; to: string; user: string; agent: string; system_type: string; status: string; risk: string; action: string };
const EMPTY: Filters = { q: '', period: '', from: '', to: '', user: '', agent: '', system_type: '', status: '', risk: '', action: '' };

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const startOf = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d, 0, 0, 0, 0); };
const endOf = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d, 23, 59, 59, 999); };
const daysAgo = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return ymd(d); };
/** Period chips become a local start-of-day (and end-of-day for "Tot") so a date-only value covers the whole day. */
function range(f: Filters): { from?: string; to?: string } {
  if (f.period === 'today') return { from: startOf(ymd(new Date())).toISOString() };
  if (f.period === '7') return { from: startOf(daysAgo(7)).toISOString() };
  if (f.period === '30') return { from: startOf(daysAgo(30)).toISOString() };
  if (f.period === 'custom') return { from: f.from ? startOf(f.from).toISOString() : undefined, to: f.to ? endOf(f.to).toISOString() : undefined };
  return {};
}
function toQuery(f: Filters, tab: 'log' | 'legacy', cursor?: string | null): string {
  const p = new URLSearchParams();
  const r = range(f);
  if (f.q) p.set('q', f.q);
  if (r.from) p.set('from', r.from);
  if (r.to) p.set('to', r.to);
  if (f.action) p.set('action', f.action);
  if (f.user) p.set('user', f.user);
  if (tab === 'log') (['agent', 'system_type', 'status', 'risk'] as const).forEach((k) => { if (f[k]) p.set(k, f[k]); });
  if (cursor) p.set('cursor', cursor);
  return p.toString();
}

async function api<T>(path: string): Promise<T> {
  const r = await fetch(`/api/audit${path}`, { credentials: 'include' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d as { error?: string }).error ?? `Error ${r.status}`);
  return d as T;
}

const isHi = (r: string | null) => r === 'hoog' || r === 'high';
const isMid = (r: string | null) => r === 'midden' || r === 'middel' || r === 'medium';
const barOf = (r: Row): 'ok' | 'warn' | 'bad' => (r.status === 'fout' || r.status === 'geweigerd' || isHi(r.risk) ? 'bad' : isMid(r.risk) ? 'warn' : r.status !== 'ok' && r.status !== 'success' ? 'warn' : 'ok');

const metaOf = (m: unknown): Record<string, unknown> => {
  if (m && typeof m === 'object') return m as Record<string, unknown>;
  if (typeof m === 'string') { try { const o = JSON.parse(m); return o && typeof o === 'object' ? o : {}; } catch { return {}; } }
  return {};
};
const catOf = (a: string): 'LOGIN' | 'PUSH' | 'AGENT' | 'TAAK' | 'BEHEER' => /^(user\.)?login|^logout|^user\.(login|logout)/.test(a) ? 'LOGIN' : a.startsWith('push') ? 'PUSH' : a.startsWith('agent') ? 'AGENT' : a.startsWith('task') ? 'TAAK' : 'BEHEER';
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(v);
const isFailed = (a: string) => a === 'user.login.failed';

export default function AuditlogPage() {
  const t = useTranslations('audit');
  const user = useAuthStore((s) => s.user);
  const admin = isAdminRole(user?.role);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [tab, setTab] = useState<'log' | 'legacy'>('log');
  const [f, setF] = useState<Filters>(EMPTY);          // applied (desktop edits it directly)
  const [qText, setQText] = useState('');              // search box, debounced into f.q
  const [draft, setDraft] = useState<Filters>(EMPTY);  // sheet
  const [sheet, setSheet] = useState<'' | 'open' | 'closing'>('');
  const [count, setCount] = useState<{ count: number; capped: boolean } | null>(null);
  const [about, setAbout] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [legacy, setLegacy] = useState<LegacyRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Row | null>(null);
  const [detail, setDetail] = useState<Row | null>(null);
  const reqId = useRef(0);
  const health = useAuditHealth(admin);
  const attn = auditAttention(health);

  useEffect(() => { api<Meta>('/meta').then(setMeta).catch((e) => setError((e as Error).message)); }, []);
  useEffect(() => { const id = setTimeout(() => setF((p) => (p.q === qText ? p : { ...p, q: qText })), 350); return () => clearTimeout(id); }, [qText]);

  const load = useCallback(async (fl: Filters, cursor: string | null, which: 'log' | 'legacy') => {
    const my = ++reqId.current;
    setLoading(true); setError('');
    try {
      const q = toQuery(fl, which, cursor);
      if (which === 'log') {
        const d = await api<{ items: Row[]; next: string | null }>(`/?${q}`);
        if (my !== reqId.current) return;
        setRows((prev) => cursor ? [...prev, ...d.items] : d.items); setNext(d.next);
      } else {
        const d = await api<{ items: LegacyRow[]; next: string | null }>(`/legacy?${q}`);
        if (my !== reqId.current) return;
        setLegacy((prev) => cursor ? [...prev, ...d.items] : d.items); setNext(d.next);
      }
    } catch (e) { if (my === reqId.current) setError((e as Error).message); } finally { if (my === reqId.current) setLoading(false); }
  }, []);
  useEffect(() => { void load(f, null, tab); }, [f, tab, load]);

  // Result count for the sheet button, from the draft filters (debounced).
  useEffect(() => {
    if (!sheet || tab !== 'log') return;
    let alive = true;
    const id = setTimeout(() => { api<{ count: number; capped: boolean }>(`/count?${toQuery(draft, 'log')}`).then((c) => { if (alive) setCount(c); }).catch(() => { if (alive) setCount(null); }); }, 250);
    return () => { alive = false; clearTimeout(id); };
  }, [draft, sheet, tab]);

  const showDetail = async (r: Row) => {
    setOpen(r); setDetail(null);
    try { const d = await api<{ item: Row }>(`/detail/${encodeURIComponent(r.id)}?t=${encodeURIComponent(r.ts)}`); setDetail(d.item); }
    catch (e) { setError((e as Error).message); }
  };

  const openSheet = () => { setDraft({ ...f, q: qText }); setCount(null); setSheet('open'); };
  const closeSheet = () => { setSheet('closing'); setTimeout(() => setSheet(''), 200); };
  const applySheet = () => { setQText(draft.q); setF({ ...draft }); closeSheet(); };
  useEffect(() => {
    if (!sheet) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') closeSheet(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [sheet]);

  const setField = (k: keyof Filters, v: string) => setF((p) => ({ ...p, [k]: v } as Filters));
  const setPeriod = (p: Period) => setF((x) => ({ ...x, period: p, from: p === 'custom' ? (x.from || daysAgo(7)) : '', to: p === 'custom' ? (x.to || ymd(new Date())) : '' }));
  const fmtTime = (ts: string) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const fmtTimeS = (ts: string) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const fmt = (ts: string) => new Date(ts).toLocaleString();
  const dayLabel = (ts: string) => {
    const d = new Date(ts); const today = ymd(new Date()); const y = new Date(); y.setDate(y.getDate() - 1);
    if (ymd(d) === today) return t('dayToday');
    if (ymd(d) === ymd(y)) return t('dayYesterday');
    return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'long' });
  };

  const riskPill = (r: Row) => isHi(r.risk) ? <span className="al-rk" data-r="hi">{t('riskHigh')}</span> : isMid(r.risk) ? <span className="al-rk" data-r="mid">{t('riskMid')}</span> : null;
  const tagOf = (r: Row): string | null => (r.trigger === 'delegatie' || r.delegation_id) ? t('tagDelegation') : r.trigger === 'taak' ? t('tagTask') : r.source === 'proxy' ? t('tagProxy') : r.trigger === 'chat' ? t('tagChat') : null;
  /** Wie: "Builder namens Sam", "Builder namens taak X" or just "Sam" (a proxy call from a regular chat has no agent). */
  const who = (r: Row, withTag: boolean) => {
    const tag = tagOf(r);
    const person = r.user_name;
    const tagEl = withTag && tag ? <span className="al-tag">{tag}</span> : null;
    if (r.agent_name) {
      const taskLine = r.trigger === 'taak' && r.task_name;
      return <>
        <b>{r.agent_name}</b>
        {taskLine ? <> {t('onBehalfTask')} <b>{r.task_name}</b></> : person ? <> {t('onBehalf')} <b>{person}</b></> : null}
        {tagEl}
      </>;
    }
    return <><b>{person ?? t('unknownActor')}</b>{tagEl}</>;
  };
  const whoText = (r: Row) => [r.agent_name, r.trigger === 'taak' && r.task_name ? `${t('onBehalfTask')} ${r.task_name}` : r.agent_name && r.user_name ? `${t('onBehalf')} ${r.user_name}` : r.user_name ?? t('unknownActor')].filter(Boolean).join(' ');

  // chips (active filters, not the search text)
  const chips = useMemo(() => {
    const c: { key: string; label: string; clear: () => void }[] = [];
    if (f.period) c.push({ key: 'period', label: f.period === 'today' ? t('chipToday') : f.period === '7' ? t('chip7') : f.period === '30' ? t('chip30') : t('chipRange', { from: f.from ? new Date(f.from).toLocaleDateString() : '…', to: f.to ? new Date(f.to).toLocaleDateString() : '…' }), clear: () => setPeriod('') });
    const un = meta?.users.find((u) => u.id === f.user)?.name;
    if (f.user) c.push({ key: 'user', label: `${t('user')}: ${un ?? f.user}`, clear: () => setField('user', '') });
    if (f.agent && tab === 'log') c.push({ key: 'agent', label: `${t('agent')}: ${f.agent}`, clear: () => setField('agent', '') });
    if (f.system_type && tab === 'log') c.push({ key: 'system', label: `${t('system')}: ${f.system_type}`, clear: () => setField('system_type', '') });
    if (f.status && tab === 'log') c.push({ key: 'status', label: `${t('status')}: ${f.status}`, clear: () => setField('status', '') });
    if (f.risk && tab === 'log') c.push({ key: 'risk', label: `${t('risk')}: ${f.risk}`, clear: () => setField('risk', '') });
    if (f.action) c.push({ key: 'action', label: `${t('action')}: ${f.action}`, clear: () => setField('action', '') });
    return c;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f, meta, tab, t]);
  const clearAll = () => { setQText(''); setF(EMPTY); };

  const agents = meta ? [...new Set(meta.agents.map((a) => a.agent_name))] : [];
  const sel = (value: string, onChange: (v: string) => void, label: string, opts: [string, string][], aria?: string) => (
    <select value={value} onChange={(e) => onChange(e.target.value)} className="al-sel" aria-label={aria ?? label} style={value ? undefined : { color: 'var(--muted)' }}>
      <option value="">{label}</option>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  );
  const filterSelects = (v: Filters, set: (k: keyof Filters, val: string) => void, labels: boolean) => {
    const wrap = (label: string, el: React.ReactNode) => labels ? <div><label className="al-fl">{label}{el}</label></div> : <>{el}</>;
    const o = (label: string, el: (aria: string) => React.ReactNode) => wrap(label, el(label));
    const first = (label: string) => labels ? t('all') : label;
    return <>
      {o(t('user'), (a) => sel(v.user, (x) => set('user', x), first(t('user')), (meta?.users ?? []).map((u) => [u.id, u.name]), a))}
      {tab === 'log' && <>
        {o(t('agent'), (a) => sel(v.agent, (x) => set('agent', x), first(t('agent')), agents.map((n) => [n, n]), a))}
        {o(t('system'), (a) => sel(v.system_type, (x) => set('system_type', x), first(t('system')), (meta?.systemTypes ?? []).map((s) => [s, s]), a))}
        {o(t('status'), (a) => sel(v.status, (x) => set('status', x), first(t('status')), (meta?.statuses ?? []).map((s) => [s, s]), a))}
        {o(t('risk'), (a) => sel(v.risk, (x) => set('risk', x), first(t('risk')), (meta?.risks ?? []).map((s) => [s, s]), a))}
      </>}
    </>;
  };

  const shown = tab === 'log' ? rows : legacy;
  const groups = useMemo(() => {
    const out: { day: string; items: Row[] }[] = [];
    rows.forEach((r) => { const d = dayLabel(r.ts); const last = out[out.length - 1]; if (last && last.day === d) last.items.push(r); else out.push({ day: d, items: [r] }); });
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, t]);

  const legacyGroups = useMemo(() => {
    const out: { day: string; items: LegacyRow[] }[] = [];
    legacy.forEach((r) => { const d = dayLabel(r.ts); const last = out[out.length - 1]; if (last && last.day === d) last.items.push(r); else out.push({ day: d, items: [r] }); });
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legacy, t]);
  const legacyReason = (r: LegacyRow) => { const m = metaOf(r.metadata); return typeof m.reason === 'string' ? m.reason : ''; };
  const legacyTag = (r: LegacyRow) => { const m = metaOf(r.metadata); return typeof m.method === 'string' ? m.method : ''; };
  const legacyRes = (r: LegacyRow) => (
    <>{r.resource_type ? ` · ${r.resource_type}` : ''}{r.resource_id && !isUuid(r.resource_id) ? ` · ${r.resource_id}` : null}{r.resource_id && isUuid(r.resource_id) ? <> {'· '}<span className="al-id">{r.resource_id.slice(0, 6)}…</span></> : null}</>
  );
  const searchPh = tab === 'legacy' ? t('searchPhLegacy') : t('searchPh');

  const notice = meta?.visibility === 'own' ? t('noticeOwn') : meta?.visibility === 'admin' ? t('noticeAdmin') : t('notice');
  const filterCount = chips.length;
  const resultLabel = count ? (count.capped ? t('showResultsCapped', { n: count.count }) : count.count === 1 ? t('showResultsOne') : t('showResults', { n: count.count })) : t('showResultsAny');

  if (!user) return null;
  let idx = 0;
  return (
    <div className="al">
      <h1 className="text-xl font-semibold text-(--text)">{t('title')}</h1>
      <p className="al-sub">
        <span className="al-mob">{tab === 'legacy' ? t('introLegacy') : t('introShort')} </span>
        <button type="button" className="al-link" aria-expanded={about} onClick={() => setAbout((v) => !v)}>{t('about')}</button>
        {meta && <> · {t('retentionShort', { days: meta.retentionDays })}</>}
      </p>
      <div className="al-about" data-open={about}>
        <div><div className="al-box" aria-hidden={!about}>
          <p>{tab === 'legacy' ? t('introLegacy') : t('intro')}</p>{tab === 'log' && <p>{notice}</p>}
          {meta && meta.hiddenContentTypes.length > 0 && <p>{t('hiddenWarn', { types: meta.hiddenContentTypes.join(', ') })}</p>}
        </div></div>
      </div>

      {admin && health && tab === 'log' && (
        <div className="mb-[10px]">
          <button type="button" className="al-stat" data-bad={attn > 0} aria-expanded={healthOpen} aria-label={t('statusAria')} onClick={() => setHealthOpen((v) => !v)}>
            <i className="al-dot" aria-hidden style={{ '--c': attn > 0 ? 'var(--al-bad)' : 'var(--al-ok)' } as React.CSSProperties} />
            <span>{attn > 0 ? (attn === 1 ? t('stAttnOne') : t('stAttn', { n: attn })) : t('stOk')}</span>
            <span className="m">{t('stWritten', { n: health.written.toLocaleString() })}</span>
            <i className="al-chev" aria-hidden />
          </button>
          <div className="al-health" data-open={healthOpen}>
            <div><div className="al-panel" aria-hidden={!healthOpen}>
              {attn > 0 && (
                <ul className="al-warns" role="alert">
                  {health.dropped > 0 && <li>{t('warnDropped', { n: health.dropped })}</li>}
                  {health.failed > 0 && <li>{t('warnFailed', { n: health.failed })}</li>}
                  {health.inFile > 0 && <li>{t('warnInFile', { n: health.inFile })}</li>}
                  {health.disabledTypes.length > 0 && <li>{t('warnDisabled', { types: health.disabledTypes.join(', ') })}</li>}
                </ul>
              )}
              <div className="al-cnt">
                {([
                  [t('hWritten'), health.written, false], [t('hFailed'), health.failed, health.failed > 0], [t('hDropped'), health.dropped, health.dropped > 0],
                  [t('hQueued'), health.queued, false], [t('hProxyNoAgent'), health.attribution?.proxyNoAgent ?? 0, false], [t('hProxyNoRun'), health.attribution?.proxyNoRun ?? 0, false],
                ] as [string, number, boolean][]).map(([l, v, bad]) => <div key={l}><b data-bad={bad}>{v.toLocaleString()}</b><span>{l}</span></div>)}
              </div>
              <p className="al-foot">{t('hSinceNote', { since: health.since ? new Date(health.since).toLocaleString() : '-', file: health.inFile, off: health.disabledTypes.length })}</p>
              <p className="al-foot" style={{ marginTop: 4 }}>{t('hNeutralNote')}</p>
            </div></div>
          </div>
        </div>
      )}

      {/* desktop: one toolbar */}
      <div className="al-tb al-desk">
        {admin && <Seg tab={tab} onChange={(k) => { setTab(k); setNext(null); }} t={t} />}
        <input value={qText} onChange={(e) => setQText(e.target.value)} placeholder={searchPh} maxLength={200} className="al-in" aria-label={t('search')} />
        <select value={f.period} onChange={(e) => setPeriod(e.target.value as Period)} className="al-sel" aria-label={t('period')} style={f.period ? undefined : { color: 'var(--muted)' }}>
          <option value="">{t('pAny')}</option><option value="today">{t('pToday')}</option><option value="7">{t('p7')}</option><option value="30">{t('p30')}</option><option value="custom">{t('pCustom')}</option>
        </select>
        {f.period === 'custom' && <>
          <input type="date" className="al-sel" aria-label={t('dateFrom')} value={f.from} max={f.to || undefined} onChange={(e) => setField('from', e.target.value)} />
          <input type="date" className="al-sel" aria-label={t('dateTo')} value={f.to} min={f.from || undefined} onChange={(e) => setField('to', e.target.value)} />
        </>}
        {filterSelects(f, setField, false)}
        <input value={f.action} onChange={(e) => setField('action', e.target.value)} placeholder={t('action')} className="al-in" style={{ maxWidth: 150, flex: '0 1 150px' }} aria-label={t('action')} />
      </div>

      {/* mobile: tabs, search + Filters button */}
      <div className="al-mob">
        {admin && <Seg tab={tab} onChange={(k) => { setTab(k); setNext(null); }} t={t} />}
        <div className="al-bar">
          <input value={qText} onChange={(e) => setQText(e.target.value)} placeholder={searchPh} maxLength={200} className="al-in" aria-label={t('search')} />
          <button type="button" className="al-fb" onClick={openSheet} aria-haspopup="dialog">{t('filters')}{filterCount > 0 && <i>{filterCount}</i>}</button>
        </div>
      </div>
      <div className="al-chips" role="group" aria-label={t('filterAria')}>
        {chips.map((c) => (
          <button key={c.key} type="button" className="al-chip" data-on="true" onClick={c.clear} aria-label={`${c.label}. ${t('removeFilter')}`}>{c.label} <u aria-hidden>✕</u></button>
        ))}
        {chips.length > 1 && <button type="button" className="al-chip plain al-desk" onClick={clearAll}>{t('clearAll')}</button>}
      </div>
      {error && <p className="text-sm mb-2" style={{ color: 'var(--bad, var(--accent-text))' }} role="alert">{error}</p>}

      {tab === 'log' ? (
        <>
          <div className="al-mob">
            {groups.map((g) => (
              <section key={g.day}>
                <div className="al-day">{g.day}</div>
                {g.items.map((r) => (
                  <button key={r.id + r.ts} type="button" className="al-e" data-s={barOf(r)} style={{ '--i': idx++ } as React.CSSProperties} onClick={() => showDetail(r)}>
                    <div className="al-l1"><span>{(r.system_type || '').toUpperCase()}{r.system_name ? ` · ${r.system_name}` : ''}</span><span className="t">{fmtTime(r.ts)}</span></div>
                    <div className="al-act">{r.action}{r.target && <em> · {r.target}</em>} {riskPill(r)}</div>
                    <div className="al-who">{who(r, true)}{r.attribution === 'geschat' && <span className="al-tag" title={t('attr_geschat')}>~</span>}</div>
                    {r.content_hidden && <div className="text-xs italic text-(--muted)">{t('contentHidden')}</div>}
                  </button>
                ))}
              </section>
            ))}
          </div>
          <div className="al-rows al-desk" role="table">
            <div className="al-row h" role="row"><span>{t('when')}</span><span>{t('who')}</span><span>{t('what')}</span><span>{t('status')}</span></div>
            {rows.map((r) => (
              <button key={r.id + r.ts} type="button" role="row" className="al-row" style={{ '--i': idx++ } as React.CSSProperties} onClick={() => showDetail(r)}>
                <span className="t">{new Date(r.ts).toLocaleDateString([], { day: 'numeric', month: 'short' })} {fmtTimeS(r.ts)}</span>
                <span className="w" title={whoText(r)}><b>{r.agent_name ?? r.user_name ?? t('unknownActor')}</b>{r.agent_name && r.user_name && <span className="m"> {r.trigger === 'taak' && r.task_name ? `${t('onBehalfTask')} ` : `${t('onBehalf')} `}</span>}{r.agent_name && (r.trigger === 'taak' && r.task_name ? r.task_name : r.user_name)}{tagOf(r) && <span className="m"> · {tagOf(r)}</span>}{r.attribution === 'geschat' && <span className="m" title={t('attr_geschat')}> ~</span>}</span>
                <span className="x">{r.action}<span className="m">{r.target ? ` · ${r.target}` : ''}{` · ${r.system_name ?? r.system_type}`}</span> {riskPill(r)}{r.content_hidden && <span className="m" style={{ fontStyle: 'italic' }}> · {t('contentHidden')}</span>}</span>
                <span><i className="al-ldot" style={{ '--c': r.status === 'ok' || r.status === 'success' ? 'var(--al-ok)' : r.status === 'onbekend' || r.status === 'unknown' ? 'var(--al-warn)' : 'var(--al-bad)' } as React.CSSProperties} />{r.status}</span>
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <div className="al-mob">
            {legacyGroups.map((g) => (
              <section key={g.day}>
                <div className="al-day">{g.day}</div>
                {g.items.map((r) => {
                  const bad = isFailed(r.action); const why = legacyReason(r); const tag = legacyTag(r);
                  return (
                    <div key={r.id} className="al-e nl" data-s={bad ? 'bad' : 'ok'} style={{ '--i': idx++ } as React.CSSProperties}>
                      <div className="al-l1"><span className="k">{catOf(r.action)}</span>{r.ip && <span>· {r.ip}</span>}<span className="t">{fmtTime(r.ts)}</span></div>
                      <div className="al-act">{r.action}{r.resource_type && <em>{legacyRes(r)}</em>}{bad && <> <span className="al-rk" data-r="hi">{t('failedPill')}</span></>}</div>
                      <div className="al-who"><b>{r.user_name ?? t('unknownActor')}</b>{bad && why && <span>{t('reason')}: {why}</span>}{!bad && tag && <span className="al-tag">{tag}</span>}</div>
                    </div>
                  );
                })}
              </section>
            ))}
          </div>
          <div className="al-rows al-desk" role="table">
            <div className="al-row lg h" role="row"><span>{t('when')}</span><span>{t('who')}</span><span>{t('what')}</span><span>IP</span></div>
            {legacy.map((r) => {
              const bad = isFailed(r.action); const why = legacyReason(r); const tag = legacyTag(r);
              return (
                <div key={r.id} role="row" className="al-row lg" style={{ '--i': idx++ } as React.CSSProperties}>
                  <span className="t">{new Date(r.ts).toLocaleDateString([], { day: 'numeric', month: 'short' })} {fmtTimeS(r.ts)}</span>
                  <span className="w"><b>{r.user_name ?? t('unknownActor')}</b>{tag && !bad && <span className="al-tag" style={{ marginLeft: 8 }}>{tag}</span>}</span>
                  <span className="x"><i className="al-ldot" style={{ '--c': bad ? 'var(--al-bad)' : 'var(--al-ok)' } as React.CSSProperties} /><span className="m">{catOf(r.action)} · </span>{r.action}<span className="m">{legacyRes(r)}</span>{bad && <> <span className="al-rk" data-r="hi">{t('failedPill')}</span>{why && <span className="m"> · {t('reason')}: {why}</span>}</>}</span>
                  <span className="m">{r.ip}</span>
                </div>
              );
            })}
          </div>
        </>
      )}
      {loading && <p className="text-sm text-(--muted) mt-3">{t('loading')}</p>}
      {!loading && shown.length === 0 && !error && <p className="text-sm text-(--muted) mt-3">{t('empty')}</p>}
      {next && !loading && <button type="button" onClick={() => load(f, next, tab)} className="al-more mt-3">{t('more')}</button>}

      {sheet && typeof document !== 'undefined' && createPortal(
        <>
          <div className="al-scrim al-mob" data-closing={sheet === 'closing' ? '' : undefined} onClick={closeSheet} />
          <div className="al-sheet al-mob" role="dialog" aria-modal="true" aria-label={t('filters')} data-closing={sheet === 'closing' ? '' : undefined}>
            <div className="al-hd" aria-hidden />
            <div className="al-sh"><b>{t('filters')}</b><button type="button" onClick={() => { setDraft({ ...EMPTY }); }}>{t('reset')}</button></div>
            <div className="al-sbody">
              <span className="al-fl" style={{ marginTop: 0 }}>{t('period')}</span>
              <div className="al-pc">
                {([['today', t('pToday')], ['7', t('p7')], ['30', t('p30')], ['custom', t('pCustom')]] as [Period, string][]).map(([k, l]) => (
                  <button key={k} type="button" className="al-chip" data-on={draft.period === k} aria-pressed={draft.period === k}
                    onClick={() => setDraft((d) => d.period === k ? { ...d, period: '', from: '', to: '' } : { ...d, period: k, from: k === 'custom' ? (d.from || daysAgo(7)) : '', to: k === 'custom' ? (d.to || ymd(new Date())) : '' })}>{l}</button>
                ))}
              </div>
              {draft.period === 'custom' && (
                <div className="al-g2">
                  <div><label className="al-fl">{t('dateFrom')}<input type="date" className="al-sel" value={draft.from} max={draft.to || undefined} onChange={(e) => setDraft({ ...draft, from: e.target.value })} /></label></div>
                  <div><label className="al-fl">{t('dateTo')}<input type="date" className="al-sel" value={draft.to} min={draft.from || undefined} onChange={(e) => setDraft({ ...draft, to: e.target.value })} /></label></div>
                </div>
              )}
              <div className="al-g2">
                {filterSelects(draft, (k, v) => setDraft((d) => ({ ...d, [k]: v } as Filters)), true)}
                <div><label className="al-fl">{t('action')}<input className="al-sel" style={{ paddingRight: 12 }} value={draft.action} placeholder="ssh.exec" onChange={(e) => setDraft({ ...draft, action: e.target.value })} /></label></div>
              </div>
            </div>
            <div className="al-sfoot"><button type="button" className="al-cta" onClick={applySheet}>{tab === 'log' ? resultLabel : t('showResultsAny')}</button></div>
          </div>
        </>, document.body)}

      {open && typeof document !== 'undefined' && createPortal(
        <div className="al-dback" onClick={() => setOpen(null)} role="dialog" aria-modal="true">
          <div className="al-dcard" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-between items-start gap-3">
              <h2 className="text-base font-semibold text-(--text) break-all">{open.action}</h2>
              <button type="button" onClick={() => setOpen(null)} className="text-sm text-(--muted)" style={{ minWidth: 44, minHeight: 44 }} aria-label={t('close')}>✕</button>
            </div>
            {(() => {
              const d = detail ?? open;
              const meta2: [string, string | null | undefined][] = [
                [t('when'), fmt(d.ts)], [t('who'), whoText(d)], [t('system'), d.system_name ?? d.system_type],
                [t('target'), d.target], [t('status'), d.status], [t('risk'), d.risk], [t('duration'), d.duration_ms != null ? `${d.duration_ms} ms` : null],
                [t('trigger'), d.trigger], [t('source'), d.source], [t('run'), d.run_id], [t('attribution'), d.attribution ? t('attr_' + d.attribution) : null], [t('conversation'), d.conversation_id], [t('delegation'), d.delegation_id], ['IP', d.ip],
              ];
              const block = (label: string, v: unknown) => v ? <div><div className="text-xs text-(--muted) mb-1">{label}</div><pre className="al-pre">{typeof v === 'string' ? v : JSON.stringify(v, null, 2)}</pre></div> : null;
              return <>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  {meta2.filter(([, v]) => v).map(([k, v]) => <div key={k} className="contents"><dt className="text-(--muted)">{k}</dt><dd className="break-all text-(--text)">{v}</dd></div>)}
                </dl>
                {d.content_hidden ? <p className="text-sm italic text-(--muted)">{t('contentHidden')}</p> : <>
                  {block(t('input'), d.input)}{block(t('output'), detail ? d.output : d.output_preview)}{block(t('error'), d.error)}
                </>}
                {d.truncated && <p className="text-xs" style={{ color: 'var(--warn, var(--muted))' }}>{t('truncated')}</p>}
                {!detail && <p className="text-xs text-(--muted)">{t('loading')}</p>}
              </>;
            })()}
          </div>
        </div>, document.body)}
    </div>
  );
}

function Seg({ tab, onChange, t }: { tab: 'log' | 'legacy'; onChange: (k: 'log' | 'legacy') => void; t: (k: string) => string }) {
  return (
    <div className="seg al-seg" role="tablist">
      <span className="seg-ind" style={{ transform: `translateX(${tab === 'log' ? 0 : 100}%)` }} aria-hidden />
      {(['log', 'legacy'] as const).map((k) => (
        <button key={k} type="button" role="tab" aria-selected={tab === k} className={`seg-btn${tab === k ? ' seg-btn-on' : ''}`} onClick={() => onChange(k)}>
          {k === 'log' ? t('tabLog') : t('tabLegacy')}
        </button>
      ))}
    </div>
  );
}
