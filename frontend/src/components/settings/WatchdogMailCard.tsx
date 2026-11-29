'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { googleMailApi, type GoogleMailStatus } from '@/lib/api';
import { useAuthStore } from '@/lib/store';

const btn = 'text-sm px-3 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--input)] hover:bg-[var(--border)] text-[var(--text)] transition-colors disabled:opacity-50';

function useStatus(enabled: boolean) {
  const [s, setS] = useState<GoogleMailStatus | null>(null);
  const load = useCallback(() => { googleMailApi.status().then(setS).catch(() => setS(null)); }, []);
  useEffect(() => { if (enabled) load(); }, [enabled, load]);
  return { s, load };
}

/** Admin-only banner (settings layout): the watchdog's Gmail link was revoked or expired (invalid_grant). */
export function WatchdogMailBanner() {
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const { s } = useStatus(isAdmin);
  if (!isAdmin || !s?.invalid) return null;
  return (
    <div role="alert" className="mx-4 md:mx-10 mt-3 px-4 py-2.5 rounded-xl border border-(--border) bg-(--surface) text-[13px] text-(--text) flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="flex-1 min-w-0">De Gmail-koppeling voor watchdog-mail is verlopen of ingetrokken. Er gaan geen storingsmails uit.</span>
      <Link href="/settings/beheer" className="font-semibold underline underline-offset-2">Opnieuw koppelen</Link>
    </div>
  );
}

/** Settings > Beheer: link the Gmail account the watchdog sends alert mail from, and start a test mail. */
export default function WatchdogMailCard() {
  const { s, load } = useStatus(true);
  const [busy, setBusy] = useState<'login' | 'test' | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const g = p.get('gmail');
    if (g) {
      setNote({ ok: g === 'ok', text: p.get('msg') || (g === 'ok' ? 'Gekoppeld' : 'Koppelen mislukt') });
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  const link = async () => {
    setBusy('login'); setNote(null);
    try { window.location.href = (await googleMailApi.login()).url; }
    catch (e) { setNote({ ok: false, text: (e as Error).message }); setBusy(null); }
  };
  const test = async () => {
    setBusy('test'); setNote(null);
    try { const r = await googleMailApi.test(); setNote({ ok: r.sent, text: r.message }); }
    catch (e) { setNote({ ok: false, text: (e as Error).message }); }
    setBusy(null); load();
  };

  const state = !s ? 'Status laden…'
    : !s.clientConfigured ? 'GOOGLE_MAIL_CLIENT_ID en GOOGLE_MAIL_CLIENT_SECRET ontbreken in .env'
    : s.invalid ? 'Koppeling verlopen of ingetrokken'
    : s.connected ? 'Gekoppeld' : 'Niet gekoppeld, er gaat geen watchdog-mail uit';

  return (
    <section className="admin-card wa-row-in flex-col items-stretch gap-3 mt-3" style={{ '--i': 3 } as React.CSSProperties}>
      <div>
        <h2 className="text-[15px] font-semibold text-(--text)">Watchdog-mail (Gmail)</h2>
        <p className="text-[13px] text-(--muted) mt-0.5 leading-snug">Het Google-account waarmee de watchdog storingsmail verstuurt. Alleen de toestemming om e-mail te sturen.</p>
        <p className="text-[13px] text-(--text) mt-1.5">{state}{s && !s.hasRecipient ? ' · WATCHDOG_MAIL_TO ontbreekt' : ''}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button className={btn} disabled={busy !== null || !s?.clientConfigured} onClick={link}>
          {busy === 'login' ? 'Bezig…' : s?.connected ? 'Opnieuw koppelen' : 'Koppelen'}
        </button>
        <button className={btn} disabled={busy !== null || !s?.connected || s.invalid} onClick={test}>
          {busy === 'test' ? 'Versturen…' : 'Testmail versturen'}
        </button>
      </div>
      {note && <p role="status" className={`text-[13px] ${note.ok ? 'text-(--text)' : 'text-red-500'}`}>{note.text}</p>}
    </section>
  );
}
