'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from '@/lib/i18n';
import clsx from 'clsx';
import { usage as usageApi, type AnthropicUsage, type UsageWindow } from '@/lib/api';
import { MeterRing, usePop } from '@/components/ui/MeterRing';

const POLL_MS = 45_000;

function resetLabel(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
  if (d.getTime() - Date.now() < 24 * 3_600_000) return `reset om ${time}`;
  return `reset ${d.toLocaleDateString('nl-NL', { weekday: 'long' })} ${time}`;
}

function lv(pct: number): string {
  if (pct >= 95) return 'var(--bad)';
  if (pct >= 80) return 'var(--warn)';
  return 'var(--ok)';
}

/** Compact reset for the meter line: "18:00" within a day, otherwise the short weekday ("vr 09:00") */
function resetShort(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
  if (d.getTime() - Date.now() < 24 * 3_600_000) return time;
  return `${d.toLocaleDateString('nl-NL', { weekday: 'short' }).replace('.', '')} ${time}`;
}

/** Counts from the previous value to the new one (~500 ms ease-out) when it moved 1 point or more. */
function useCountUp(target: number): number {
  const [v, setV] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    const start = from.current;
    if (Math.abs(target - start) < 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      from.current = target; setV(target); return;
    }
    let raf = 0;
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 500);
      const cur = start + (target - start) * (1 - Math.pow(1 - k, 3));
      from.current = cur; setV(cur);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target]);
  return v;
}

/** text dimming for old data: only label and numbers, the dots keep full colour (contrast, review Designer) */
const DIM = 'opacity-80 dark:opacity-75';

/** One ring item in the row (Designer 2026-11-27): ring 14px, label muted, % weight 500; reset inline from 768px. */
function Inline({ label, w, stale = '' }: { label: string; w: UsageWindow; stale?: string }) {
  const pct = Math.round(w.pct);
  const shownPct = Math.round(useCountUp(pct));
  const short = resetShort(w.resetAt);
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap" style={{ ['--lv' as string]: lv(w.pct) }}>
      <MeterRing pct={pct} />
      <span className={clsx('text-(--muted) transition-opacity duration-300 motion-reduce:transition-none', stale && DIM)}>{label}</span>
      <span className={clsx('tabular-nums font-medium transition-[opacity,color] duration-300 motion-reduce:transition-none', pct >= 80 ? 'text-(--lv)' : 'text-(--text)', stale && DIM)}>{shownPct}%</span>
      {short && <span className={clsx('hidden md:inline tabular-nums text-(--muted)', stale ? DIM : 'opacity-80')}>· {short}</span>}
    </span>
  );
}

/** Detail row in the popover: ring 22px, name, reset, % right. */
function Detail({ label, w }: { label: string; w: UsageWindow }) {
  const pct = Math.round(w.pct);
  return (
    <div className="flex items-center gap-2.5 py-1.5" style={{ ['--lv' as string]: lv(w.pct) }}>
      <MeterRing pct={pct} size={22} />
      <div className="min-w-0 flex-1">
        <div className="text-[13px] text-(--text)">{label}</div>
        {w.resetAt && <div className="text-xs text-(--muted)">{resetLabel(w.resetAt)}</div>}
      </div>
      <div className={clsx('text-base font-semibold tabular-nums', pct >= 80 ? 'text-(--lv)' : 'text-(--text)')}>{pct}%</div>
    </div>
  );
}

type Shown = { data: AnthropicUsage; acct: { n: number; total: number; email: string | null } | null };

const STORE_KEY = 'cc:usage-meter';
/** older than this counts as not current (dimmed), even when the backend did not flag it */
const OLD_MS = 3 * 60_000;

/** ChatWindow fires this after every finished answer (done event) */
export const USAGE_REFRESH_EVENT = 'cc:usage-refresh';

function readStored(): Shown | null {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    const v = raw ? (JSON.parse(raw) as Shown) : null;
    return v && v.data && (v.data.session || v.data.weekly) ? v : null;
  } catch { return null; }
}

function timeLabel(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
  return Date.now() - d.getTime() > 20 * 3_600_000 ? `${d.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' })} ${time}` : time;
}

/**
 * Claude subscription usage (current 5-hour session + week) as one line under the chat composer:
 * "● Sessie 44%  ● Week 78%". The dot turns amber at 80% and red at 95%; the tooltip shows the reset.
 * Always visible: the last known values come from localStorage before the first fetch, and a failed
 * fetch keeps them (dimmed, tooltip "laatst bijgewerkt hh:mm"). Refreshes every 45 s, on focus and
 * right after every finished answer.
 */
export default function UsageMeter() {
  const t = useTranslations('ui');
  const popRef = useRef<HTMLDivElement>(null);
  const pop = usePop(popRef);
  const [shown, setShown] = useState<Shown | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let alive = true;
    const stored = readStored();
    if (stored) setShown(stored);
    const load = (fresh = false) => usageApi.get(fresh).then((r) => {
      if (!alive) return;
      setNow(Date.now());
      const d = r.anthropic;
      if (!d || (!d.session && !d.weekly)) return; // nothing known: keep what is shown
      const list = r.accounts ?? [];
      const active = list.find((a) => a.active);
      const next: Shown = { data: d, acct: list.length > 1 && active ? { n: active.slot + 1, total: list.length, email: active.email } : null };
      setShown(next);
      try { localStorage.setItem(STORE_KEY, JSON.stringify(next)); } catch { /* private mode */ }
    }).catch(() => { if (alive) setNow(Date.now()); });
    void load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, POLL_MS);
    const onFocus = () => { void load(); };
    const onVisible = () => { if (document.visibilityState === 'visible') void load(); };
    // the answer's usage reaches the endpoint a moment later: ask fresh shortly after done
    let doneTimer: ReturnType<typeof setTimeout> | undefined;
    const onDone = () => { clearTimeout(doneTimer); doneTimer = setTimeout(() => { void load(true); }, 1500); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener(USAGE_REFRESH_EVENT, onDone);
    return () => {
      alive = false; clearInterval(t); clearTimeout(doneTimer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener(USAGE_REFRESH_EVENT, onDone);
    };
  }, []);

  // crossfade (200 ms) from the empty line to the first data
  const [skel, setSkel] = useState(true);
  useEffect(() => {
    if (!shown) return;
    const t = setTimeout(() => setSkel(false), 200);
    return () => clearTimeout(t);
  }, [shown]);

  const empty = (
    <div className={clsx('flex items-center gap-3 min-w-0 overflow-hidden text-xs text-(--muted) transition-opacity duration-200 motion-reduce:transition-none [grid-area:1/1]', shown && 'opacity-0')}
      role="status" aria-label={t('usageLoading')}>
      <span className="usage-pulse inline-flex items-center gap-1.5 whitespace-nowrap"><span className="w-1.5 h-1.5 rounded-full bg-(--border)" aria-hidden />{t('session')} <span className="tabular-nums" aria-hidden>--</span></span>
      <span className="usage-pulse inline-flex items-center gap-1.5 whitespace-nowrap"><span className="w-1.5 h-1.5 rounded-full bg-(--border)" aria-hidden />{t('week')} <span className="tabular-nums" aria-hidden>--</span></span>
    </div>
  );

  if (!shown) return <div className="grid min-w-0">{empty}</div>;

  const { data, acct } = shown;
  const fetchedMs = data.fetchedAt ? Date.parse(data.fetchedAt) : NaN;
  const old = !!data.stale || (Number.isFinite(fetchedMs) && now - fetchedMs > OLD_MS);
  const updated = timeLabel(data.fetchedAt);
  const staleLabel = old ? updated : '';

  return (
    <div className="grid min-w-0">
      {skel && empty}
      <div ref={popRef} className={clsx('relative min-w-0 [grid-area:1/1] flex', skel && 'animate-[dgFadeIn_200ms_ease_both] motion-reduce:animate-none')}>
        <button type="button" onClick={() => pop.setOpen((o) => !o)} aria-expanded={pop.open} aria-haspopup="dialog"
          className={clsx('flex items-center gap-2.5 h-8 -my-1.5 -ml-1.5 px-1.5 rounded-lg min-w-0 overflow-hidden text-xs transition-colors duration-150 hover:bg-[color-mix(in_srgb,var(--text)_7%,transparent)]',
            pop.open && 'bg-[color-mix(in_srgb,var(--text)_7%,transparent)]')}
          aria-label={staleLabel ? `Claude-gebruik, laatst bijgewerkt ${staleLabel}` : 'Claude-gebruik, details'}
          title={staleLabel ? `Laatst bijgewerkt ${staleLabel}` : undefined}>
          {acct && (
            <span key={acct.n} className="inline-flex items-center gap-1 h-[22px] pl-1.5 pr-2 rounded-full bg-[color-mix(in_srgb,var(--text)_5%,transparent)] border border-[color-mix(in_srgb,var(--text)_9%,transparent)] text-(--text) tabular-nums whitespace-nowrap animate-[dgFadeIn_200ms_ease_both] motion-reduce:animate-none">
              <svg className="w-3 h-3 text-(--accent)" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="8" r="3.5" /><path d="M5 20a7 7 0 0 1 14 0" /></svg>
              <span>{acct.n}<span className="text-(--muted)">/{acct.total}</span></span>
            </span>
          )}
          {data.session && <Inline label={t('session')} w={data.session} stale={staleLabel} />}
          {data.weekly && <Inline label={t('week')} w={data.weekly} stale={staleLabel} />}
          {staleLabel && (
            <span className={clsx('inline-flex items-center gap-1 whitespace-nowrap tabular-nums text-(--muted)', DIM)}>
              <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
              </svg>
              <span className="hidden md:inline">{staleLabel}</span>
            </span>
          )}
        </button>
        {pop.mounted && (
          <div role="dialog" aria-label="Claude-gebruik" data-up="true" data-state={pop.open ? 'open' : 'closed'}
            className="glass-menu glass-menu-anim meter-pop origin-bottom-left absolute left-[-6px] bottom-full mb-3 w-72 max-w-[calc(100vw-24px)] rounded-card p-3 z-50">
            <div className="flex items-baseline justify-between mb-1">
              <span className="text-xs font-medium text-(--muted)">Claude-gebruik</span>
              {acct && <span className="text-xs text-(--muted)" title={acct.email ?? undefined}>account {acct.n} van {acct.total}</span>}
            </div>
            {data.session && <Detail label={t('session')} w={data.session} />}
            {data.weekly && <Detail label={t('week')} w={data.weekly} />}
            {staleLabel && <div className="mt-1 text-xs text-(--muted)">Laatst bijgewerkt {staleLabel}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
