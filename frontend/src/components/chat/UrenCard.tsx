'use client';

// 2026-12-24 | gemaakt door Builder (Claude, Sonnet 5.5) | in opdracht van Sam de Vries | eigenaar: Example B.V.
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ChoiceCtx, ChoiceMsgCtx, ChoiceLiveCtx, CHOICE_EVENT } from './ChoiceList';
import { urenApi, type UrenOpt } from '@/lib/urenApi';
import EditForm, { Combo, type EditResult } from './UrenEdit';
import { parseUren, buildDay, blokTitel, fmtU, fmtN, dur, clock, dagNaam, dagKort, todayAms, weekNr, hours, type BlockOv, type DagModel, type FtBlok, type KlantGroep, type Werk } from './UrenModel';

/**
 * ```uren block: week card with days (collapsible), per customer the work items (info = FocusTrack blocks, pen = edit) and
 * per day a section "Zonder bekende klant" with quick-pick chips. Design: Designer, overzicht2/ONTWERP-BUILDER.md (2026-12-24).
 *
 * Block content = one JSON object:
 *   { "titel": "Uren week 52", "subtitel": "21 t/m 24 december", "norm": 32,
 *     "dagen": [ { "date": "2026-12-23", "bevestigd": false, "loopt": false,
 *        "blokken": [ <blokken[] uit FocusTrack `dag {date}`, ongewijzigd> ],
 *        "gripp":  [ { "id": 18441, "amount": 1.5, "description": "...", "status": "Concept", "klantId": <FocusTrack klantId>,
 *                      "klant": "Sales", "grippKlantId": 1234, "opdrachtId": 5872, "opdracht": "...", "taakId": 19104, "taak": "...",
 *                      "facturabel": true, "blokken": ["b179..."] } ] } ] }
 * Answers (user messages with metadata.choice, no bubble) the card derives its state from:
 *   Uren wijzigen bij "<titel>": gripp <hourId> | blok <blokId> (<samenvatting>)\n{json met oud en nieuw}
 */

type Ev = { ref: string };
const q = (s: string) => s.replace(/"/g, "'");
const say = (text: string) => window.dispatchEvent(new CustomEvent(CHOICE_EVENT, { detail: { text, choice: true } }));

function deriveEvents(msgId: string | null, messages: { id: string; role: string; content: string; metadata?: Record<string, unknown> | null }[] | undefined, title: string): Ev[] {
  if (!msgId || !messages) return [];
  const i = messages.findIndex((m) => m.id === msgId);
  if (i < 0) return [];
  const out: Ev[] = [];
  for (let j = i + 1; j < messages.length; j++) {
    const m = messages[j];
    if (m.role === 'assistant' && /^\s*```uren\b/m.test(m.content)) break;
    if (m.role !== 'user' || m.metadata?.auto) continue;
    const r = /^Uren wijzigen bij "([^"\n]*)": ((?:gripp \d+)|(?:blok \S+))/m.exec(m.content);
    if (r && r[1] === q(title)) out.push({ ref: r[2] });
  }
  return out;
}

const I = {
  chev: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg>,
  pen: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z" /></svg>,
  inf: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 7.5h.01" /></svg>,
  lock: <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 018 0v3" /></svg>,
};

function Fold({ open, children }: { open: boolean; children: React.ReactNode }) {
  return <div className="ur-fold" data-open={open} aria-hidden={!open}><div>{children}</div></div>;
}

function Info({ w, day }: { w: Werk; day: DagModel }) {
  const sec = w.blokken.reduce((a, b) => a + b.seconds, 0);
  const kw = Math.round(hours(sec) * 4) / 4;
  const herkomst = [...new Set(w.blokken.map((b) => (b.status === 'handmatig' ? 'handmatig' : b.status === 'voorstel' ? `voorstel${b.reden ? ` (${b.reden}${b.score != null ? `, score ${Math.round(b.score)}` : ''})` : ''}` : b.status || '')).filter(Boolean))].join('; ');
  void day;
  if (!w.blokken.length) return <div className="ur-info"><p className="ur-note">Geen FocusTrack-blokken bij deze Gripp-regel.</p></div>;
  return (
    <div className="ur-info">
      <h4><span>Uit FocusTrack · {w.blokken.length} {w.blokken.length === 1 ? 'blok' : 'blokken'}</span></h4>
      {w.blokken.map((b) => (
        <div className="ur-bl" key={b.id}>
          <span className="t ur-num">{clock(b.start)}–{clock(b.end)}</span><span className="d ur-num">{dur(b.seconds)}</span>
          <span className="a"><em>{(b.wat ?? []).slice(0, 3).map((x) => x.label).join(', ')}</em>{b.titels?.[0] && <span>{b.titels[0]}</span>}</span>
        </div>
      ))}
      <p className="ur-note">{dur(sec)} u gewerkt{w.gripp ? `, in Gripp afgerond op kwartieren: ${fmtN(kw)} u` : ''}.{herkomst ? ` Omschrijving ${herkomst}.` : ''}</p>
    </div>
  );
}

export default function UrenCard({ src }: { src: string }) {
  const ctx = useContext(ChoiceCtx);
  const msgId = useContext(ChoiceMsgCtx);
  const live = useContext(ChoiceLiveCtx);
  const spec = useMemo(() => parseUren(src), [src]);
  const open = live !== null && (live.match(/^\s*```/gm) ?? []).length % 2 === 1 && live.slice(live.lastIndexOf('```uren') + 7).trim() === src.trim();
  const inert = open || live !== null || !msgId;

  const [ov, setOv] = useState<Record<string, BlockOv>>({});
  const [loaded, setLoaded] = useState(false);
  const [local, setLocal] = useState<Ev[]>([]);
  const [daysOpen, setDaysOpen] = useState<Record<string, boolean> | null>(null);
  const [panel, setPanel] = useState<Record<string, 'info' | 'edit' | null>>({});
  const [other, setOther] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [toast, setToast] = useState<{ text: string; undo?: () => Promise<void> } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const storeKey = msgId ? `uren:${msgId}` : '';

  useEffect(() => {
    if (!storeKey) return;
    try { const v = localStorage.getItem(storeKey); if (v) setOv(JSON.parse(v)); } catch { /* ignore */ }
    setLoaded(true);
  }, [storeKey]);
  useEffect(() => { if (storeKey && loaded) { try { localStorage.setItem(storeKey, JSON.stringify(ov)); } catch { /* ignore */ } } }, [ov, storeKey, loaded]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const days = useMemo(() => (spec ? spec.dagen.map((d) => buildDay(d, ov)) : []), [spec, ov]);
  const today = todayAms();
  const isOpen = (d: DagModel) => {
    if (daysOpen && d.date in daysOpen) return daysOpen[d.date];
    if (daysOpen) return false;
    const t = days.find((x) => x.date === today);
    const pick = t ?? [...days].reverse().find((x) => x.onbekend.length) ?? days[days.length - 1];
    return pick?.date === d.date;
  };
  const toggleDay = (d: DagModel) => setDaysOpen((p) => ({ ...(p ?? Object.fromEntries(days.map((x) => [x.date, isOpen(x)]))), [d.date]: !isOpen(d) }));

  if (!spec) {
    if (open) return <div className="kz-card"><div className="kz-skel" aria-hidden style={{ margin: 14 }} /></div>;
    return <pre className="!mt-2 !mb-2"><code>{src}</code></pre>;
  }

  const derived = deriveEvents(msgId, ctx?.messages as never, spec.titel);
  const events = derived.length >= local.length ? derived : local;
  const pending = new Set(events.map((e) => e.ref));

  const showToast = (text: string, undo?: () => Promise<void>) => {
    if (timer.current) clearTimeout(timer.current);
    setToast({ text, undo });
    timer.current = setTimeout(() => setToast(null), 6000);
  };
  const setPanelFor = (k: string, v: 'info' | 'edit' | null) => setPanel((p) => ({ ...p, [k]: p[k] === v ? null : v }));

  /** assigns blocks to a FocusTrack customer (direct write) with an undo in the toast */
  async function assign(blokken: FtBlok[], klant: { id: number; naam: string; kleur?: string }, omschrijving?: string) {
    const ids: string[] = [];
    for (const b of blokken) {
      const r = await urenApi.toewijzen({ start: b.start, end: b.end, klantId: klant.id, ...(omschrijving ? { omschrijving } : {}) });
      if (r.ongedaanId) ids.push(r.ongedaanId);
    }
    const prev: Record<string, BlockOv | undefined> = Object.fromEntries(blokken.map((b) => [b.id, ov[b.id]]));
    setOv((o) => ({ ...o, ...Object.fromEntries(blokken.map((b) => [b.id, { ...o[b.id], klantId: klant.id, klantNaam: klant.naam, kleur: klant.kleur ?? o[b.id]?.kleur ?? '#94A3B8', ...(omschrijving ? { omschrijving } : {}) }])) }));
    showToast(`Toegewezen aan ${klant.naam}`, async () => {
      for (const id of [...ids].reverse()) await urenApi.ongedaan(id);
      setOv((o) => { const n = { ...o }; for (const b of blokken) { if (prev[b.id]) n[b.id] = prev[b.id]!; else delete n[b.id]; } return n; });
      setToast(null);
    });
  }

  async function chip(b: FtBlok, klant: { id: number; naam: string; kleur?: string }) {
    if (inert || busy) return;
    setBusy(true); setErr('');
    try { await assign([b], klant); setOther(null); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }

  async function save(d: DagModel, k: KlantGroep, w: Werk, r: EditResult) {
    if (inert || busy) return;
    setErr('');
    if (r.kind === 'ft') {
      setBusy(true);
      try {
        const klantChanged = r.klant && r.klant.id !== k.klantId;
        if (klantChanged && r.klant) {
          const kl = r.klant as UrenOpt & { kleur?: string };
          await assign(w.blokken, { id: kl.id, naam: kl.naam, kleur: kl.kleur }, r.omschrijving || undefined);
        } else {
          const ids: string[] = [];
          for (const b of w.blokken) { const x = await urenApi.omschrijving({ start: b.start, end: b.end, omschrijving: r.omschrijving }); if (x.ongedaanId) ids.push(x.ongedaanId); }
          const before = Object.fromEntries(w.blokken.map((b) => [b.id, ov[b.id]]));
          setOv((o) => ({ ...o, ...Object.fromEntries(w.blokken.map((b) => [b.id, { ...o[b.id], omschrijving: r.omschrijving }])) }));
          showToast('Opgeslagen', async () => {
            for (const id of [...ids].reverse()) await urenApi.ongedaan(id);
            setOv((o) => { const n = { ...o }; for (const b of w.blokken) { if (before[b.id]) n[b.id] = before[b.id]!; else delete n[b.id]; } return n; });
            setToast(null);
          });
        }
        setPanel((p) => ({ ...p, [w.key]: null }));
      } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
      return;
    }
    // already in Gripp (or hours/date/task changes): never written directly, a proposal to Timekeeper
    const ref = w.gripp ? `gripp ${w.gripp.id}` : `blok ${w.blokken[0]?.id ?? w.key}`;
    const g = w.gripp;
    const oud = { klant: g?.klant ?? k.naam, opdracht: g?.opdracht ?? null, taak: g?.taak ?? null, omschrijving: (g?.description ?? w.titel), datum: g?.date ?? d.date, uren: w.uren };
    const nieuw = { klant: r.klant?.naam ?? null, grippKlantId: g ? r.klant?.id || null : null, opdracht: r.opdracht?.naam ?? null, opdrachtId: r.opdracht?.id || null, taak: r.taak?.naam ?? null, taakId: r.taak?.id || null, omschrijving: r.omschrijving, datum: r.datum, uren: r.uren };
    const diff = ([['klant', oud.klant, nieuw.klant], ['opdracht', oud.opdracht, nieuw.opdracht], ['taak', oud.taak, nieuw.taak], ['omschrijving', oud.omschrijving, nieuw.omschrijving], ['datum', oud.datum, nieuw.datum], ['uren', fmtN(oud.uren), fmtN(nieuw.uren)]] as [string, string | null, string | null][])
      .filter(([, a, b]) => (a ?? '') !== (b ?? '')).map(([n, a, b]) => `${n} "${a ?? '-'}" -> "${b ?? '-'}"`).join('; ');
    const txt = `Uren wijzigen bij "${q(spec!.titel)}": ${ref} (${d.date}, ${k.naam}): ${diff}\n${JSON.stringify({ ref, hourId: g?.id ?? null, blokIds: w.blokken.map((b) => b.id), oud, nieuw })}`;
    setLocal([...events, { ref }]);
    setPanel((p) => ({ ...p, [w.key]: null }));
    say(txt);
  }

  const total = days.reduce((a, d) => a + d.uren, 0);
  const missing = days.filter((d) => d.onbekend.length).length;
  const pct = spec.norm ? Math.min(100, (total / spec.norm) * 100) : 0;
  const nr = weekNr(days[0].date);

  return (
    <div className="ur" role="group" aria-label={spec.titel}>
      <div className="ur-hd">
        <h2>{spec.titel || `Uren week ${nr}`}</h2>
        {spec.subtitel && <small>{spec.subtitel}</small>}
        <div className="tot"><b className="ur-num">{fmtU(total)}</b><span className="ur-num">{spec.norm ? `van ${fmtU(spec.norm)}` : ''}{missing ? `${spec.norm ? ' · ' : ''}${missing} ${missing === 1 ? 'dag mist' : 'dagen missen'} klanten` : ''}</span></div>
        {spec.norm ? <div className="ur-bar" aria-hidden><i style={{ width: `${pct}%` }} /></div> : null}
      </div>
      {open && <div className="kz-skel" aria-hidden style={{ margin: 14 }} />}
      {days.map((d) => {
        const o = isOpen(d);
        const tagN = d.onbekend.length;
        const tot = d.seg.reduce((a, s) => a + s.sec, 0) || 1;
        return (
          <section key={d.date} className="ur-day" data-open={o}>
            <button type="button" className="ur-dh" aria-expanded={o} onClick={() => toggleDay(d)}>
              <span className="chev" aria-hidden>{I.chev}</span>
              <span>
                <span className="dn">{dagNaam(d.date)}<small>{d.date === today ? 'vandaag' : dagKort(d.date)}</small></span>
                <span className="dsub">
                  <span className="ur-seg" aria-hidden>{d.seg.map((s, i) => <i key={i} style={{ width: `${(s.sec / tot) * 100}%`, background: s.kleur }} />)}</span>
                  {tagN > 0 ? <span className="ur-tag" data-k="w">{tagN} zonder klant</span> : d.bevestigd ? <span className="ur-tag" data-k="ok">Bevestigd</span> : d.loopt || d.date === today ? <span className="ur-tag">Loopt nog</span> : null}
                </span>
              </span>
              <span className="dt ur-num">{fmtU(d.uren)}{d.onbekendUren > 0 && <small>{fmtN(d.onbekendUren)} u onbekend</small>}</span>
            </button>
            <Fold open={o}>
              {d.klanten.map((k) => (
                <div key={k.key}>
                  <div className="ur-kh" style={{ '--c': k.kleur } as React.CSSProperties}><i className="dot" /><b>{k.naam}{k.soort === 'intern' ? ' · intern' : ''}</b><span className="ur-num">{fmtU(k.uren)}</span></div>
                  {k.werk.map((w) => {
                    const p = panel[w.key] ?? null;
                    const def = w.gripp ? /definitief/i.test(w.gripp.status ?? '') : false;
                    const ref = w.gripp ? `gripp ${w.gripp.id}` : `blok ${w.blokken[0]?.id}`;
                    const wait = pending.has(ref);
                    return (
                      <div className="ur-wk" key={w.key} style={{ '--c': k.kleur } as React.CSSProperties}>
                        <div className="ur-wr">
                          <div className="wt"><b>{w.titel}</b>
                            <small>
                              {w.gripp ? <span className={clsx('gp', def ? '' : 'ok')}>{def && <>{I.lock} </>}Gripp · {(w.gripp.status ?? 'concept').toLowerCase()}</span> : <span className="gp w">Nog niet in Gripp</span>}
                              {wait && <span className="gp w">Wacht op Timekeeper</span>}
                              {w.gripp?.opdracht ? <span className="op">{w.gripp.opdracht}</span> : !w.gripp ? <span className="op">FocusTrack</span> : null}
                            </small></div>
                          <div className="wh ur-num">{fmtU(w.uren)}</div>
                          <button type="button" className="ur-ib" aria-label="Opbouw uit FocusTrack tonen" aria-expanded={p === 'info'} onClick={() => setPanelFor(w.key, 'info')}>{I.inf}</button>
                          <button type="button" className="ur-ib" aria-label={def ? 'Definitief in Gripp: bewerken kan niet' : 'Werkzaamheid bewerken'} aria-expanded={p === 'edit'} disabled={def || wait || inert} onClick={() => { setErr(''); setPanelFor(w.key, 'edit'); }}>{I.pen}</button>
                        </div>
                        <Fold open={p === 'info'}><Info w={w} day={d} /></Fold>
                        <Fold open={p === 'edit'}>{p === 'edit' && <EditForm werk={w} datum={d.date} klantNaam={k.naam} klantFt={k.klantId} busy={busy} error={err}
                          onCancel={() => setPanel((x) => ({ ...x, [w.key]: null }))} onSave={(r) => void save(d, k, w, r)} />}</Fold>
                      </div>
                    );
                  })}
                </div>
              ))}
              {d.onbekend.length > 0 && (
                <div className="ur-ub">
                  <div className="ur-kh"><i className="dot" /><b>Zonder bekende klant</b><span className="ur-num" style={{ color: 'var(--warn)' }}>{fmtU(d.onbekendUren)}</span></div>
                  {d.onbekend.map((b) => {
                    const apps = (b.wat ?? []).slice(0, 2).map((x) => x.label).join(', ');
                    const ok = other === b.id;
                    return (
                      <div className="ur-ur" key={b.id}>
                        <div className="wt"><b>{clock(b.start)}–{clock(b.end)}{apps ? ` · ${apps}` : ''}</b>
                          {(b.titels?.[0] || b.omschrijving) && <small>{b.omschrijving || b.titels?.[0]}</small>}
                          <div className="ur-chips" role="group" aria-label="Klant toewijzen">
                            {(b.top3 ?? []).filter((t) => t.klantId != null).map((t) => (
                              <button type="button" className="ur-chip" key={t.klantId} disabled={inert || busy} onClick={() => void chip(b, { id: t.klantId, naam: t.naam })}>{t.naam}<i className="ur-num">{fmtN(Math.round(t.score * 10) / 10)}</i></button>
                            ))}
                            <button type="button" className="ur-chip" aria-expanded={ok} disabled={inert} onClick={() => setOther(ok ? null : b.id)}>Anders…</button>
                          </div>
                          <Fold open={ok}>{ok && <OtherPick onPick={(o) => void chip(b, o as UrenOpt & { kleur?: string })} />}</Fold>
                          {ok && err && <p className="ur-err" role="alert">{err}</p>}
                        </div>
                        <div className="wh ur-num">{dur(b.seconds)}</div>
                        <button type="button" className="ur-ib" aria-label="Klant kiezen" aria-expanded={ok} disabled={inert} onClick={() => setOther(ok ? null : b.id)}>{I.pen}</button>
                      </div>
                    );
                  })}
                </div>
              )}
            </Fold>
          </section>
        );
      })}
      <div className="ur-ft"><span>Week {nr}</span><b className="ur-num">{fmtU(total)}</b></div>
      <div className="ur-toast" data-open={!!toast} role="status" aria-live="polite">
        {toast && <><span>{toast.text}</span>{toast.undo && <button type="button" onClick={() => { const u = toast.undo!; u().catch((e: Error) => showToast(`Ongedaan maken mislukt: ${e.message}`)); }}>Ongedaan maken</button>}</>}
      </div>
    </div>
  );
}

function OtherPick({ onPick }: { onPick: (o: UrenOpt) => void }) {
  return <div className="ur-other"><Combo label="Klant" value={null} load={urenApi.ftKlanten} onPick={onPick} placeholder="Zoek klant…" /></div>;
}
void blokTitel;
