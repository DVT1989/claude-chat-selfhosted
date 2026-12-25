'use client';
// 2026-12-18 — gemaakt door Claude (Opus 5.5) in opdracht van Sam de Vries, eigenaar: Sam de Vries.
// "Inloggen met 365" per gesprek (NAS-variant): een ```m365login-blok wordt een kaart; Inloggen toont een apparaatcode
// voor microsoft.com/devicelogin en de kaart volgt tot de login klaar is. Hergebruikt de kz-kaartstijl.

import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ChoiceCtx } from './ChoiceList';
import { m365SessionApi } from '@/lib/api';

type State = 'laden' | 'wacht' | 'bezig' | 'ingelogd' | 'fout';
type Who = { upn: string; tenant: string };
type Code = { code: string; url: string; expiresAt: string };

/** Optional `tenant:` line (domain or tenant id, e.g. a GDAP customer). Same pattern as the backend (services/m365Tenant.ts); invalid = error on the card. */
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
function tenantOf(src: string): { tenant: string | null; bad: boolean } {
  const m = /^\s*tenant\s*:\s*(.*?)\s*$/im.exec(src);
  const t = (m?.[1] ?? '').toLowerCase();
  if (!t || t === 'organizations') return { tenant: null, bad: false };
  return GUID_RE.test(t) || DOMAIN_RE.test(t) ? { tenant: t, bad: false } : { tenant: null, bad: true };
}

function titleOf(src: string): string {
  const m = /^\s*titel\s*:\s*(.+?)\s*$/im.exec(src);
  return m ? m[1].slice(0, 120) : 'Inloggen met Microsoft 365';
}

export default function M365LoginCard({ src }: { src: string }) {
  const ctx = useContext(ChoiceCtx);
  const convId = ctx?.messages[0]?.conversation_id;
  const title = useMemo(() => titleOf(src), [src]);
  const [state, setState] = useState<State>('laden');
  const [who, setWho] = useState<Who | null>(null);
  const { tenant, bad: badTenant } = useMemo(() => tenantOf(src), [src]);
  const [code, setCode] = useState<Code | null>(null);
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState('');
  const poll = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPoll = () => { if (poll.current) { clearInterval(poll.current); poll.current = null; } };
  useEffect(() => () => stopPoll(), []);

  // the backend tells Claude when the login succeeded (wakeConversation, auto 'login'), also with this tab closed
  function startPoll() {
    stopPoll();
    poll.current = setInterval(async () => {
      try {
        const r = await m365SessionApi.status(convId!);
        if (r.connected) {
          stopPoll();
          const next = { upn: r.upn ?? '', tenant: r.tenantName || r.tenantId || '' };
          setWho(next); setCode(null); setState('ingelogd');
        } else if (!r.pending || r.pending.status === 'error') {
          stopPoll(); setCode(null);
          setErr(r.pending?.message || 'De code is verlopen. Probeer het opnieuw.'); setState('fout');
        }
      } catch { /* try again on the next tick */ }
    }, 2000);
  }

  useEffect(() => {
    if (!convId) return;
    let stop = false;
    m365SessionApi.status(convId).then((r) => {
      if (stop) return;
      if (r.connected) { setWho({ upn: r.upn ?? '', tenant: r.tenantName || r.tenantId || '' }); setState('ingelogd'); }
      else if (r.pending?.status === 'pending') { setCode({ code: r.pending.code, url: r.pending.url, expiresAt: r.pending.expiresAt }); setState('bezig'); startPoll(); }
      else setState('wacht');
    }).catch(() => { if (!stop) setState('wacht'); });
    return () => { stop = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId]);

  if (!convId || state === 'laden') {
    return <div className="kz-card" aria-busy="true"><div className="kz-head"><div className="kz-title">{title}</div></div></div>;
  }

  async function login() {
    setErr(''); setCopied(false);
    if (badTenant) { setErr('Ongeldige tenant in het blok: gebruik een domein of tenant-id.'); setState('fout'); return; }
    setState('bezig');
    try {
      const c = await m365SessionApi.start(convId!, tenant);
      setCode(c);
      startPoll();
    } catch (e) { setErr((e as Error).message); setState('fout'); }
  }

  async function copy() {
    if (!code) return;
    try { await navigator.clipboard.writeText(code.code); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* ignore */ }
  }
  function cancel() { stopPoll(); setCode(null); setState('wacht'); }
  async function logout() {
    try { await m365SessionApi.logout(convId!); setWho(null); setState('wacht'); } catch (e) { setErr((e as Error).message); }
  }

  const done = state === 'ingelogd';
  const mins = code ? Math.max(1, Math.round((Date.parse(code.expiresAt) - Date.now()) / 60000)) : 0;
  return (
    <div className={`kz-card kz-m365 kz-in${done ? ' kz-locked' : ''}`}>
      <div className="kz-head">
        <div className="kz-title">{title}</div>
        {done && who ? <div className="kz-note">Ingelogd als {who.upn} ({who.tenant})</div> : null}
        {!done && code ? <div className="kz-note">Open de link, vul de code in en log in met je Microsoft-account. Geldig nog ongeveer {mins} min.</div> : null}
      </div>
      {done ? (
        <div className="px-[14px] pb-3 flex justify-end">
          <button type="button" className="kz-link" onClick={logout}>Afmelden</button>
        </div>
      ) : code ? (
        <div className="px-[14px] pb-3 flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={copy} title="Kopieer de code"
              className="font-mono text-[20px] font-semibold tracking-[0.12em] px-3 py-1.5 rounded-[10px] border border-(--border) bg-(--surface-2,transparent) text-(--text)">
              {code.code}
            </button>
            <span className="text-[13px] text-(--muted)">{copied ? 'Gekopieerd' : 'Klik om te kopiëren'}</span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <a className="kz-send inline-flex items-center gap-2 no-underline" href={code.url} target="_blank" rel="noreferrer">
              <span className="w-4 h-4 shrink-0 rounded-full border-2 border-white/30 border-t-white animate-spin" aria-hidden />
              Open {code.url.replace(/^https?:\/\//, '')}
            </a>
            <button type="button" className="kz-link" onClick={cancel}>Annuleren</button>
          </div>
        </div>
      ) : (
        <div className="px-[14px] pb-3 flex flex-wrap items-center gap-3">
          <button type="button" className="kz-send" onClick={login} disabled={state === 'bezig'} aria-busy={state === 'bezig' ? 'true' : undefined}>
            {state === 'bezig' && <span className="w-4 h-4 shrink-0 rounded-full border-2 border-white/30 border-t-white animate-spin" aria-hidden />}
            {state === 'bezig' ? 'Code ophalen...' : 'Inloggen met Microsoft'}
          </button>
        </div>
      )}
      {err && <div className="kz-m365-err" role="alert">{err}</div>}
    </div>
  );
}
