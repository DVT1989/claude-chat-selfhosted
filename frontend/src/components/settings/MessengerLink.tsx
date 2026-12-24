'use client';

import { useEffect, useState } from 'react';
import { Toggle } from '@/components/settings/SettingRow';
import { ConfirmInline } from '@/components/settings/ui';
import { Opt } from '@/components/settings/BotShared';
import { messenger, type MessengerStatus, type MessengerSettings } from '@/lib/api';

type Channel = 'telegram' | 'whatsapp';
const LABEL: Record<Channel, string> = { telegram: 'Telegram', whatsapp: 'WhatsApp' };
type BoolKey = Exclude<keyof MessengerSettings, 'recipientsPerHour'>;
const key = (kind: 'claude' | 'relay' | 'mirror', c: Channel) =>
  `${kind}${c === 'telegram' ? 'Telegram' : 'Whatsapp'}` as BoolKey;

/** Options for this channel together with the other one (Telegram and WhatsApp). */
/** `rows`: the same options as plain Opt rows (inside a card section) instead of their own card with a title. */
export default function MessengerLink({ channel, rows: asRows }: { channel: Channel; rows?: boolean }) {
  const other: Channel = channel === 'telegram' ? 'whatsapp' : 'telegram';
  const [st, setSt] = useState<MessengerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [perHour, setPerHour] = useState('');

  function apply(s: MessengerStatus) { setSt(s); setPerHour(String(s.settings.recipientsPerHour)); }
  useEffect(() => { messenger.status().then(apply).catch((e) => setError((e as Error).message)); }, []);

  async function save(patch: Partial<MessengerSettings>) {
    setBusy(true); setError('');
    try { apply(await messenger.save(patch)); }
    catch (e) { setError((e as Error).message); if (st) setPerHour(String(st.settings.recipientsPerHour)); }
    finally { setBusy(false); }
  }
  const toggle = (k: BoolKey, v: boolean) => save({ [k]: v });
  function savePerHour() {
    const n = Number(perHour.trim());
    if (!st || perHour.trim() === '' || n === st.settings.recipientsPerHour) { if (st) setPerHour(String(st.settings.recipientsPerHour)); return; }
    void save({ recipientsPerHour: n });
  }

  if (!st) return error ? <p className="text-xs text-(--bad) mt-4">{error}</p> : null;
  const otherState = st.channels.find((c) => c.channel === other);

  const rows: Array<{ k: BoolKey; title: string; hint?: string }> = [
    { k: key('claude', channel), title: `Claude mag berichten sturen via ${LABEL[channel]}`,
      hint: `Op jouw verzoek, alleen naar je eigen chat.` },
    { k: key('relay', channel), title: `Doorsturen vanuit ${LABEL[other]} toestaan`,
      hint: `Met /${channel} <tekst> in ${LABEL[other]} komt het bericht hier binnen.` },
    { k: key('mirror', channel), title: `${LABEL[other]}-gesprekken hier meelezen` },
    { k: 'syncActive', title: 'Eén actief gesprek voor beide kanalen',
      hint: '/resume en /nieuw gelden voor beide.' },
  ];
  if (channel === 'whatsapp') {
    rows.splice(1, 0, { k: 'contactsWhatsapp', title: 'Claude mag ook naar andere contacten sturen',
      hint: 'Op jouw verzoek, vanaf jouw account, naar elk nummer. Blijft aan tot je hem uitzet. Gelogd in audit log.' });
  }
  const disabled = (k: BoolKey) => busy || (k === 'contactsWhatsapp' && !st.settings.claudeWhatsapp);

  const claudeOn = st.settings.claudeWhatsapp;
  if (asRows) {
    return (
      <div className="tg-list"><div className="tg-list-in">
        {error && <p className="tg-hint" style={{ padding: 12, color: 'var(--bad)' }} role="alert">{error}</p>}
        {rows.map((r) => {
          const sensitive = r.k === 'contactsWhatsapp';
          const blocked = sensitive && !claudeOn;
          return (
            <Opt key={r.k} checked={st.settings[r.k]} disabled={disabled(r.k)} label={r.title}
              hint={blocked ? 'Eerst "Claude mag berichten sturen" aanzetten.' : r.hint}
              onChange={(v) => { if (sensitive && v && !confirm('Claude mag dan naar elk nummer sturen, vanaf jouw account. Zeker?')) return; void toggle(r.k, v); }} />
          );
        })}
        {channel === 'whatsapp' && st.settings.contactsWhatsapp && (
          <div className="tg-opt">
            <span><label className="tg-t block" htmlFor="ml-perhour">Verschillende ontvangers per uur</label><span className="tg-hint block">0 = onbeperkt. Telt alleen nieuwe ontvangers.</span></span>
            <input id="ml-perhour" type="number" min={0} max={10000} step={1} inputMode="numeric" disabled={busy} className="tg-input" style={{ width: 88, textAlign: 'right' }}
              value={perHour} onChange={(e) => setPerHour(e.target.value)} onBlur={savePerHour}
              onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
          </div>
        )}
      </div></div>
    );
  }
  return (
    <div className="pf pf-sec mt-6">
      <h2>Samen met {LABEL[other]}</h2>
      <div className="pf-card">
        <div className="pf-row">
          <span className="pf-t">
            <b>{LABEL[other]}</b>
            {(() => { const t = otherState?.ready ? 'verbonden' : (otherState?.reason ?? 'onbekend'); return /^(niet gekoppeld|verbonden)\.?$/i.test(t) ? null : <small>{t}</small>; })()}
          </span>
          <span className="pf-c"><span className={`pf-pill ${otherState?.ready ? 'ok' : ''}`}>{otherState?.ready ? 'Verbonden' : 'Niet gekoppeld'}</span></span>
        </div>
        {error && <div className="pf-row"><span className="pf-note bad" style={{ margin: 0, flex: 1 }} role="alert">{error}</span></div>}
        {rows.map((r, i) => {
          const sensitive = r.k === 'contactsWhatsapp';
          const on = st.settings[r.k];
          const off = disabled(r.k);
          const blocked = sensitive && !claudeOn;
          const label = r.title;
          return (
            <div key={r.k} className="pf-row pf-in" style={{ '--i': i, minHeight: r.hint ? 60 : 56, opacity: blocked ? 0.45 : 1 } as React.CSSProperties}>
              <span className="pf-t">
                <b>{r.title}</b>
                {(r.hint || blocked) && (
                  <small key={`${on}-${blocked}`} className="pf-fade" style={sensitive && on ? { color: 'var(--warn)' } : undefined}>
                    {blocked ? 'Eerst "Claude mag berichten sturen" aanzetten.' : r.hint}
                  </small>
                )}
              </span>
              <span className="pf-c">
                {sensitive && !on ? (
                  <ConfirmInline prompt="Zeker?" yes="Aanzetten" onConfirm={() => void toggle(r.k, true)}
                    trigger={(open) => <Toggle checked={false} label={label} disabled={off} onChange={() => open()} />} />
                ) : (
                  <Toggle checked={on} label={label} disabled={off} onChange={(v) => void toggle(r.k, v)} />
                )}
              </span>
            </div>
          );
        })}
        {channel === 'whatsapp' && st.settings.contactsWhatsapp && (
          <div className="pf-row pf-in">
            <span className="pf-t">
              <b>Verschillende ontvangers per uur</b>
              <small>0 = onbeperkt. Telt alleen nieuwe ontvangers.</small>
            </span>
            <span className="pf-c">
              <input type="number" min={0} max={10000} step={1} inputMode="numeric" disabled={busy} aria-label="Verschillende ontvangers per uur"
                className="pf-field text-right" style={{ width: 88 }}
                value={perHour} onChange={(e) => setPerHour(e.target.value)} onBlur={savePerHour}
                onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
