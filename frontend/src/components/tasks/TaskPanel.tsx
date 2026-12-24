'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import ClaudeLogo from '@/components/ClaudeLogo';
import { AgentAvatar } from '@/components/chat/AgentBubble';
import { fmtWhen, Switch } from '@/components/tasks/TaskWizard';
import { useAuthStore } from '@/lib/store';
import { ConfirmInline, Ico } from '@/components/settings/ui';
import { tasksApi, type AgentDef, type TaskDef, type TaskRun, type TaskStatus, type TaskSuggestion } from '@/lib/api';

/** Detail panel of a task (Designer, DESIGNLOGBOEK 2026-12-04 Taken v2): tabs Overzicht, Opdracht, Geschiedenis. Styles: .tkv-* in globals.css. */

export type Bot = { id: string; name: string };
type Tab = 'ov' | 'op' | 'ge';
const TABS: Array<[Tab, string]> = [['ov', 'Overzicht'], ['op', 'Opdracht'], ['ge', 'Geschiedenis']];

export function Executor({ agent, className }: { agent: AgentDef | null | undefined; className?: string }) {
  if (agent) return <AgentAvatar name={agent.name} avatar={agent.avatar} color={agent.color} className={clsx('w-9 h-9 text-sm shrink-0', className)} />;
  return (
    <span className={clsx('w-9 h-9 rounded-full flex items-center justify-center shrink-0', className)} style={{ background: 'color-mix(in srgb, var(--claude) 15%, var(--g-bg-base))' }}>
      <ClaudeLogo className="w-[18px] h-[18px]" />
    </span>
  );
}

/** Status of a task for list and panel: text plus colour class (never colour alone). */
export function taskStatus(t: TaskDef): { label: string; cls: 'ok' | 'warn' | 'bad' | 'none'; running: boolean } {
  const when = t.last_run_at ? ` · ${fmtWhen(t.last_run_at)}` : '';
  if (!t.enabled) return { label: 'Gepauzeerd', cls: 'none', running: false };
  switch (t.last_status) {
    case 'bezig': return { label: 'Bezig', cls: 'ok', running: true };
    case 'wachtrij': return { label: 'In de wachtrij', cls: 'none', running: true };
    case 'gelukt': return t.last_has_proposal ? { label: `Voorstel wacht${when}`, cls: 'warn', running: false } : { label: `Gelukt${when}`, cls: 'ok', running: false };
    case 'mislukt': return { label: `Mislukt${when}`, cls: 'bad', running: false };
    case 'opgeschoven': return { label: 'Opgeschoven', cls: 'warn', running: false };
    case 'overgeslagen': return { label: `Overgeslagen${when}`, cls: 'none', running: false };
    default: return { label: 'Nog niet gedraaid', cls: 'none', running: false };
  }
}

function runTitle(r: TaskRun): { label: string; cls: 'ok' | 'warn' | 'bad' | 'none' | 'text' } {
  const m: Record<TaskStatus, string> = { bezig: 'Bezig', wachtrij: 'In de wachtrij', gelukt: 'Gelukt', mislukt: 'Mislukt', opgeschoven: 'Opgeschoven', overgeslagen: 'Overgeslagen' };
  if (r.status === 'gelukt' && r.has_proposal) return { label: 'Voorstel klaar', cls: 'warn' };
  return { label: m[r.status] ?? r.status, cls: r.status === 'gelukt' ? 'text' : r.status === 'mislukt' ? 'bad' : r.status === 'opgeschoven' ? 'warn' : r.status === 'bezig' ? 'ok' : 'none' };
}

function fmtDur(a: string, b: string | null): string {
  if (!b) return '';
  const s = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} m ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(s / 3600)} u ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} m`;
}
const IcX = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>;
const IcChevR = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>;

const MEMORY: Array<['stack' | 'fresh', string]> = [['stack', 'Vorige runs onthouden'], ['fresh', 'Elke run schoon beginnen']];
const HINT_AUTO = 'Voert uit zonder jouw goedkeuring. Ingrijpende acties (verwijderen, herstarten, beveiliging) blijven een voorstel.';
const HINT_PROP = 'Onderzoekt en stelt acties voor; jij kiest Uitvoeren.';

type Change = (p: Promise<{ tasks: TaskDef[]; suggestions: TaskSuggestion[] }>, note?: (r: unknown) => string | null) => Promise<void>;

function Facts({ rows }: { rows: Array<[string, string]> }) {
  return <div className="tkv-facts">{rows.map(([k, v]) => <div key={k} className="tkv-fa"><span>{k}</span><b>{v}</b></div>)}</div>;
}

function Overview({ t, agent, onRun, onDelete, busy }: { t: TaskDef; agent: AgentDef | null | undefined; onRun: () => void; onDelete: () => void; busy: boolean }) {
  const st = taskStatus(t);
  const next = t.enabled && t.next_run_at ? fmtWhen(t.next_run_at) : t.enabled ? '–' : 'Gepauzeerd';
  return (
    <>
      <div className="tkv-cta">
        <button type="button" className="tkv-btn tint lg" disabled={busy || st.running} onClick={onRun}>{Ico.play}Nu uitvoeren</button>
        {t.conversation_id
          ? <Link href={`/chat/${t.conversation_id}`} className="tkv-btn lg">{Ico.chat}Gesprek</Link>
          : <span className="tkv-btn lg" aria-disabled="true" title="Nog geen gesprek">{Ico.chat}Gesprek</span>}
      </div>
      <div>
        <p className="tkv-lab">Laatste resultaat</p>
        {t.last_status ? (
          <div className="tkv-res">
            <div className={clsx('h', 'tkv-' + (t.last_has_proposal && t.last_status === 'gelukt' ? 'warn' : t.last_status === 'mislukt' ? 'bad' : t.last_status === 'gelukt' || t.last_status === 'bezig' ? 'ok' : 'none'))}>
              <i className="tkv-dot" />{t.last_has_proposal && t.last_status === 'gelukt' ? 'Voorstel wacht' : { bezig: 'Bezig', wachtrij: 'In de wachtrij', gelukt: 'Gelukt', mislukt: 'Mislukt', opgeschoven: 'Opgeschoven', overgeslagen: 'Overgeslagen' }[t.last_status]}
              {t.last_run_at && <em>{fmtWhen(t.last_run_at)}</em>}
            </div>
            <p>{st.running ? 'Claude is ermee bezig.' : t.last_summary || 'Geen samenvatting.'}</p>
            {t.last_has_proposal && t.last_status === 'gelukt' && t.conversation_id && (
              <Link href={`/chat/${t.conversation_id}`} className="tkv-btn pri lg" style={{ width: '100%', marginTop: 10 }}>Voorstel bekijken</Link>
            )}
          </div>
        ) : <div className="tkv-res"><p style={{ color: 'var(--muted)' }}>Deze taak is nog niet gedraaid.</p></div>}
      </div>
      <div>
        <p className="tkv-lab">Planning</p>
        <Facts rows={[['Schema', t.schedule_text || '–'], ['Volgende run', next], ['Bij uitvoeren', t.autonomous ? 'Zelf uitvoeren' : 'Voorstellen'], ['Agent', agent ? agent.name : 'Claude'], ...(t.run_as_admin ? [['Run als admin', 'Aan'] as [string, string]] : [])]} />
      </div>
      <ConfirmInline prompt="Taak verwijderen?" yes="Verwijderen" no="Annuleren" onConfirm={onDelete}
        trigger={(open) => <button type="button" className="tkv-danger" onClick={open}>{Ico.trash}Taak verwijderen</button>} />
    </>
  );
}

function History({ t }: { t: TaskDef }) {
  const [data, setData] = useState<{ runs: TaskRun[]; total: number } | null>(null);
  const [all, setAll] = useState(false);
  const [err, setErr] = useState('');
  // reload when a run starts or ends
  useEffect(() => {
    let off = false;
    tasksApi.runs(t.id, all ? 100 : 20).then((r) => { if (!off) setData(r); }).catch((e) => { if (!off) setErr((e as Error).message); });
    return () => { off = true; };
  }, [t.id, t.last_run_at, t.last_status, all]);
  if (err) return <p role="alert" className="text-sm text-(--bad)">{err}</p>;
  if (!data) return <p className="tkv-empty">Laden…</p>;
  if (!data.runs.length) return <p className="tkv-empty">Nog geen runs. De eerste verschijnt hier zodra de taak draait.</p>;
  const shown = all ? data.runs : data.runs.slice(0, 5);
  const older = data.total - shown.length;
  return (
    <div className="tkv-tl">
      {shown.map((r) => {
        const ti = runTitle(r);
        const live = r.status === 'bezig' || r.status === 'wachtrij';
        const dur = fmtDur(r.started_at, r.finished_at);
        return (
          <div key={r.id} className={clsx('tkv-run', live && 'now')}>
            <i className={clsx('tkv-dot', ti.cls === 'text' ? 'ok' : ti.cls)} />
            <div className="h"><span className={ti.cls === 'text' || ti.cls === 'none' ? undefined : 'tkv-' + ti.cls}>{ti.label}</span><time>{fmtWhen(r.started_at)}</time></div>
            <div className="m">
              <span>{live ? 'Loopt nog' : dur ? `Duur ${dur}` : ''}</span>
              {r.conversation_id && <Link href={`/chat/${r.conversation_id}`} className="tkv-lnk">Open gesprek{IcChevR}</Link>}
            </div>
            {r.summary && <p>{r.summary}</p>}
            {r.error && <div className="tkv-err">{r.error}</div>}
          </div>
        );
      })}
      {older > 0 && <button type="button" className="tkv-more" onClick={() => setAll(true)}>Oudere runs tonen ({older})</button>}
    </div>
  );
}

function SelectRow({ label, value, options, onChange }: { label: string; value: string; options: Array<[string, string]>; onChange: (v: string) => void }) {
  const cur = options.find(([v]) => v === value)?.[1] ?? options[0]?.[1] ?? '';
  return (
    <label className="tkv-sel">
      <small>{label}</small><b>{cur}</b>{Ico.chev}
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
}

type Draft = { prompt: string; autonomous: boolean; memory: 'stack' | 'fresh'; agent: string; bot: string; admin: boolean; push: boolean };
const draftOf = (t: TaskDef): Draft => ({ admin: !!t.run_as_admin, push: !!t.push, prompt: t.prompt, autonomous: t.autonomous, memory: t.memory_mode ?? 'stack', agent: t.agent_id ?? '', bot: t.telegram_bot_id ?? '' });

function Assignment({ t, d, set, agents, bots, onSchedule, onRestored }: {
  t: TaskDef; d: Draft; set: (p: Partial<Draft>) => void; agents: AgentDef[]; bots: Bot[]; onSchedule: () => void; onRestored: (p: string) => void;
}) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const grow = useCallback(() => {
    const el = ta.current; if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, window.innerHeight * 0.4)}px`;
  }, []);
  useLayoutEffect(grow, [grow, d.prompt]);
  const saved = (t as TaskDef & { updated_at?: string }).updated_at;
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const botOpts: Array<[string, string]> = [['', 'Standaardbot'], ...bots.map((b): [string, string] => [b.id, b.name])];
  if (d.bot && !bots.some((b) => b.id === d.bot)) botOpts.push([d.bot, 'Onbekende bot']);
  return (
    <>
      <div>
        <label className="tkv-lab" htmlFor={`tkv-p-${t.id}`} style={{ display: 'block' }}>Opdracht</label>
        <textarea id={`tkv-p-${t.id}`} ref={ta} className="tkv-ta" value={d.prompt} maxLength={20000} onChange={(e) => set({ prompt: e.target.value })} />
        <div className="tkv-cnt">
          <span>{d.prompt.length} tekens{t.prompt_prev && <> · <button type="button" onClick={() => void tasksApi.restorePrompt(t.id).then((r) => onRestored(r.task.prompt)).catch(() => undefined)}>Vorige versie terugzetten</button></>}</span>
          {saved && <span>Opgeslagen {new Date(saved).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' })}</span>}
        </div>
      </div>
      <div>
        <p className="tkv-lab" id={`tkv-m-${t.id}`}>Bij uitvoeren</p>
        <div className="pf-seg two tkv-seg" data-v={d.autonomous ? 'auto' : 'prop'} role="radiogroup" aria-labelledby={`tkv-m-${t.id}`}>
          <span className="pill" aria-hidden="true" />
          <button type="button" role="radio" aria-checked={!d.autonomous} onClick={() => set({ autonomous: false })}>Voorstellen</button>
          <button type="button" role="radio" aria-checked={d.autonomous} onClick={() => set({ autonomous: true })}>Zelf uitvoeren</button>
        </div>
        <p key={d.autonomous ? 'a' : 'p'} className="tkv-hint" aria-live="polite">{d.autonomous ? HINT_AUTO : HINT_PROP}</p>
      </div>
      <div>
        <p className="tkv-lab" id={`tkv-n-${t.id}`}>Pushmelding</p>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <p key={d.push ? 'a' : 'p'} className="tkv-hint" style={{ flex: 1, margin: 0 }}>{d.push ? 'Aan. Je krijgt een melding als de taak klaar of mislukt is. Dit is de bel van het taakgesprek.' : 'Uit. Je krijgt geen melding van deze taak. Dit is de bel van het taakgesprek.'}</p>
          <Switch on={d.push} onChange={(v) => set({ push: v })} label="Pushmelding" />
        </div>
      </div>
      {(isAdmin || t.run_as_admin) && (
        <div>
          <p className="tkv-lab" id={`tkv-a-${t.id}`}>Run als admin</p>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
            <p key={d.admin ? 'a' : 'p'} className="tkv-hint" style={{ flex: 1, margin: 0 }}>{d.admin ? 'Aan. Alleen de geplande run en Uitvoeren draaien met admin-rechten; wat je zelf in het taakgesprek typt is een gewone chat. Wijzigt Claude de opdracht of agent, dan gaat dit uit.' : 'Uit. Alleen de geplande run en Uitvoeren draaien met admin-rechten; wat je zelf in het taakgesprek typt is een gewone chat. Wijzigt Claude de opdracht of agent, dan gaat dit uit.'}</p>
            <Switch on={d.admin} onChange={(v) => set({ admin: v })} label="Run als admin" disabled={!isAdmin} />
          </div>
        </div>
      )}
      <div>
        <p className="tkv-lab">Instellingen</p>
        <div className="tkv-sels">
          <button type="button" className="tkv-sel" onClick={onSchedule}><small>Schema</small><b>{t.schedule_text || '–'}</b>{IcChevR}</button>
          <SelectRow label="Agent" value={d.agent} options={[['', 'Claude'], ...agents.map((a): [string, string] => [a.id, a.name])]} onChange={(v) => set({ agent: v })} />
          <SelectRow label="Geheugen" value={d.memory} options={MEMORY} onChange={(v) => set({ memory: v as 'stack' | 'fresh' })} />
          <SelectRow label="Telegram" value={d.bot} options={botOpts} onChange={(v) => set({ bot: v })} />
        </div>
      </div>
    </>
  );
}

export default function TaskPanel({ t, agent, agents, bots, closing, fresh, guard, onDirty, onClose, onGuardCancel, onGuardDiscard, onChange, onRun, onDelete, onSchedule }: {
  t: TaskDef; agent: AgentDef | null | undefined; agents: AgentDef[]; bots: Bot[];
  closing: boolean;
  /** panel opens now (not a task switch): play the slide-in */
  fresh?: boolean;
  /** something wants to leave this task while there are unsaved changes: ask first */
  guard: boolean;
  onDirty: (d: boolean) => void;
  onClose: () => void;
  onGuardCancel: () => void;
  onGuardDiscard: () => void;
  onChange: Change;
  onRun: () => void;
  onDelete: () => void;
  onSchedule: () => void;
}) {
  const [tab, setTab] = useState<Tab>('ov');
  const [shown, setShown] = useState<Tab>('ov'); // content lags the tab by 90 ms (fade out, then in)
  const [phase, setPhase] = useState<'' | 'out' | 'in'>('');
  const [dx, setDx] = useState(10);
  const pickTab = (k: Tab) => {
    if (k === tab) return;
    const dir = TABS.findIndex(([x]) => x === k) > TABS.findIndex(([x]) => x === tab) ? 1 : -1;
    setTab(k); setDx(dir * 10);
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setShown(k); setPhase('in'); return; }
    setPhase('out');
    setTimeout(() => { setShown(k); setPhase('in'); }, 90);
  };
  const [d, setD] = useState<Draft>(() => draftOf(t));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const base = draftOf(t);
  const dirty = d.prompt.trim() !== base.prompt.trim() || d.autonomous !== base.autonomous || d.memory !== base.memory || d.agent !== base.agent || d.bot !== base.bot || d.admin !== base.admin || d.push !== base.push;
  const canSave = dirty && d.prompt.trim().length >= 3 && !saving;
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));

  // Escape closes (asks first when dirty)
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !(e.target instanceof HTMLSelectElement)) onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);

  async function save() {
    setSaving(true); setErr('');
    try {
      await onChange(tasksApi.update(t.id, { prompt: d.prompt.trim(), autonomous: d.autonomous, memory_mode: d.memory, agent_id: d.agent || null, telegram_bot_id: d.bot || null, ...(d.admin !== base.admin ? { run_as_admin: d.admin } : {}), ...(d.push !== base.push ? { push: d.push } : {}) }));
    } catch (e) { setErr((e as Error).message); } finally { setSaving(false); }
  }

  // swipe down on the grab/header closes the sheet (mobile only)
  const el = useRef<HTMLElement>(null);
  const y0 = useRef<number | null>(null);
  const onTS = (e: React.TouchEvent) => { y0.current = e.touches[0].clientY; };
  const onTM = (e: React.TouchEvent) => {
    if (y0.current == null || !el.current) return;
    const dy = Math.max(0, e.touches[0].clientY - y0.current);
    el.current.style.animation = 'none'; el.current.style.transform = `translateY(${dy}px)`;
  };
  const onTE = (e: React.TouchEvent) => {
    if (y0.current == null || !el.current) return;
    const dy = e.changedTouches[0].clientY - y0.current; y0.current = null;
    const n = el.current; n.style.transition = 'transform .2s var(--ease-out)'; n.style.transform = '';
    setTimeout(() => { n.style.transition = ''; n.style.animation = ''; }, 220);
    if (dy > 90) onClose();
  };

  const idx = TABS.findIndex(([k]) => k === tab);
  return (
    <>
      <div className={clsx('tkv-scrim', fresh && 'tkv-fresh', closing && 'tkv-out')} onClick={onClose} aria-hidden="true" />
      <aside ref={el} className={clsx('tkv-panel', fresh && 'tkv-fresh', closing && 'tkv-out')} aria-label={`Taak ${t.name}`}>
        <div onTouchStart={onTS} onTouchMove={onTM} onTouchEnd={onTE}>
          <div className="tkv-grab" />
          <div className="tkv-ph">
            <Executor agent={agent} />
            <div><h2>{t.name}</h2><small>{agent ? agent.name : 'Claude'} · {t.schedule_text}</small></div>
            <button type="button" className="tkv-x" aria-label="Sluiten" onClick={onClose}>{IcX}</button>
          </div>
        </div>
        <div className="tkv-tabs" role="tablist">
          {TABS.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => pickTab(k)}>{l}</button>)}
          <i className="tkv-ind" style={{ transform: `translateX(${idx * 100}%)` }} aria-hidden="true" />
        </div>
        <div key={shown} className={clsx('tkv-body', phase === 'out' && 'tkv-tabout', phase === 'in' && 'tkv-tabin')} style={{ '--dx': `${dx}px` } as React.CSSProperties} role="tabpanel">
          {shown === 'ov' && <Overview t={t} agent={agent} busy={saving} onRun={onRun} onDelete={onDelete} />}
          {shown === 'op' && <Assignment t={t} d={d} set={set} agents={agents} bots={bots} onSchedule={onSchedule} onRestored={(p) => set({ prompt: p })} />}
          {shown === 'ge' && <History t={t} />}
          {err && <p role="alert" className="text-sm text-(--bad)">{err}</p>}
        </div>
        {(dirty || guard) && (
          guard ? (
            <div className="tkv-savebar" role="alertdialog" aria-label="Wijzigingen weggooien?">
              <span><i className="tkv-dot" />Wijzigingen weggooien?</span>
              <button type="button" className="tkv-btn" onClick={onGuardCancel}>Terug</button>
              <button type="button" className="tkv-btn pri" onClick={onGuardDiscard}>Weggooien</button>
            </div>
          ) : (
            <div className="tkv-savebar">
              <span><i className="tkv-dot" />Niet opgeslagen</span>
              <button type="button" className="tkv-btn" onClick={() => { setD(base); setErr(''); }}>Annuleren</button>
              <button type="button" className="tkv-btn pri" disabled={!canSave} onClick={() => void save()}>{saving ? 'Opslaan…' : 'Opslaan'}</button>
            </div>
          )
        )}
      </aside>
    </>
  );
}
