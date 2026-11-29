'use client';

import { useCallback, useEffect, useState } from 'react';
import { Toggle, SettingRow } from '@/components/settings/SettingRow';
import { ConfirmInline, PfHead } from '@/components/settings/ui';

type Cat = 'chats' | 'admin' | 'tasks';
interface CatCfg { enabled: boolean; time: string }
interface Summary { at: string; total: number; reset: number; postponed: number; failed: number }
interface State {
  config: Record<Cat, CatCfg>; last: Record<string, string>; results: Record<string, Summary>;
  counts: Record<string, number>; running: Record<string, boolean>; admin: boolean;
}

const META: Record<Cat, { title: string; desc: string }> = {
  chats: { title: 'Gewone chats', desc: 'Je chats (ook Telegram en WhatsApp). De berichten blijven zichtbaar; Claude begint daarna met een schone context.' },
  admin: { title: 'Admin-chat', desc: 'De beheerchat heeft een eigen reset, los van de gewone chats. De berichten blijven staan.' },
  tasks: { title: 'Automatische taken', desc: 'De taakgesprekken groeien bij elke run. Een reset houdt ze kort; wat de volgende run moet weten staat dan in het geheugen.' },
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`/api/session-reset${path}`, { credentials: 'include', headers: { 'Content-Type': 'application/json' }, ...init });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d as { error?: string }).error ?? `HTTP ${r.status}`);
  return d as T;
}

function when(s?: Summary) {
  if (!s) return null;
  const d = new Date(s.at).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const parts = [`${s.reset} gereset`];
  if (s.postponed) parts.push(`${s.postponed} uitgesteld (bezig of limiet)`);
  if (s.failed) parts.push(`${s.failed} mislukt (sessie behouden)`);
  return `Laatste ronde ${d}: ${parts.join(', ')}`;
}

export default function SessiesPage() {
  const [st, setSt] = useState<State | null>(null);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const anyRunning = !!st && Object.values(st.running).some(Boolean);
  useEffect(() => { if (st && !anyRunning) setNote(''); }, [anyRunning]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async () => {
    try { setSt(await api<State>('')); setErr(''); } catch (e) { setErr((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // while a reset runs (it takes minutes: memory first) keep refreshing
  useEffect(() => {
    if (!st || !Object.values(st.running).some(Boolean)) return;
    const t = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(t);
  }, [st, load]);

  const save = async (cat: Cat, patch: Partial<CatCfg>) => {
    if (!st) return;
    const config = { ...st.config, [cat]: { ...st.config[cat], ...patch } };
    setSt({ ...st, config });
    try { await api('', { method: 'PUT', body: JSON.stringify(config) }); setErr(''); } catch (e) { setErr((e as Error).message); void load(); }
  };
  const run = async (cat: Cat) => {
    setNote('');
    try {
      await api('/run', { method: 'POST', body: JSON.stringify({ category: cat }) });
      setNote('Gestart: Claude zet eerst alles in het geheugen en wist daarna de sessie. Dat duurt even.');
      void load();
    } catch (e) { setErr((e as Error).message); }
  };

  const cats: Cat[] = st?.admin ? ['chats', 'tasks', 'admin'] : ['chats', 'tasks'];
  return (
    <div className="pf space-y-6">
      <PfHead title="Sessies" desc="Reset sessies op een vast tijdstip om de context kort te houden. Voor elke reset zet Claude eerst alles in het geheugen; lukt dat niet, dan blijft de sessie ongemoeid." />
      {err && <div className="pf-note bad" role="alert">{err}</div>}
      {note && <div className="pf-note ok" role="status">{note}</div>}
      {st && cats.map((c) => {
        const cfg = st.config[c];
        const busy = st.running[c];
        return (
          <div key={c} className="pf-card">
            <SettingRow title={c === 'admin' ? `${META[c].title} · alleen beheerders` : META[c].title} desc={META[c].desc}>
              <Toggle checked={cfg.enabled} onChange={(v) => void save(c, { enabled: v })} label={`Dagelijks resetten: ${META[c].title}`} />
            </SettingRow>
            <div className={`pf-fold${cfg.enabled ? ' open' : ''}`} aria-hidden={!cfg.enabled} {...(!cfg.enabled ? { inert: true } : {})}>
              <div>
                <SettingRow title="Tijdstip" desc="Elke dag, Nederlandse tijd. Is een gesprek dan bezig, dan probeert hij het tot 3 uur later opnieuw.">
                  <input type="time" value={cfg.time} onChange={(e) => e.target.value && void save(c, { time: e.target.value })}
                    className="pf-field" style={{ width: 112, flex: 'none' }} aria-label={`Tijdstip: ${META[c].title}`} />
                </SettingRow>
              </div>
            </div>
            <SettingRow title="Nu resetten" desc={[busy ? 'Bezig, ververst vanzelf' : null, `${st.counts[c] ?? 0} met een actieve sessie`, when(st.results[c])].filter(Boolean).join(' · ')}>
              {busy ? (
                <span className="pf-btn" aria-busy="true"><span className="sr-spin" aria-hidden /> Bezig…</span>
              ) : (
                <ConfirmInline prompt={`Wis nu ${st.counts[c] ?? 0} sessies?`} yes="Reset" no="Annuleer" onConfirm={() => void run(c)}
                  trigger={(open) => <button className="pf-btn dng" disabled={!(st.counts[c] > 0)} onClick={open}>Reset nu</button>} />
              )}
            </SettingRow>
          </div>
        );
      })}
    </div>
  );
}
