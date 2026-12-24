'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from '@/lib/i18n';
import { useChatStore } from '@/lib/store';
import EmptyState from '@/components/ui/EmptyState';
import { NavIcons } from '@/components/navItems';

type Item = { id: string; date: string; title: string; text: string; unread: boolean };

const fmt = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' });

export default function WhatsNewPage() {
  const tnav = useTranslations('nav');
  const setReleaseUnread = useChatStore((s) => s.setReleaseUnread);
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [seen, setSeen] = useState(false);

  useEffect(() => {
    let timer: number | undefined;
    (async () => {
      try {
        const res = await fetch('/api/release-notes', { credentials: 'include' });
        const data = await res.json() as { items?: Item[]; error?: string };
        if (!res.ok) throw new Error(data.error ?? 'Fout bij laden');
        setItems(data.items ?? []);
        // opening the page = read: the dots in the items fade out a moment later, the menu dot goes at once
        if ((data.items ?? []).some((i) => i.unread)) {
          await fetch('/api/release-notes/read', { method: 'POST', credentials: 'include' });
          setReleaseUnread(0);
          timer = window.setTimeout(() => setSeen(true), 1200);
        }
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    })();
    return () => window.clearTimeout(timer);
  }, [setReleaseUnread]);

  const days = items.reduce<{ date: string; items: Item[] }[]>((acc, i) => {
    const last = acc[acc.length - 1];
    if (last && last.date === i.date) last.items.push(i); else acc.push({ date: i.date, items: [i] });
    return acc;
  }, []);
  let n = 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-[var(--text)]">{tnav('whatsNew')}</h1>
        <p className="text-sm text-[var(--muted)] mt-1">Nieuwe functies en zichtbare wijzigingen, nieuwste bovenaan.</p>
      </div>
      {error && <p className="text-sm text-red-400">{error}</p>}
      {loading ? <p className="text-sm text-[var(--muted)]">Laden…</p>
        : days.length === 0 ? <EmptyState icon={NavIcons.gift('w-6 h-6')} title="Nog geen nieuws" />
        : days.map((d) => (
          <section key={d.date} className="space-y-2">
            <h2 className="text-sm font-semibold text-[var(--text)]">{fmt(d.date)}</h2>
            <ul className="space-y-2">
              {d.items.map((i) => (
                <li key={i.id} className="rn-item rounded-card border border-[var(--border)] px-4 py-3" style={{ '--i': Math.min(n++, 10) } as React.CSSProperties}>
                  <p className="text-sm font-medium text-[var(--text)]">
                    {i.unread && <span className="rn-new" data-gone={seen} aria-hidden />}
                    {i.title}
                    {i.unread && !seen && <span className="sr-only"> (nieuw)</span>}
                  </p>
                  <p className="mt-1 text-sm text-[var(--muted)] leading-relaxed">{i.text}</p>
                </li>
              ))}
            </ul>
          </section>
        ))}
    </div>
  );
}
