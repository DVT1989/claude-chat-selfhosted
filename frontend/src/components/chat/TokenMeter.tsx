'use client';

import { useEffect, useRef, useState } from 'react';
import { useAuthStore } from '@/lib/store';
import { MeterRing, usePop } from '@/components/ui/MeterRing';

const fmt = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace('.', ',')}k` : String(n));
const MAX_CTX = 200_000;

type Agent = { name: string; output: number; context: number; calls: number };
type Use = { context: number; first: number; output: number; calls: number; live: boolean; agents?: Agent[] };

/**
 * Token indicator in the composer toolbar, right of the + (Designer 2026-11-27): ring + context %,
 * on desktop also "· 54k / 200k". Tap opens a popover with context, output, steps, long prompt and agents.
 * Amber from 100k, red from 150k. Per-user toggle: preferences.token_meter.
 */
export default function TokenMeter({ u: raw }: { u: Use | null }) {
  const enabled = useAuthStore((s) => s.user?.preferences?.token_meter) !== false;
  const u = enabled ? raw : null;
  const [shown, setShown] = useState<Use | null>(u);
  const [vis, setVis] = useState(false);
  useEffect(() => {
    if (u) { setShown(u); const r = requestAnimationFrame(() => setVis(true)); return () => cancelAnimationFrame(r); }
    setVis(false);
    const t = setTimeout(() => setShown(null), 200);
    return () => clearTimeout(t);
  }, [u]);
  const ref = useRef<HTMLDivElement>(null);
  const pop = usePop(ref);
  useEffect(() => { if (!u) pop.setOpen(false); }, [u]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!shown) return null;

  const s = shown;
  const lvl = s.context >= 150_000 ? 'is-r' : s.context >= 100_000 ? 'is-a' : '';
  const pct = Math.min(100, Math.round((s.context / MAX_CTX) * 100));
  const warn = s.first >= 50_000;
  const agents = s.agents ?? [];

  return (
    <div ref={ref} className={`tkm2 ${lvl}${vis ? ' is-in' : ''}`}>
      <button type="button" className="tkm2-btn" aria-expanded={pop.open} aria-haspopup="dialog"
        onClick={() => pop.setOpen((o) => !o)}
        title={`Context ${fmt(s.context)} van ${fmt(MAX_CTX)}`} aria-label={`Context ${pct}%, details`}>
        <MeterRing pct={pct} pulse={s.live} />
        <b className="tkm2-pct">{pct}%</b>
        <span className="tkm2-desk">· {fmt(s.context)} / {fmt(MAX_CTX)}</span>
        {warn && <svg className="tkm2-warn" viewBox="0 0 24 24" aria-label="Lange prompt"><path d="M12 3 2 20h20L12 3zM12 10v4M12 17.5v.01" /></svg>}
      </button>
      {pop.mounted && (
        <div role="dialog" aria-label="Tokens van dit gesprek" data-up="true" data-state={pop.open ? 'open' : 'closed'}
          className="glass-menu glass-menu-anim origin-bottom-left rounded-card tkm2-pop">
          <div className="tkm2-k">Context</div>
          <div className="tkm2-big"><b>{fmt(s.context)}</b><span> / {fmt(MAX_CTX)} · {pct}%</span></div>
          <div className="tkm2-bar"><i style={{ width: `${pct}%` }} /></div>
          <dl className="tkm2-rows">
            <div><dt>Uitvoer</dt><dd>↓ {fmt(s.output)}</dd></div>
            <div><dt>Stappen</dt><dd>{s.calls}</dd></div>
            {warn && <div className="is-warn"><dt>Lange prompt</dt><dd>{fmt(s.first)}</dd></div>}
            {agents.map((a, i) => <div key={i}><dt>{a.name}</dt><dd>↓ {fmt(a.output)}</dd></div>)}
          </dl>
          {s.live && <div className="tkm2-live">Bezig, telt mee</div>}
        </div>
      )}
    </div>
  );
}
