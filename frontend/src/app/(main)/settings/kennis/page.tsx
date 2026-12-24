'use client';

import { useTranslations } from '@/lib/i18n';
import { useEffect, useState } from 'react';
import { useFocusParam } from '@/components/useFocusParam';
import { ConfirmInline, IconBtn, Ico, PfHead } from '@/components/settings/ui';
import clsx from 'clsx';

interface Lesson { id: string; topic: string; lesson: string; created_at: string; author: string | null }

function LessonRow({ l, onRemove }: { l: Lesson; onRemove: () => void }) {
  const [gone, setGone] = useState(false);
  const [conf, setConf] = useState(false);
  // fade 150 ms, then fold 220 ms, then the list reloads
  const go = () => { setGone(true); setTimeout(onRemove, 380); };
  return (
    <div className={clsx('pf-collapse', gone && 'is-shut')}><div>
      <div data-focus-id={l.id} className={clsx('pf-reveal flex items-start gap-2 pl-4 pr-3 py-2', conf && 'is-conf')}>
        <div className="flex-1 min-w-0 pt-1.5">
          <p className="text-sm text-(--text)">{l.lesson}</p>
          <p className="text-xs text-(--muted) mt-0.5">{new Date(l.created_at).toLocaleDateString('nl-NL')}{l.author ? ` · via ${l.author}` : ''}</p>
        </div>
        <ConfirmInline prompt="Verwijderen?" onOpenChange={setConf} onConfirm={go}
          trigger={(open) => <IconBtn label="Verwijderen" tone="bad" rv onClick={open}>{Ico.trash}</IconBtn>} />
      </div>
    </div></div>
  );
}

/** Shared knowledge: technical lessons Claude learned about the app and connectors, for every account. */
export default function KennisPage() {
  const tnav = useTranslations('nav');
  const [list, setList] = useState<Lesson[] | null>(null);
  const [q, setQ] = useState('');
  const [who, setWho] = useState('');
  const [err, setErr] = useState('');
  const load = () => fetch('/api/lessons', { credentials: 'include' }).then(async (r) => {
    const d = await r.json(); if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`); setList(d.lessons);
  }).catch((e) => setErr((e as Error).message));
  useEffect(() => { void load(); }, []);

  async function remove(l: Lesson) {
    await fetch(`/api/lessons/${l.id}`, { method: 'DELETE', credentials: 'include' });
    void load();
  }

  const authors = Object.entries((list ?? []).reduce<Record<string, number>>((m, l) => { const a = l.author ?? 'Onbekend'; m[a] = (m[a] ?? 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]);
  const shown = (list ?? []).filter((l) => (!who || (l.author ?? 'Onbekend') === who) && (!q || `${l.topic} ${l.lesson}`.toLowerCase().includes(q.toLowerCase())));
  const topics = [...new Set(shown.map((l) => l.topic))];
  useFocusParam(!!list);

  return (
    <div className="pf space-y-6">
      <PfHead title={tnav('sharedKnowledge')} desc="Technische lessen voor alle accounts. Persoonlijke zaken staan in de eigen memory per account.">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoeken" aria-label="Zoeken" className="pf-field !h-10 min-[561px]:!w-48" />
      </PfHead>
      {authors.length > 1 && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filter op auteur">
          <button type="button" aria-pressed={!who} onClick={() => setWho('')} className={clsx('pf-btn', !who && 'pri')}>Iedereen ({list?.length ?? 0})</button>
          {authors.map(([a, n]) => (
            <button key={a} type="button" aria-pressed={who === a} onClick={() => setWho(who === a ? '' : a)} className={clsx('pf-btn', who === a && 'pri')}>{a} ({n})</button>
          ))}
        </div>
      )}
      {err && <p className="text-sm text-red-400">{err}</p>}
      {list && !list.length && <p className="text-sm text-(--muted)">Nog niets geleerd.</p>}
      {topics.map((t) => (
        <section key={t} className="space-y-2">
          <h2 className="text-xs font-medium uppercase tracking-wide text-(--muted)">{t}</h2>
          <div className="rounded-xl border border-(--border) bg-(--input) divide-y divide-(--border) overflow-hidden">
            {shown.filter((l) => l.topic === t).map((l) => <LessonRow key={l.id} l={l} onRemove={() => void remove(l)} />)}
          </div>
        </section>
      ))}
    </div>
  );
}
