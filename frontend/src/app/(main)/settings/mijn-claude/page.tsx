'use client';

import { useCallback, useEffect, useState } from 'react';
import { RequestList } from '@/components/RequestList';
import { adminRequests, type AdminRequestData } from '@/lib/api';
import { userFiles, type UserFileData, type UserFileVersion } from '@/lib/api';

type Kind = 'user' | 'soul' | 'style';
const META: Record<Kind, { file: string; title: string; hint: string; max: number; ph: string }> = {
  user: { file: 'USER.md', title: 'Werkafspraken', max: 8000,
    hint: 'Hoe Claude voor jou werkt: voorkeuren, vaste afspraken, wat hij wel of niet moet doen. Geldt in al je gesprekken, ook via Telegram en WhatsApp.',
    ph: '- Antwoord kort en in het Nederlands\n- Vraag eerst bevestiging bij het verwijderen van bestanden' },
  soul: { file: 'SOUL.md', title: 'Karakter', max: 4000,
    hint: 'Wie Claude voor jou is en hoe hij klinkt, in de jij-vorm.',
    ph: 'Je bent een rustige, directe collega die ...' },
  style: { file: 'Antwoordstijl', title: 'Antwoordstijl', max: 1000,
    hint: 'Hoe lang en hoe direct Claude antwoordt. Geldt in al je gesprekken en voor je agents; leeg laten = niets verandert. Toon en karakter blijven zoals ze zijn.',
    ph: 'Leeg = standaard' },
};
const PRESETS: Array<{ label: string; text: string }> = [
  { label: 'Standaard', text: '' },
  { label: 'Kort en direct', text: 'Antwoord kort en direct. Geef eerst het antwoord, zonder inleiding, waarschuwingen of tegenvragen tenzij echt nodig.' },
  { label: 'Uitgebreid', text: 'Antwoord uitgebreid en gestructureerd: leg de achtergrond en de afwegingen uit en geef voorbeelden waar dat helpt.' },
];
const kindKey = (k: Kind) => (k === 'user' ? 'user_md' : k === 'soul' ? 'soul_md' : 'style_md');
const when = (d: string) => new Date(d).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const by = (b: string | null) => (b === 'claude' ? 'Claude' : b === 'admin' ? 'beheerder' : 'jij');

function Editor({ kind, file, onSaved }: { kind: Kind; file: UserFileData; onSaved: (f: UserFileData) => void }) {
  const m = META[kind];
  const [text, setText] = useState(file.content);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');
  const [hist, setHist] = useState<UserFileVersion[] | null>(null);
  useEffect(() => { setText(file.content); }, [file.content, file.version]);
  const dirty = text.trim() !== file.content.trim();
  const over = text.length > m.max;

  async function save() {
    setSaving(true); setMsg('');
    try { const f = await userFiles.save(kind, text, file.version); onSaved(f); setMsg('Opgeslagen'); setTimeout(() => setMsg(''), 2500); }
    catch (e) { setMsg(`Fout: ${(e as Error).message}`); } finally { setSaving(false); }
  }
  async function showHist() {
    if (hist) { setHist(null); return; }
    try { setHist((await userFiles.history(kind)).history); } catch (e) { setMsg(`Fout: ${(e as Error).message}`); }
  }
  async function restore(v: number) {
    if (dirty && !window.confirm('Je niet-opgeslagen wijzigingen gaan verloren. Doorgaan?')) return;
    try { const f = await userFiles.revert(kind, v); onSaved(f); setHist(null); setMsg(`Versie ${v} teruggezet`); setTimeout(() => setMsg(''), 2500); }
    catch (e) { setMsg(`Fout: ${(e as Error).message}`); }
  }

  return (
    <section className="bg-(--input) border border-(--border) rounded-card p-5 space-y-3">
      <div>
        <h2 className="text-lg font-semibold text-(--text)">{m.title} <span className="text-sm font-normal text-(--muted)">· {m.file}</span></h2>
        <p className="text-sm text-(--muted) mt-1">{m.hint}</p>
      </div>
      {kind === 'style' && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Startpunt kiezen">
          {PRESETS.map((p) => (
            <button key={p.label} type="button" onClick={() => setText(p.text)} aria-pressed={text.trim() === p.text}
              className={`text-sm px-3 py-1.5 rounded-control border transition-colors ${text.trim() === p.text ? 'border-(--accent) text-(--text) bg-(--border)' : 'border-(--border) text-(--text) hover:bg-(--border)'}`}>{p.label}</button>
          ))}
        </div>
      )}
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={kind === 'style' ? 4 : 12} placeholder={m.ph} spellCheck
        className="w-full bg-(--bg) border border-(--border) rounded-control px-3 py-2 text-sm text-(--text) font-mono outline-none focus:border-(--accent) resize-y" />
      <div className="flex flex-wrap items-center gap-3">
        <span className={`text-xs ${over ? 'text-(--bad)' : 'text-(--muted)'}`}>{text.length} / {m.max} tekens</span>
        {file.updated_at && <span className="text-xs text-(--muted)">versie {file.version}, laatst door {by(file.updated_by)} op {when(file.updated_at)}</span>}
        <span className="flex-1" />
        <span role="status" className={`text-xs ${msg.startsWith('Fout') ? 'text-(--bad)' : 'text-(--muted)'}`}>{msg}</span>
        <button onClick={showHist} className="text-sm px-3 py-1.5 rounded-control border border-(--border) text-(--text) hover:bg-(--border) transition-colors">{hist ? 'Verberg geschiedenis' : 'Geschiedenis'}</button>
        <button onClick={save} disabled={!dirty || saving || over}
          className="shrink-0 bg-(--accent-strong) hover:opacity-90 disabled:opacity-50 text-white text-sm font-medium px-5 py-2 rounded-control transition-opacity whitespace-nowrap">
          {saving ? 'Opslaan…' : 'Opslaan'}
        </button>
      </div>
      {hist && (
        <ul className="divide-y divide-(--border) border border-(--border) rounded-control">
          {hist.length === 0 && <li className="px-3 py-2 text-sm text-(--muted)">Nog geen eerdere versies.</li>}
          {hist.map((h) => (
            <li key={h.version} className="flex items-center gap-3 px-3 py-2 text-sm text-(--text)">
              <span>Versie {h.version}</span>
              <span className="text-xs text-(--muted)">{by(h.updated_by)}, {when(h.created_at)}, {h.length} tekens</span>
              <span className="flex-1" />
              <button onClick={() => restore(h.version)} className="text-xs px-2.5 py-1 rounded-control border border-(--border) hover:bg-(--border) transition-colors">Terugzetten</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function MijnClaudePage() {
  const [files, setFiles] = useState<UserFileData[] | null>(null);
  const [err, setErr] = useState('');
  const [reqs, setReqs] = useState<AdminRequestData[]>([]);
  useEffect(() => { adminRequests.mine().then((r) => setReqs(r.requests)).catch(() => undefined); }, []);
  const load = useCallback(() => { userFiles.list().then((r) => setFiles(r.files)).catch((e) => setErr((e as Error).message)); }, []);
  useEffect(load, [load]);

  const put = (f: UserFileData) => setFiles((cur) => (cur ?? []).map((x) => (x.kind === f.kind ? f : x)));
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold text-(--text)">Mijn Claude</h1>
        <p className="text-sm text-(--muted) mt-1">Drie eigen instellingen die Claude in elk gesprek van je meekrijgt. Je kunt Claude ook vragen ze voor je aan te passen; hij toont dan eerst wat er verandert. Wachtwoorden en sleutels horen hier niet, en deze instellingen kunnen de regels over veiligheid en goedkeuringen niet opheffen.</p>
      </div>
      {err && <p className="text-sm text-(--bad)">Fout: {err}</p>}
      {!files && !err && <p className="text-sm text-(--muted)">Laden…</p>}
      {files && (['user', 'soul', 'style'] as Kind[]).map((k) => {
        const f = files.find((x) => x.kind === kindKey(k));
        return f ? <Editor key={k} kind={k} file={f} onSaved={put} /> : null;
      })}
      {reqs.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-lg font-semibold text-(--text)">Mijn verzoeken aan de admins</h2>
          <RequestList items={reqs} />
        </div>
      )}
    </div>
  );
}
