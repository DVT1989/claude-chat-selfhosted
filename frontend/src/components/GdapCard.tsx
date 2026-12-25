'use client';

import { useEffect, useRef, useState } from 'react';

type Login = { userCode: string; verificationUri: string; expiresAt: string };

async function call<T>(method: 'GET' | 'POST'): Promise<T> {
  const res = await fetch('/api/gdap/login', { method, credentials: 'include', headers: { 'Content-Type': 'application/json' } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String((j as { error?: string }).error ?? `HTTP ${res.status}`));
  return j as T;
}

/** Koppelingen: tegel 'GDAP Helpdesk'. Inloggen met je Example-account via een apparaatcode; het token blijft versleuteld in de backend. */
export default function GdapCard({ connected, onChanged }: { connected: boolean; onChanged: () => void }) {
  const [login, setLogin] = useState<Login | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [ok, setOk] = useState('');
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  async function start() {
    setBusy(true); setErr(''); setOk('');
    try {
      const l = await call<Login>('POST');
      setLogin(l);
      window.open(l.verificationUri, '_blank', 'noopener');
      if (timer.current) clearInterval(timer.current);
      timer.current = setInterval(async () => {
        try {
          const s = await call<{ status: string; message: string | null; account: string | null }>('GET');
          if (s.status === 'done') { clearInterval(timer.current!); setLogin(null); setOk(`Ingelogd als ${s.account}`); onChanged(); }
          else if (s.status === 'error') { clearInterval(timer.current!); setLogin(null); setErr(s.message || 'Inloggen mislukt'); }
        } catch { /* backend herstart: volgende ronde */ }
      }, 4000);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-(--muted)">
        Voor helpdeskwerk in klanttenants (GDAP). Claude kan lezen en voorstellen doen; elke wijziging voer jij zelf uit met Goedkeuren. Verwijderen, beheerdersrollen en tenantinstellingen zijn geblokkeerd.
      </p>
      {login && (
        <div className="kz-in rounded-xl border border-(--border) p-3 text-sm flex flex-col gap-1">
          <span>Ga naar <a className="text-(--accent-text) underline underline-offset-2" href={login.verificationUri} target="_blank" rel="noopener noreferrer">{login.verificationUri}</a> en voer deze code in:</span>
          <code className="text-lg font-semibold tracking-wider select-all">{login.userCode}</code>
          <span className="text-xs text-(--muted)">Wacht tot hier &quot;Ingelogd&quot; verschijnt.</span>
        </div>
      )}
      <div className="flex items-center gap-3">
        <button type="button" className="kz-send" disabled={busy || !!login} onClick={() => void start()}>{connected ? 'Opnieuw inloggen' : 'Inloggen met Microsoft'}</button>
      </div>
      {ok && <p className="text-xs text-(--accent-text)">{ok}</p>}
      {err && <p className="text-xs text-(--danger,#e5484d)">{err}</p>}
    </div>
  );
}
