'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { tasksApi, type TaskDef, type TaskSuggestion } from '@/lib/api';
import { fmtWhen } from '@/components/tasks/TaskWizard';

/** "Geheugen en opdracht" row of a task (Designer, DESIGNLOGBOEK 2026-11-29): memory per run, prompt and "Maak strak". Styles: .tk-m* in globals.css. */

type Change = (p: Promise<{ tasks: TaskDef[]; suggestions: TaskSuggestion[] }>, note?: (r: unknown) => string | null) => Promise<void>;
type Mode = 'stack' | 'fresh';

const svg = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;
const IcLayers = <svg {...svg}><path d="m12 3 9 5-9 5-9-5Z" /><path d="m3 13 9 5 9-5" /></svg>;
const IcRefresh = <svg {...svg}><path d="M20 11a8 8 0 0 0-14.5-4L4 9" /><path d="M4 4v5h5" /><path d="M4 13a8 8 0 0 0 14.5 4L20 15" /><path d="M20 20v-5h-5" /></svg>;
const IcChev = <svg {...svg} strokeWidth={2}><path d="m6 9 6 6 6-6" /></svg>;

const HINT: Record<Mode, string> = {
  stack: 'Kies opstapelen voor een lopend project of een overzicht dat verschillen meldt. De run kent de vorige runs.',
  fresh: 'Kies nieuw voor een monitor of check: elke run begint schoon, zonder voorgeschiedenis. De oude berichten blijven gewoon zichtbaar in het gesprek.',
};

/** Line based diff (LCS); falls back to "all removed, all added" for very long texts. */
function diffLines(a: string, b: string): Array<['c' | 'a' | 'd', string]> {
  const A = a.split('\n'), B = b.split('\n');
  const m = A.length, n = B.length;
  if (m * n > 250_000) return [...A.map((x) => ['d', x] as ['d', string]), ...B.map((x) => ['a', x] as ['a', string])];
  const L = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: Array<['c' | 'a' | 'd', string]> = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (A[i] === B[j]) { out.push(['c', A[i]]); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) out.push(['d', A[i++]]);
    else out.push(['a', B[j++]]);
  }
  while (i < m) out.push(['d', A[i++]]);
  while (j < n) out.push(['a', B[j++]]);
  return out;
}

function Fold({ open, children }: { open: boolean; children: React.ReactNode }) {
  return <div className={clsx('tk-msub', open && 'open')} aria-hidden={!open} inert={!open}><div>{children}</div></div>;
}

export default function TaskMemory({ t, onChange, children }: { t: TaskDef; onChange: Change; children?: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>(t.memory_mode ?? 'stack');
  const [draft, setDraft] = useState(t.prompt);
  const [want, setWant] = useState(t.wish ?? '');
  const [phase, setPhase] = useState<'idle' | 'gen' | 'err'>('idle');
  const [errMsg, setErrMsg] = useState('');
  const [prop, setProp] = useState('');
  const [propOpen, setPropOpen] = useState(false);
  const [view, setView] = useState<'edit' | 'diff'>('edit');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const ctl = useRef<AbortController | null>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => setMounted(true), []);
  useEffect(() => setMode(t.memory_mode ?? 'stack'), [t.memory_mode]);
  useEffect(() => setDraft(t.prompt), [t.prompt]);
  useEffect(() => { if (t.wish != null && !want) setWant(t.wish); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [t.wish]);
  useEffect(() => { if (!saved) return; const id = setTimeout(() => setSaved(false), 8000); return () => clearTimeout(id); }, [saved]);
  useEffect(() => () => ctl.current?.abort(), []);

  const dirty = draft !== t.prompt;
  const canSaveDraft = draft.trim().length >= 3;

  const pickMode = (m: Mode) => {
    if (m === mode) return;
    const prev = mode;
    setMode(m);
    void onChange(tasksApi.update(t.id, { memory_mode: m }).catch((e) => { setMode(prev); throw e; }));
  };

  const savePrompt = async (text: string, closeProposal: boolean) => {
    setBusy(true);
    try {
      await onChange(tasksApi.update(t.id, { prompt: text }).then((r) => { setSaved(true); if (closeProposal) setPropOpen(false); return r; }));
    } finally { setBusy(false); }
  };
  const restore = async () => {
    setBusy(true);
    try { await onChange(tasksApi.restorePrompt(t.id).then((r) => { setSaved(false); return r; })); } finally { setBusy(false); }
  };

  const generate = async () => {
    if (phase === 'gen' || want.trim().length < 8) return;
    const c = new AbortController();
    ctl.current = c;
    setPhase('gen'); setErrMsg('');
    try {
      const r = await tasksApi.refine(t.id, want.trim(), c.signal);
      setProp(r.prompt); setView('edit'); setPropOpen(true); setPhase('idle');
      // the server switches 'Run als admin' off for a rewritten prompt: show that
      if (t.run_as_admin) void onChange(tasksApi.list());
    } catch (e) {
      if (c.signal.aborted || (e as Error).name === 'AbortError') { setPhase('idle'); return; }
      setErrMsg((e as { status?: number }).status === 429 ? (e as Error).message : 'Het is niet gelukt. Probeer het opnieuw.');
      setPhase('err');
    } finally { if (ctl.current === c) ctl.current = null; }
  };
  const cancel = () => { ctl.current?.abort(); };

  const diff = useMemo(() => (propOpen && view === 'diff' ? diffLines(t.prompt, prop) : []), [propOpen, view, t.prompt, prop]);
  const gen = phase === 'gen';

  const bar = mounted && open ? createPortal(
    <div className={clsx('pf-save', dirty && 'show')}>
      <div role="group" aria-label="Opdracht opslaan">
        <span className="dot" aria-hidden="true" /><span className="msg">Opdracht gewijzigd</span>
        <button type="button" className="pf-btn link" onClick={() => setDraft(t.prompt)} disabled={busy}>Annuleren</button>
        <button type="button" className="pf-btn pri" disabled={busy || !canSaveDraft} onClick={() => void savePrompt(draft.trim(), false)}>Opslaan</button>
      </div>
    </div>, document.body) : null;

  return (
    <>
      <div className="tk-foot">
        <button type="button" className="tk-more" aria-expanded={open} aria-controls={`tkm-${t.id}`} onClick={() => setOpen((o) => !o)}>
          <span className="pf-t">
            <b>Geheugen en opdracht</b>
            <span className="tk-chips">
              <span className={clsx('tk-chip', mode === 'fresh' && 'on')}>Geheugen: {mode === 'fresh' ? 'elke keer nieuw' : 'opstapelen'}</span>
              {t.prompt.trim() && <span className="tk-chip on">Eigen opdracht</span>}
            </span>
          </span>
          <span className="tk-chev w-5 h-5 shrink-0">{IcChev}</span>
        </button>
        {children && <div className="tk-acts">{children}</div>}
      </div>

      <div className={clsx('pf-fold', open && 'open')} id={`tkm-${t.id}`} inert={!open}>
        <div>
          <div className="tk-pan">
            <section>
              <h3 id={`tkm-h-${t.id}`}>Geheugen</h3>
              <div className="pf-seg two" data-v={mode} role="radiogroup" aria-labelledby={`tkm-h-${t.id}`}>
                <span className="pill" aria-hidden="true" />
                <button type="button" role="radio" aria-checked={mode === 'stack'} onClick={() => pickMode('stack')}>{IcLayers}Opstapelen</button>
                <button type="button" role="radio" aria-checked={mode === 'fresh'} onClick={() => pickMode('fresh')}>{IcRefresh}Elke keer nieuw</button>
              </div>
              <p key={mode} className="tk-hint" aria-live="polite">{HINT[mode]}</p>
            </section>

            <section>
              <h3>Opdracht
                {t.prompt_prev && (
                  <button type="button" className="tk-lnk" disabled={busy} title={t.prompt_prev_at ? `van ${fmtWhen(t.prompt_prev_at)}` : undefined} onClick={() => void restore()}>Vorige versie terugzetten</button>
                )}
              </h3>
              <textarea className="pf-field tk-ta" rows={5} value={draft} aria-label="Opdracht" onChange={(e) => setDraft(e.target.value)} />
              <Fold open={saved}>
                <p className="pf-note ok tk-saved" role="status"><span>Opdracht opgeslagen.</span>{t.prompt_prev && <button type="button" className="tk-lnk inl" disabled={busy} onClick={() => void restore()}>Ongedaan maken</button>}</p>
              </Fold>
            </section>

            <section>
              <label htmlFor={`tkm-w-${t.id}`} className="tk-lab">Wat wil je? <span>In je eigen woorden, hoeft niet netjes.</span></label>
              <div className="tk-ask">
                <textarea id={`tkm-w-${t.id}`} className="pf-field tk-want" rows={2} value={want} readOnly={gen} maxLength={4000}
                  placeholder="Bijvoorbeeld: elke ochtend wil ik weten welke klantmail nog onbeantwoord is, kort en met de dringendste bovenaan."
                  onChange={(e) => setWant(e.target.value)} />
                <button type="button" className="pf-btn pri tk-go" disabled={gen || want.trim().length < 8} onClick={() => void generate()}>
                  {gen ? <><span className="tk-spin" aria-hidden="true" />Bezig...</> : 'Maak strak'}
                </button>
              </div>

              <Fold open={gen}>
                <div className="tk-gen">
                  <div className="tk-sk" aria-hidden="true"><i style={{ width: '92%' }} /><i style={{ width: '78%' }} /><i style={{ width: '85%' }} /><i style={{ width: '55%' }} /></div>
                  <div className="tk-stat" role="status"><span>{gen ? 'Claude werkt je opdracht uit...' : ''}</span><button type="button" className="tk-lnk" onClick={cancel}>Annuleren</button></div>
                </div>
              </Fold>
              <Fold open={phase === 'err'}>
                <p className="pf-note bad tk-err" role="alert">{errMsg}</p>
              </Fold>

              <Fold open={propOpen}>
                <div className="tk-prop">
                  <div className="tk-prop-h">
                    <b>Voorstel</b>
                    <div className="tk-mini" data-v={view} role="radiogroup" aria-label="Weergave">
                      <span className="th" aria-hidden="true" />
                      <button type="button" role="radio" aria-checked={view === 'edit'} onClick={() => setView('edit')}>Bewerken</button>
                      <button type="button" role="radio" aria-checked={view === 'diff'} onClick={() => setView('diff')}>Verschil</button>
                    </div>
                  </div>
                  <div className="tk-prop-b">
                    {view === 'edit' ? (
                      <textarea className="pf-field tk-ta" rows={9} value={prop} aria-label="Voorstel" onChange={(e) => setProp(e.target.value)} />
                    ) : (
                      <>
                        <div className="tk-diff" role="group" aria-label="Verschil met de huidige opdracht">
                          {diff.map(([k, s], i) => (
                            <div key={i} className={k}><b aria-hidden="true">{k === 'a' ? '+' : k === 'd' ? '−' : ''}</b><span><span className="sr-only">{k === 'a' ? 'Nieuw: ' : k === 'd' ? 'Weg: ' : ''}</span>{s || ' '}</span></div>
                          ))}
                        </div>
                        <p className="tk-legend"><span><b>{'−'}</b> weg</span><span><b>+</b> nieuw</span></p>
                      </>
                    )}
                    <div className="tk-btns">
                      <button type="button" className="pf-btn pri" disabled={busy || prop.trim().length < 3} onClick={() => void savePrompt(prop.trim(), true)}>Opslaan als opdracht</button>
                      <button type="button" className="pf-btn" disabled={gen || want.trim().length < 8} onClick={() => void generate()}>Opnieuw</button>
                      <span className="sp" />
                      <button type="button" className="pf-btn link" onClick={() => setPropOpen(false)}>Verwerpen</button>
                    </div>
                  </div>
                </div>
              </Fold>
            </section>
          </div>
        </div>
      </div>
      {bar}
    </>
  );
}
