'use client';

import { useTranslations } from '@/lib/i18n';
import ClaudeLogo from '@/components/ClaudeLogo';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { AgentAvatar, setAgentsCache } from '@/components/chat/AgentBubble';
import TaskMemory from '@/components/tasks/TaskMemory';
import TaskWizard, { fmtWhen } from '@/components/tasks/TaskWizard';
import { Toggle, SettingRow } from '@/components/settings/SettingRow';
import { ConfirmInline, IconBtn, Ico, PfHead } from '@/components/settings/ui';
import { agentsApi, tasksApi, type AgentDef, type TaskDef, type TaskStatus, type TaskSuggestion } from '@/lib/api';

const STATUS: Record<TaskStatus, { label: string; cls: string }> = {
  bezig: { label: 'Bezig', cls: 'ok' },
  wachtrij: { label: 'In de wachtrij', cls: '' },
  gelukt: { label: 'Gelukt', cls: 'ok' },
  mislukt: { label: 'Mislukt', cls: 'bad' },
  opgeschoven: { label: 'Opgeschoven', cls: 'warn' },
  overgeslagen: { label: 'Overgeslagen', cls: '' },
};

function Executor({ agent }: { agent: AgentDef | null | undefined }) {
  if (agent) return <AgentAvatar name={agent.name} avatar={agent.avatar} color={agent.color} className="w-9 h-9 text-sm shrink-0" />;
  return (
    <span className="w-9 h-9 rounded-full flex items-center justify-center shrink-0" style={{ background: 'color-mix(in srgb, var(--claude) 15%, var(--g-bg-base))' }}>
      <ClaudeLogo className="w-[18px] h-[18px]" />
    </span>
  );
}

function TaskRow({ t, agent, index, onChange, onEdit }: {
  t: TaskDef; agent: AgentDef | null | undefined; index: number;
  onChange: (p: Promise<{ tasks: TaskDef[]; suggestions: TaskSuggestion[] }>, note?: (r: unknown) => string | null) => Promise<void>;
  onEdit: () => void;
}) {
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const status = t.last_status ? STATUS[t.last_status] : null;
  const running = t.last_status === 'bezig' || t.last_status === 'wachtrij';
  const act = async (p: Promise<{ tasks: TaskDef[]; suggestions: TaskSuggestion[] }>, note?: (r: unknown) => string | null) => {
    setBusy(true);
    try { await onChange(p, note); } finally { setBusy(false); }
  };

  return (
    // the row folds away on delete
    <div className={clsx('ll-fold', gone && 'is-shut')}>
      <div>
        <div style={{ '--i': Math.min(index, 10) } as React.CSSProperties}
          className={clsx('pf-in pf-card tw-row tk-card', !t.enabled && 'is-off')}>
          <div className="pf-row tk-head">
            <Executor agent={agent} />
            <span className="pf-t">
              <b className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>{t.name}</span>
                <span className="tk-agent">{agent ? agent.name : 'Claude'}</span>
              </b>
              <small>
                {t.schedule_text}
                {t.enabled && t.next_run_at ? <> · volgende {fmtWhen(t.next_run_at)}</> : !t.enabled ? <> · uit</> : null}
              </small>
            </span>
            <span className="pf-c">
              <Toggle checked={t.enabled} label={`Taak ${t.name} ${t.enabled ? 'aan' : 'uit'}`}
                onChange={(v) => { if (!busy) void act(tasksApi.update(t.id, { enabled: v })); }} />
            </span>
          </div>

          {/* last result: crossfades when the status changes */}
          {status && (
            <div key={`${t.last_status}-${t.last_run_at}`} className="pf-row tk-last pf-fade">
              <span className={clsx('pf-pill shrink-0', status.cls)}>
                {running && <span className="w-1.5 h-1.5 rounded-full bg-current pf-live" />}
                {status.label}
              </span>
              <p className="text-[13px] text-(--text) leading-relaxed min-w-0 m-0">
                {t.last_summary && !running ? t.last_summary : running ? 'Claude is ermee bezig.' : ''}
                {t.last_run_at && <span className="text-(--muted)"> · {fmtWhen(t.last_run_at)}</span>}
              </p>
            </div>
          )}

          <SettingRow title="Zelf uitvoeren" desc="voert uit zonder jouw goedkeuring" label>
            <Toggle checked={t.autonomous} label={`Zelf uitvoeren: ${t.autonomous ? 'aan' : 'uit'}`}
              onChange={(v) => { if (!busy) void act(tasksApi.update(t.id, { autonomous: v })); }} />
          </SettingRow>

          <TaskMemory t={t} onChange={onChange} />

          <div className="pf-row tk-acts">
            <IconBtn label="Nu uitvoeren" tone="acc" disabled={busy || running}
              onClick={() => void act(tasksApi.run(t.id), (r) => (r as { result?: { message?: string } }).result?.message ?? null)}>{Ico.play}</IconBtn>
            <IconBtn label="Bewerken" onClick={onEdit}>{Ico.edit}</IconBtn>
            {t.conversation_id ? (
              <Link href={`/chat/${t.conversation_id}`} className="pf-ico" title="Gesprek openen" aria-label="Gesprek openen">{Ico.chat}</Link>
            ) : (
              <span className="pf-ico" aria-disabled="true" role="img" aria-label="Chat openen niet beschikbaar" title="Nog geen gesprek">{Ico.chat}</span>
            )}
            <ConfirmInline prompt="Zeker?" onConfirm={() => { setGone(true); setTimeout(() => { void act(tasksApi.remove(t.id)).catch(() => {}).then(() => setGone(false)); }, 260); }}
              trigger={(open) => <IconBtn label="Verwijderen" tone="bad" onClick={open}>{Ico.trash}</IconBtn>} />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Automatic tasks: a prompt on a schedule, in its own conversation, by Claude or one of the agents. */
export default function TasksPage() {
  const tnav = useTranslations('nav');
  const [tasks, setTasks] = useState<TaskDef[] | null>(null);
  const [suggestions, setSuggestions] = useState<TaskSuggestion[]>([]);
  const [agents, setAgents] = useState<AgentDef[]>([]);
  const [wizard, setWizard] = useState<{ mode: 'new' } | { mode: 'edit'; task: TaskDef } | { mode: 'suggest'; s: TaskSuggestion } | null>(null);
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');

  const apply = (r: { tasks: TaskDef[]; suggestions: TaskSuggestion[] }) => { setTasks(r.tasks); setSuggestions(r.suggestions); };
  const load = useCallback(() => tasksApi.list().then(apply).catch((e) => setErr((e as Error).message)), []);

  useEffect(() => {
    void load();
    agentsApi.list().then((r) => { setAgents(r.agents); setAgentsCache(r.agents); }).catch(() => {});
  }, [load]);

  // while a task runs, follow its status
  const anyRunning = (tasks ?? []).some((t) => t.last_status === 'bezig' || t.last_status === 'wachtrij');
  useEffect(() => {
    if (!anyRunning) return;
    const id = setInterval(() => void load(), 5000);
    return () => clearInterval(id);
  }, [anyRunning, load]);

  useEffect(() => { if (!note) return; const id = setTimeout(() => setNote(''), 5000); return () => clearTimeout(id); }, [note]);

  async function change(p: Promise<{ tasks: TaskDef[]; suggestions: TaskSuggestion[] }>, msg?: (r: unknown) => string | null) {
    setErr('');
    try { const r = await p; apply(r); const m = msg?.(r); if (m) setNote(m); } catch (e) { setErr((e as Error).message); }
  }

  const agentOf = (id: string | null) => (id ? agents.find((a) => a.id === id) ?? null : null);
  const editingId = wizard?.mode === 'edit' ? wizard.task.id : null;

  return (
    <div className="pf space-y-6">
      <PfHead title={tnav('tasks')} desc="Opdrachten die Claude of een agent op vaste momenten uitvoert, elk in een eigen gesprek.">
        {!wizard && <button onClick={() => setWizard({ mode: 'new' })} className="pf-btn pri pop-in">Nieuwe taak</button>}
      </PfHead>

      {note && <p role="status" className="text-sm text-(--text) rounded-lg border border-(--border) px-3 py-2" style={{ background: 'color-mix(in srgb, var(--g-bg-base) 80%, transparent)' }}>{note}</p>}
      {err && <p role="alert" className="text-sm text-(--bad)">{err}</p>}

      {/* recurring work at fixed moments, found by the learning loop */}
      {!wizard && suggestions.length > 0 && (
        <div className="space-y-2">
          {suggestions.map((s, i) => (
            <div key={s.key} style={{ '--i': i } as React.CSSProperties}
              className="pf-in rounded-xl border border-dashed border-(--accent)/50 px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3"
              >
              <div className="flex items-start gap-3 flex-1 min-w-0">
                <span className="w-9 h-9 rounded-full flex items-center justify-center shrink-0 " style={{ background: 'color-mix(in srgb, #D97757 14%, transparent)' }}><ClaudeLogo className="w-[18px] h-[18px]" /></span>
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-(--text)"><span className="font-medium">Automatiseren?</span> {s.summary}</p>
                  {/* the reason comes with its own full stop; strip it so there is no ".;" */}
                  <p className="text-xs text-(--muted) mt-0.5">{s.reason.replace(/[.;\s]+$/, '')}. Voorstel: {s.schedule_text.toLowerCase()}.</p>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 shrink-0 pl-12 sm:pl-0">
                <button type="button" onClick={() => void change(tasksApi.dismissSuggestion(s.key))} className="pf-btn link pf-t32">Nee</button>
                <button type="button" onClick={() => setWizard({ mode: 'suggest', s })} className="pf-btn pri pf-t32">Automatiseren</button>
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
        <div className="tw-fade rounded-xl border border-dashed border-(--border) px-6 py-10 text-center space-y-2">
          <p className="text-sm text-(--text)">Nog geen taken.</p>
          <p className="text-xs text-(--muted)">Bijvoorbeeld: elke werkdag om 8 uur een mailoverzicht, of elke vrijdag je uren controleren. Je kunt het ook in een chat vragen.</p>
        </div>
      )}

      <div className="space-y-3 tk-list">
        {(tasks ?? []).map((t, i) => editingId === t.id ? (
          <TaskWizard key={t.id} agents={agents} initial={t} onCancel={() => setWizard(null)} onSaved={() => { setWizard(null); void load(); }} />
        ) : (
          <TaskRow key={t.id} t={t} index={i} agent={agentOf(t.agent_id)} onChange={change} onEdit={() => setWizard({ mode: 'edit', task: t })} />
        ))}
      </div>

      {tasks && tasks.length === 0 && !wizard && (
        <button type="button" onClick={() => setWizard({ mode: 'new' })} className="tk-add pf-fade">
          <span className="w-4 h-4 inline-flex">{Ico.plus}</span>Nieuwe taak toevoegen
        </button>
      )}
    </div>
  );
}
