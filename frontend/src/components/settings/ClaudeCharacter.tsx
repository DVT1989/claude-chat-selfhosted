'use client';

import { useEffect, useState } from 'react';
import { character as characterApi, type CharacterData } from '@/lib/api';
import CharacterFields from '@/components/agents/CharacterFields';

/** Character of your own Claude (tone, emotion, soul): used in chats, the admin chat, Telegram/WhatsApp and tasks without an agent. */
export default function ClaudeCharacter() {
  const [saved, setSaved] = useState<CharacterData | null>(null);
  const [cur, setCur] = useState<CharacterData>({ soul: null, tone: null, emotion: null });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => { characterApi.me().then((c) => { setSaved(c); setCur(c); }).catch(() => setSaved({ soul: null, tone: null, emotion: null })); }, []);

  const dirty = !!saved && JSON.stringify(saved) !== JSON.stringify(cur);

  async function save() {
    setSaving(true); setMsg('');
    try { const c = await characterApi.saveMe(cur); setSaved(c); setCur(c); setMsg('Opgeslagen'); setTimeout(() => setMsg(''), 2500); }
    catch (e) { setMsg(`Fout: ${(e as Error).message}`); } finally { setSaving(false); }
  }

  const showBar = dirty || saving || !!msg;
  const isErr = msg.startsWith('Fout');
  return (
    <section className="mt-8">
      <div className={`bg-(--input) border border-(--border) rounded-card p-5 transition-opacity duration-200 motion-reduce:transition-none ${saved ? 'opacity-100' : 'opacity-60'}`}>
        <div className="flex items-center gap-3.5 mb-4">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/icons/icon.svg" alt="" width={48} height={48} className="w-12 h-12 rounded-[14px] shrink-0 shadow-[0_8px_24px_-8px_color-mix(in_srgb,var(--accent)_60%,transparent)]" />
          <div className="min-w-0">
            <h2 className="text-xl font-semibold text-(--text)">Karakter van Claude</h2>
            <p className="text-sm text-(--muted) mt-0.5">Geldt in je chats, Telegram, WhatsApp en taken zonder agent. Agents houden hun eigen karakter.</p>
          </div>
        </div>
        <CharacterFields value={cur} onChange={(p) => setCur((c) => ({ ...c, ...p }))}
          context={{ name: 'Claude', description: 'Persoonlijke assistent van de gebruiker voor chat, Telegram, WhatsApp en taken.', prompt: '' }} />
        <div aria-hidden={!showBar} className={`sticky bottom-3 z-10 mt-4 flex items-center justify-between gap-2.5 rounded-[18px] border border-(--border) bg-(--lg-tint,var(--input)) backdrop-blur-xl py-2.5 pl-4 pr-3 shadow-[0_12px_30px_-12px_rgba(0,0,0,.5)] transition-[opacity,transform] duration-300 ease-[cubic-bezier(.23,1,.32,1)] motion-reduce:transition-none ${showBar ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2.5 pointer-events-none'}`}>
          <span role="status" className={`flex items-center gap-2 text-[13px] ${isErr ? 'text-(--bad)' : 'text-(--text)'}`}>
            <span className={`w-2 h-2 rounded-full ${isErr ? 'bg-(--bad)' : dirty ? 'bg-(--accent)' : 'bg-(--ok)'}`} />
            {msg || (dirty ? 'Niet-opgeslagen wijzigingen' : '')}
          </span>
          <span className="flex gap-1.5">
            <button onClick={() => setCur(saved ?? cur)} disabled={!dirty || saving} tabIndex={showBar ? 0 : -1}
              className="min-h-10 pointer-coarse:min-h-11 px-3.5 rounded-control border border-(--border) text-sm font-medium text-(--text) transition-colors duration-200 hover:border-(--accent)/60 disabled:opacity-50 motion-reduce:transition-none">Herstel</button>
            <button onClick={save} disabled={!dirty || saving} tabIndex={showBar ? 0 : -1}
              className="min-h-10 pointer-coarse:min-h-11 px-4 rounded-control bg-(--accent-strong) text-white text-sm font-medium transition-opacity hover:opacity-90 disabled:opacity-50 motion-reduce:transition-none">
              {saving ? 'Opslaan…' : 'Opslaan'}
            </button>
          </span>
        </div>
      </div>
    </section>
  );
}
