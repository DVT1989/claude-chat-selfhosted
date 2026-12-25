'use client';

// 2026-12-24 | gemaakt door Builder (Claude, Sonnet 5.5) | in opdracht van Sam de Vries | eigenaar: Example B.V.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { UrenOpt } from '@/lib/urenApi';
import { urenApi } from '@/lib/urenApi';
import { fmtN, dagLang, type Werk } from './UrenModel';

export const Chev = () => <svg viewBox="0 0 12 8" width="12" height="8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M1 1.5l5 5 5-5" /></svg>;

/** own combobox (search in list, no native select on mobile); the list opens inline so no parent clips it */
export function Combo({ label, value, onPick, load, disabled, hint, placeholder = 'Kies…' }: {
  label: string; value: UrenOpt | null; onPick: (o: UrenOpt) => void; load: (() => Promise<UrenOpt[]>) | null; disabled?: boolean; hint?: string; placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<UrenOpt[] | null>(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const id = useId();
  const inp = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open || items || !load) return;
    let live = true;
    load().then((r) => { if (live) setItems(r); }).catch((e: Error) => { if (live) setErr(e.message || 'Lijst niet beschikbaar'); });
    return () => { live = false; };
  }, [open, items, load]);
  useEffect(() => { setItems(null); setErr(''); }, [load]);
  useEffect(() => { if (open) inp.current?.focus(); }, [open]);
  const shown = useMemo(() => (items ?? []).filter((o) => o.naam.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 80), [items, q]);
  const pick = (o: UrenOpt) => { onPick(o); setOpen(false); setQ(''); };
  return (
    <div className="ur-fld">
      <label className="ur-lbl" id={`${id}-l`}>{label}</label>
      <button type="button" className="ur-f" role="combobox" aria-expanded={open} aria-controls={`${id}-lb`} aria-labelledby={`${id}-l`} disabled={disabled} onClick={() => setOpen((o) => !o)}>
        <span data-ph={value ? undefined : ''}>{value?.naam ?? placeholder}</span><Chev />
      </button>
      {hint && !open && <p className="ur-hint">{hint}</p>}
      <div className="ur-fold" data-open={open}><div>
        <div className="ur-lb" id={`${id}-lb`} role="listbox" aria-label={label}>
          <input ref={inp} className="ur-q" value={q} placeholder="Zoeken…" aria-label={`Zoek ${label.toLowerCase()}`} tabIndex={open ? 0 : -1}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } else if (e.key === 'Enter' && shown[0]) { e.preventDefault(); pick(shown[0]); } }} />
          {!items && !err && <div className="ur-skel" aria-hidden><i /><i /><i /></div>}
          {err && <p className="ur-hint" role="alert">{err}</p>}
          {items && !shown.length && <p className="ur-hint">Niets gevonden</p>}
          <div className="ur-opts">
            {shown.map((o) => <button type="button" key={o.id} role="option" aria-selected={value?.id === o.id} tabIndex={open ? 0 : -1} className="ur-opt" onClick={() => pick(o)}>{o.naam}</button>)}
          </div>
        </div>
      </div></div>
    </div>
  );
}

export interface EditResult {
  kind: 'ft' | 'timekeeper';
  klant: UrenOpt | null; opdracht: UrenOpt | null; taak: UrenOpt | null; omschrijving: string; datum: string; uren: number;
}

const nm = (s: string | undefined | null, id?: number): UrenOpt | null => (s ? { id: id ?? 0, naam: s } : null);

export default function EditForm({ werk, datum, klantNaam, klantFt, busy, error, onCancel, onSave }: {
  werk: Werk; datum: string; klantNaam: string; klantFt: number | null; busy: boolean; error: string; onCancel: () => void; onSave: (r: EditResult) => void;
}) {
  const g = werk.gripp;
  const init = useMemo(() => ({
    klant: g ? nm(g.klant || klantNaam, g.grippKlantId) : (klantFt != null ? { id: klantFt, naam: klantNaam } : null),
    opdracht: nm(g?.opdracht, g?.opdrachtId), taak: nm(g?.taak, g?.taakId),
    omschrijving: (g?.description ?? '').trim() || (werk.blokken.find((b) => b.omschrijving?.trim())?.omschrijving ?? '').trim(),
    datum: g?.date || datum, uren: werk.uren,
  }), [g, klantNaam, klantFt, werk, datum]);
  const [klant, setKlant] = useState(init.klant);
  const [opdracht, setOpdracht] = useState(init.opdracht);
  const [taak, setTaak] = useState(init.taak);
  const [oms, setOms] = useState(init.omschrijving);
  const [dat, setDat] = useState(init.datum);
  const [uren, setUren] = useState(init.uren);
  const [grippKlant, setGrippKlant] = useState<UrenOpt | null>(null);
  // FT-only row: the Gripp company is looked up by name (FocusTrack and Gripp have different ids)
  useEffect(() => {
    if (!klant || (g && klant.id)) return;
    let live = true;
    urenApi.grippKlanten().then((l) => { if (live) setGrippKlant(l.find((o) => o.naam.toLowerCase() === klant.naam.toLowerCase()) ?? null); }).catch(() => { if (live) setGrippKlant(null); });
    return () => { live = false; };
  }, [g, klant]);

  const gripKlantId = (g && klant?.id ? klant.id : grippKlant?.id) ?? null;
  const loadKlanten = useMemo(() => (g ? urenApi.grippKlanten : () => urenApi.ftKlanten()), [g]);
  const loadOpdr = useMemo(() => (gripKlantId ? () => urenApi.grippOpdrachten(gripKlantId) : null), [gripKlantId]);
  const loadTaak = useMemo(() => (opdracht?.id ? () => urenApi.grippTaken(opdracht.id) : null), [opdracht?.id]);

  const dirtyGripp = (opdracht?.id ?? 0) !== (init.opdracht?.id ?? 0) || (taak?.id ?? 0) !== (init.taak?.id ?? 0) || dat !== init.datum || Math.abs(uren - init.uren) > 1e-6
    || (g != null && (klant?.id ?? 0) !== (init.klant?.id ?? 0));
  const dirtyFt = (klant?.id ?? 0) !== (init.klant?.id ?? 0) || oms.trim() !== init.omschrijving;
  const kind: 'ft' | 'timekeeper' = !g && !dirtyGripp && werk.blokken.length > 0 ? 'ft' : 'timekeeper';
  const dirty = dirtyGripp || dirtyFt;
  const step = (d: number) => setUren((u) => Math.max(0.25, Math.round((u + d) * 4) / 4));
  const def = g?.facturabel;

  return (
    <div className="ur-form">
      <h4><span>Bewerken</span><span className="ur-tag" data-k={g ? 'ok' : 'w'}>{g ? `Gripp · ${(g.status ?? 'concept').toLowerCase()}` : 'Nog niet in Gripp'}</span></h4>
      <div className="ur-grid">
        <Combo label="Klant" value={klant} load={loadKlanten} onPick={(o) => { setKlant(o); setOpdracht(null); setTaak(null); }} />
        <Combo label="Opdracht" value={opdracht} load={loadOpdr} disabled={!loadOpdr} placeholder={loadOpdr ? 'Kies…' : 'Kies eerst een klant'}
          hint={!g && klant && !gripKlantId ? 'Geen Gripp-klant met deze naam gevonden' : undefined}
          onPick={(o) => { setOpdracht(o); setTaak(null); }} />
        <div className="full"><Combo label="Taak / activiteit" value={taak} load={loadTaak} disabled={!loadTaak} placeholder={loadTaak ? 'Kies…' : 'Kies eerst een opdracht'} onPick={setTaak} /></div>
        <div className="full ur-fld"><label className="ur-lbl" htmlFor="ur-om">Omschrijving</label>
          <textarea id="ur-om" className="ur-f ur-ta" rows={2} value={oms} onChange={(e) => setOms(e.target.value)} /></div>
        <div className="ur-fld"><label className="ur-lbl" htmlFor="ur-dt">Datum</label>
          <input id="ur-dt" type="date" className="ur-f" value={dat} onChange={(e) => e.target.value && setDat(e.target.value)} aria-label={`Datum, nu ${dagLang(dat)}`} /></div>
        <div className="ur-fld"><span className="ur-lbl" id="ur-uh">Uren</span>
          <div className="ur-f ur-step" role="group" aria-labelledby="ur-uh">
            <button type="button" aria-label="Kwartier minder" onClick={() => step(-0.25)} disabled={uren <= 0.25}>−</button>
            <b className="ur-num" aria-live="polite">{fmtN(uren)}</b>
            <button type="button" aria-label="Kwartier meer" onClick={() => step(0.25)}>+</button>
          </div></div>
        <div className="full ur-fb">
          <span className="ur-tag" data-k={def === false ? undefined : 'ok'}>{def === false ? 'Niet facturabel' : 'Facturabel'}</span>
          <span className="ur-hint">{def == null ? 'Volgt de regel in Gripp (invoicebasis).' : typeof def === 'string' ? `Volgt de regel: ${def}.` : 'Volgt de regel in Gripp.'} Niet los aan te passen.</span>
        </div>
      </div>
      {error && <p className="ur-err" role="alert">{error}</p>}
      <div className="ur-act">
        <span className="ur-tx">{kind === 'ft' ? 'Nog niet in Gripp: dit schrijf ik direct in FocusTrack (met Ongedaan maken).' : g ? 'Staat al in Gripp: Timekeeper verwerkt de wijziging na jouw akkoord.' : 'Uren, datum, opdracht of taak boekt Timekeeper in Gripp na jouw akkoord.'}</span>
        <button type="button" className="ur-btn" onClick={onCancel} disabled={busy}>Annuleren</button>
        <button type="button" className="ur-btn pri" disabled={!dirty || busy} aria-busy={busy}
          onClick={() => onSave({ kind, klant, opdracht, taak, omschrijving: oms.trim(), datum: dat, uren })}>{busy ? 'Bezig…' : kind === 'ft' ? 'Opslaan' : 'Doorgeven aan Timekeeper'}</button>
      </div>
    </div>
  );
}
