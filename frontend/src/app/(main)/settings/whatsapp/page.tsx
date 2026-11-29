'use client';

import { useEffect, useState } from 'react';
import { whatsapp, type WhatsAppStatus } from '@/lib/api';
import MessengerLink from '@/components/settings/MessengerLink';
import { ConfirmInline, PfHead } from '@/components/settings/ui';
import { Toggle } from '@/components/settings/SettingRow';


export default function WhatsAppSettingsPage() {
  const [st, setSt] = useState<WhatsAppStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function load() {
    try { setSt(await whatsapp.status()); } catch (e) { setError((e as Error).message); }
  }
  useEffect(() => { void load(); }, []);

  // While waiting for the QR / the scan, refresh so the code and "gekoppeld" appear by themselves
  const waiting = !!st?.enabled && (!st.linked || st.status === 'connecting');
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => { void load(); }, 2000);
    return () => clearInterval(t);
  }, [waiting]);

  async function run(action: () => Promise<WhatsAppStatus>, ok: string) {
    setBusy(true); setError(''); setNotice('');
    try { setSt(await action()); if (ok) setNotice(ok); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  const statusText = !st ? ''
    : st.linked ? `Gekoppeld aan ${st.name ? `${st.name} (${st.phone})` : st.phone}${st.enabled ? '' : ', uitgeschakeld'}.`
    : st.qr ? 'Scan de QR-code met WhatsApp op je telefoon.'
    : st.enabled ? 'QR-code wordt opgehaald…'
    : 'Niet gekoppeld.';

  const ok = !!st && st.linked && st.enabled && st.status === 'ok';
  return (
    <div className="pf w-full">
      <PfHead title="WhatsApp" desc="Bericht aan jezelf sturen; Claude antwoordt in die chat." />

      {notice && <div className="pf-note ok" role="status">{notice}</div>}
      {error && <div className="pf-note bad" role="alert">{error}</div>}

      {st && (
        <div className="pf-card pf-in" style={{ marginBottom: 24 }}>
          <div className="pf-row">
            <span className={`w-2 h-2 rounded-full shrink-0${ok ? ' pf-live' : ''}`}
              style={{ background: ok ? 'var(--ok)' : st.linked ? 'var(--warn)' : 'var(--muted)' }} aria-hidden />
            <span className="pf-t">
              <b>{st.linked ? (st.name ? `${st.name} · ${st.phone}` : st.phone ?? 'WhatsApp') : 'Niet gekoppeld'}</b>
              {(st.statusMessage && st.status !== 'ok') ? (
                <small style={st.status === 'error' || st.status === 'loggedout' ? { color: 'var(--bad)' } : undefined}>{st.statusMessage}</small>
              ) : st.linked ? (
                <small className="tabular-nums">{st.contacts.total} contacten{st.enabled ? '' : ' · uitgeschakeld'}</small>
              ) : st.linked || st.qr || st.enabled ? <small>{statusText}</small> : null}
            </span>
            {st.linked && (
              <span className="pf-c">
                <Toggle checked={st.enabled} disabled={busy} label="WhatsApp aan"
                  onChange={(v) => void run(() => whatsapp.save({ enabled: v }), v ? 'WhatsApp aangezet.' : 'WhatsApp uitgezet.')} />
              </span>
            )}
            {!st.linked && !st.qr && (
              <span className="pf-c">
                <button className="pf-btn pri wa-go" disabled={busy || (st.enabled && st.status === 'connecting')}
                  onClick={() => void run(() => whatsapp.save({ enabled: true }), '')}>
                  {st.status === 'qr_expired' || st.status === 'loggedout' ? 'Nieuwe QR-code' : 'Koppel WhatsApp'}
                </button>
              </span>
            )}
          </div>

          {st.linked && (
            <div className="pf-row" style={{ minHeight: 0, gap: 8, flexWrap: 'wrap' }}>
              <button className="pf-btn" disabled={busy || !st.enabled || st.status !== 'ok'}
                onClick={() => void run(() => whatsapp.syncContacts(), 'Contacten gesynchroniseerd.')}>
                Synchroniseren
              </button>
              <ConfirmInline prompt="Zeker? Het apparaat verdwijnt ook uit je telefoon" yes="Ontkoppelen"
                onConfirm={() => void run(() => whatsapp.unlink(), 'Ontkoppeld.')}
                trigger={(open) => <button className="pf-btn link bad" disabled={busy} onClick={open}>Ontkoppelen</button>} />
            </div>
          )}

          {!st.linked && st.qr && (
            <div className="pf-row pf-stack pf-fade">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={st.qr} alt="WhatsApp QR-code" width={256} height={256} className="w-64 h-64 rounded-lg bg-white p-2 max-w-full" />
              <small style={{ color: 'var(--muted)', fontSize: 13 }}>WhatsApp → Gekoppelde apparaten → Apparaat koppelen.</small>
              <div><button className="pf-btn" disabled={busy} onClick={() => void run(() => whatsapp.save({ enabled: false }), '')}>Annuleren</button></div>
            </div>
          )}
        </div>
      )}

      <MessengerLink channel="whatsapp" />
    </div>
  );
}
