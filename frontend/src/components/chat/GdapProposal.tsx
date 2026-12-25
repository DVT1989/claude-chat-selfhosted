'use client';

import { useEffect, useState } from 'react';

type Proposal = { id: string; summary: string; customer: string; details: string[]; status: 'pending' | 'running' | 'done' | 'failed' | 'rejected' | 'expired'; result: string | null };
type Decision = { status: 'done' | 'failed' | 'rejected'; result: string; secret?: { label: string; value: string } };

async function call<T>(path: string, method = 'GET'): Promise<T> {
  const res = await fetch(`/api/gdap${path}`, { method, credentials: 'include', headers: { 'Content-Type': 'application/json' } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String((j as { error?: string }).error ?? `HTTP ${res.status}`));
  return j as T;
}
const LABEL: Record<string, string> = { done: 'Uitgevoerd', failed: 'Mislukt', rejected: 'Afgewezen', expired: 'Verlopen', running: 'Bezig' };

/** Kaart voor een helpdeskvoorstel in de chat (```gdap-voorstel). Goedkeuren voert uit; een tijdelijk wachtwoord staat alleen hier, eenmalig. */
export default function GdapProposal({ src }: { src: string }) {
  let id = '';
  try { id = String((JSON.parse(src) as { id?: string }).id ?? ''); } catch { /* still streaming */ }
  const [p, setP] = useState<Proposal | null>(null);
  const [busy, setBusy] = useState<'' | 'approve' | 'reject'>('');
  const [err, setErr] = useState('');
  const [secret, setSecret] = useState<Decision['secret'] | null>(null);
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!id) return;
    let stop = false;
    const load = () => call<Proposal>(`/proposals/${id}`).then((r) => { if (!stop) setP(r); }).catch((e) => { if (!stop) setErr((e as Error).message); });
    void load();
    // goedgekeurd via Telegram: kaart ververst zichzelf zolang hij wacht
    const t = setInterval(() => { if (!document.hidden) void load(); }, 6000);
    return () => { stop = true; clearInterval(t); };
  }, [id]);

  async function decide(kind: 'approve' | 'reject') {
    setBusy(kind); setErr('');
    try {
      const d = await call<Decision>(`/proposals/${id}/${kind}`, 'POST');
      setSecret(d.secret ?? null);
      setP((x) => (x ? { ...x, status: d.status, result: d.result } : x));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(''); }
  }

  if (!id) return null;
  if (!p) return <div className="kz-card"><div className="kz-head"><div className="kz-note">{err || 'Voorstel laden...'}</div></div></div>;
  const open = p.status === 'pending';
  return (
    <div className={`kz-card kz-in${open ? '' : ' kz-locked'}`}>
      <div className="kz-head">
        <div className="kz-title">{p.summary}</div>
        <div className="kz-note">{p.customer}</div>
      </div>
      {p.details.length > 0 && (
        <ul className="px-[14px] pb-3 m-0 list-disc list-inside text-[13px] text-(--muted) leading-snug">
          {p.details.map((d, i) => <li key={i} className="[overflow-wrap:anywhere]">{d}</li>)}
        </ul>
      )}
      {open || busy ? (
        <div className="kz-foot">
          <button type="button" className="kz-send" disabled={!!busy} onClick={() => void decide('approve')}>{busy === 'approve' ? 'Bezig...' : 'Goedkeuren'}</button>
          <button type="button" className="kz-link" disabled={!!busy} onClick={() => void decide('reject')}>Afwijzen</button>
        </div>
      ) : (
        <div className="kz-foot flex-col items-start">
          <div className="text-[13px] text-(--text) [overflow-wrap:anywhere]">{LABEL[p.status] ?? p.status}{p.result ? `: ${p.result}` : ''}</div>
          {secret && (
            <div className="flex flex-wrap items-center gap-2 kz-in">
              <span className="text-[13px] text-(--muted)">{secret.label}:</span>
              <code className="text-[14px] px-2 py-1 rounded-lg bg-(--input) select-all">{shown ? secret.value : '•'.repeat(16)}</code>
              <button type="button" className="kz-link" onClick={() => setShown((v) => !v)}>{shown ? 'Verberg' : 'Toon'}</button>
              <button type="button" className="kz-link" onClick={() => { void navigator.clipboard?.writeText(secret.value); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? 'Gekopieerd' : 'Kopieer'}</button>
              <span className="basis-full text-[12.5px] text-(--muted)">Dit wachtwoord zie je maar één keer; de gebruiker moet het bij de eerste login wijzigen.</span>
            </div>
          )}
        </div>
      )}
      {err && <div className="px-[14px] pb-3 text-[13px] text-(--danger,#e5484d)">{err}</div>}
    </div>
  );
}
