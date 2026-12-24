'use client';

import { useTranslations } from '@/lib/i18n';
import ClaudeLogo from '@/components/ClaudeLogo';
import { useCallback, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { setAgentsCache } from '@/components/chat/AgentBubble';
import TaskWizard, { fmtWhen } from '@/components/tasks/TaskWizard';
import TaskPanel, { Executor, taskStatus, type Bot } from '@/components/tasks/TaskPanel';
import { Toggle } from '@/components/settings/SettingRow';
import { EmptyState, PfHead } from '@/components/settings/ui';
import { NavIcons } from '@/components/navItems';
import { agentsApi, tasksApi, telegramBots, type AgentDef, type TaskDef, type TaskSuggestion } from '@/lib/api';

type Res = { tasks: TaskDef[]; suggestions: TaskSuggestion[] };
const IcPause = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M9 5v14M15 5v14" /></svg>;
const reduced = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** One compact row: the whole row opens the panel, the switch does not. */
function TaskRow({ t, agent, index, selected, gone, busy, onOpen, onToggle }: {
  t: TaskDef; agent: AgentDef | null | undefined; index: number; selected: boolean; gone: boolean; busy: boolean;
  onOpen: () => void; onToggle: (v: boolean) => void;
}) {
  const st = taskStatus(t);
  return (
    <div className={clsx('ll-fold', gone && 'is-shut')}>
      <div>
        <div style={{ '--i': Math.min(index, 10) } as React.CSSProperties} className={clsx('pf-in tkv-row', !t.enabled && 'off')} data-sel={selected}>
          <button type="button" className="tkv-hit" onClick={onOpen} aria-current={selected || undefined}
            aria-label={`${t.name}, ${agent ? agent.name : 'Claude'}, ${st.label}. Details openen`} />
          <Executor agent={agent} className="tkv-av" />
          <span className="tkv-t1">{t.name}<span className="tkv-ag">{agent ? agent.name : 'Claude'}</span>{t.run_as_admin && <span className="tkv-ag" title="Draait met admin-rechten">Admin</span>}</span>
          <span className="tkv-t2">{t.schedule_text}</span>
          <span className="tkv-nx">
            {t.enabled
              ? (t.next_run_at ? <><b>{fmtWhen(t.next_run_at)}</b>volgende run</> : null)
              : <span className="tkv-pause">{IcPause}Gepauzeerd</span>}
          </span>
          <span className={clsx('tkv-st', 'tkv-' + st.cls)}>
            <i className={clsx('tkv-dot', st.running && 'pf-live')} /><span>{st.label}</span>
          </span>
          <span className="tkv-tgw">
            <Toggle checked={t.enabled} disabled={busy} label={`Taak ${t.name} ${t.enabled ? 'aan' : 'uit'}`} onChange={onToggle} />
          </span>
        </div>
      </div>
    </div>
  );
}

/** Automatic tasks: a prompt on a schedule, in its own conversation, by Claude or one of the agents. Compact list + detail panel (Taken v2). */
export default function TasksPage() {
  const tnav = useTranslations('nav');
  const [tasks, setTasks] = useState<TaskDef[] | null>(null);
  const [suggestions, setSuggestions] = useState<TaskSuggestion[]>([]);
  const [agents, setAgents] = useState<AgentDef[]>([]);
  const [bots, setBots] = useState<Bot[]>([]);
  const [wizard, setWizard] = useState<{ mode: 'new' } | { mode: 'edit'; task: TaskDef } | { mode: 'suggest'; s: TaskSuggestion } | null>(null);
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  const [selId, setSelId] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [guard, setGuard] = useState<null | (() => void)>(null);
  const [goneId, setGoneId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const dirty = useRef(false);
  const setDirty = useCallback((d: boolean) => { dirty.current = d; if (!d) setGuard(null); }, []);

  const apply = (r: Res) => { setTasks(r.tasks); setSuggestions(r.suggestions); };
  const load = useCallback(() => tasksApi.list().then(apply).catch((e) => setErr((e as Error).message)), []);

  useEffect(() => {
    void load();
    agentsApi.list().then((r) => { setAgents(r.agents); setAgentsCache(r.agents); }).catch(() => {});
    telegramBots.list().then((o) => setBots(o.bots.filter((b) => b.enabled && b.chatters.some((c) => c.isOwner && c.status === 'approved' && c.kind !== 'group')).map((b) => ({ id: b.id, name: b.name })))).catch(() => undefined);
  }, [load]);

  // while a task runs, follow its status
  const anyRunning = (tasks ?? []).some((t) => t.last_status === 'bezig' || t.last_status === 'wachtrij');
  useEffect(() => {
    if (!anyRunning) return;
    const id = setInterval(() => void load(), 5000);
    return () => clearInterval(id);
  }, [anyRunning, load]);

  useEffect(() => { if (!note) return; const id = setTimeout(() => setNote(''), 5000); return () => clearTimeout(id); }, [note]);

  async function change(p: Promise<Res>, msg?: (r: unknown) => string | null) {
    setErr('');
    try { const r = await p; apply(r); const m = msg?.(r); if (m) setNote(m); } catch (e) { setErr((e as Error).message); }
  }

  const agentOf = (id: string | null) => (id ? agents.find((a) => a.id === id) ?? null : null);
  const editingId = wizard?.mode === 'edit' ? wizard.task.id : null;
  const sel = (tasks ?? []).find((t) => t.id === selId) ?? null;

  /** run an action that leaves the open task; asks first when there are unsaved changes */
  const leave = (action: () => void) => { if (dirty.current) setGuard(() => action); else action(); };
  const closePanel = useCallback(() => {
    leave(() => {
      setGuard(null); dirty.current = false;
      if (reduced()) { setSelId(null); return; }
      setClosing(true);
      setTimeout(() => { setSelId(null); setClosing(false); setFresh(false); }, 360);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const open = (id: string) => {
    if (id === selId && !closing) return;
    leave(() => { setGuard(null); dirty.current = false; setClosing(false); setWizard(null);
      if (!selId || closing) { setFresh(true); setTimeout(() => setFresh(false), 450); }
      setSelId(id); });
  };

  function remove(t: TaskDef) {
    setSelId(null); setGoneId(t.id);
    setTimeout(() => { void change(tasksApi.remove(t.id)).then(() => setGoneId(null)); }, reduced() ? 0 : 260);
  }
  async function toggle(t: TaskDef, v: boolean) {
    setBusyId(t.id);
    try { await change(tasksApi.update(t.id, { enabled: v })); } finally { setBusyId(null); }
  }

  return (
    <div className={clsx('pf tkv-page', sel && !closing && 'has')}>
      <div className="tkv-main space-y-6">
        <PfHead title={tnav('tasks')} desc="Opdrachten die Claude of een agent op vaste momenten uitvoert, elk in een eigen gesprek.">
          {!wizard && !!tasks?.length && <button onClick={() => leave(() => { setSelId(null); setWizard({ mode: 'new' }); })} className="pf-btn pri pop-in">Nieuwe taak</button>}
        </PfHead>

        {note && <p role="status" className="text-sm text-(--text) rounded-lg border border-(--border) px-3 py-2" style={{ background: 'color-mix(in srgb, var(--g-bg-base) 80%, transparent)' }}>{note}</p>}
        {err && <p role="alert" className="text-sm text-(--bad)">{err}</p>}

        {/* recurring work at fixed moments, found by the learning loop */}
        {!wizard && suggestions.length > 0 && (
          <div className="space-y-2">
            {suggestions.map((s, i) => (
              <div key={s.key} style={{ '--i': i } as React.CSSProperties}
                className="pf-in rounded-xl border border-dashed border-(--accent)/50 px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3">
                <div className="flex items-start gap-3 flex-1 min-w-0">
                  <span className="w-9 h-9 rounded-full flex items-center justify-center shrink-0 " style={{ background: 'color-mix(in srgb, var(--claude) 14%, transparent)' }}><ClaudeLogo className="w-[18px] h-[18px]" /></span>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm text-(--text)"><span className="font-medium">Automatiseren?</span> {s.summary}</p>
                    {/* the reason comes with its own full stop; strip it so there is no ".;" */}
                    <p className="text-xs text-(--muted) mt-0.5">{s.reason.replace(/[.;\s]+$/, '')}. Voorstel: {s.schedule_text.toLowerCase()}.</p>
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2 shrink-0 pl-12 sm:pl-0">
                  <button type="button" onClick={() => void change(tasksApi.dismissSuggestion(s.key))} className="pf-btn link pf-t32">Nee</button>
                  <button type="button" onClick={() => leave(() => { setSelId(null); setWizard({ mode: 'suggest', s }); })} className="pf-btn pri pf-t32">Automatiseren</button>
                </div>
              </div>
            ))}
          </div>
        )}

        {wizard && wizard.mode !== 'edit' && (
          <TaskWizard agents={agents}
            preset={wizard.mode === 'suggest' ? { text: wizard.s.summary, cron: wizard.s.cron, schedule_text: wizard.s.schedule_text, source_pattern: wizard.s.key } : null}
            onCancel={() => { setWizard(null); void load(); }}
            onSaved={() => { setWizard(null); void load(); agentsApi.list().then((r) => { setAgents(r.agents); setAgentsCache(r.agents); }).catch(() => {}); }} />
        )}

        {tasks && !tasks.length && !wizard && (
          <EmptyState icon={NavIcons.tasks('w-10 h-10')} title="Nog geen taken"
            desc="Laat Claude of een agent op vaste momenten iets doen, bijvoorbeeld elke werkdag om 8 uur een mailoverzicht.">
            <button type="button" onClick={() => setWizard({ mode: 'new' })} className="pf-btn pri tm-soon-act">Nieuwe taak</button>
          </EmptyState>
        )}

        {editingId && wizard?.mode === 'edit' && (
          <TaskWizard agents={agents} initial={wizard.task} onCancel={() => setWizard(null)} onSaved={() => { setWizard(null); void load(); }} />
        )}

        {!!tasks?.length && (
          <div className="pf-card tkv-list">
            {tasks.map((t, i) => (
              <TaskRow key={t.id} t={t} index={i} agent={agentOf(t.agent_id)} selected={t.id === selId} gone={goneId === t.id}
                busy={busyId === t.id} onOpen={() => open(t.id)} onToggle={(v) => void toggle(t, v)} />
            ))}
          </div>
        )}
      </div>

      <div className="tkv-slot">
      {sel && (
        <TaskPanel key={sel.id} fresh={fresh} t={sel} agent={agentOf(sel.agent_id)} agents={agents} bots={bots} closing={closing}
          guard={!!guard} onDirty={setDirty} onClose={closePanel}
          onGuardCancel={() => setGuard(null)} onGuardDiscard={() => { const g = guard; setGuard(null); dirty.current = false; g?.(); }}
          onChange={change}
          onRun={() => void change(tasksApi.run(sel.id), (r) => (r as { result?: { message?: string } }).result?.message ?? null)}
          onDelete={() => remove(sel)}
          onSchedule={() => leave(() => { setSelId(null); setWizard({ mode: 'edit', task: sel }); })} />
      )}
      </div>
    </div>
  );
}
