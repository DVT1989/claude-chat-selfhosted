'use client';

import { useCallback, useEffect, useState } from 'react';
import { whatsapp, telegramBots, type WaNumber, type WaOverview, type WaLogRow, type WaChatter, type AgentBotOverview } from '@/lib/api';
import MessengerLink from '@/components/settings/MessengerLink';
import EmptyState from '@/components/ui/EmptyState';
import { NavIcons } from '@/components/navItems';
import { AgentPicker, Chevron, ChatterRow, ChoiceSheet, LinkRow, Opt, Request, initials, sec, when, type Decision, type SharedChatter } from '@/components/settings/BotShared';

const input = 'tg-input';
const primary = 'tg-btn p';
const secondary = 'tg-btn s';

type Act = (fn: () => Promise<WaOverview>, ok?: string) => Promise<boolean>;

const STATUS: Record<string, string> = { ok: 'Actief', connecting: 'Verbinden…', qr: 'Wacht op scan', qr_expired: 'QR verlopen', loggedout: 'Uitgelogd', error: 'Fout', off: 'Uit' };

export default function WhatsAppSettingsPage() {
  const [data, setData] = useState<WaOverview | null>(null);
  const [tg, setTg] = useState<AgentBotOverview | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [help, setHelp] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try { setData(await whatsapp.list()); } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); void telegramBots.list().then(setTg).catch(() => undefined); }, [load]);

  // refresh while a QR code or a scan is pending, and slowly otherwise (counters, queue)
  const waiting = !!data?.numbers.some((n) => n.enabled && (!n.linked || n.status === 'connecting'));
  useEffect(() => {
    const t = setInterval(() => { if (!document.hidden) void load(); }, waiting ? 2000 : 8000);
    return () => clearInterval(t);
  }, [load, waiting]);

  const act: Act = async (fn, ok) => {
    setBusy(true); setError(''); setNotice('');
    try { setData(await fn()); if (ok) setNotice(ok); return true; }
    catch (e) { setError((e as Error).message); return false; }
    finally { setBusy(false); }
  };

  const own = data?.numbers.filter((n) => n.ownEnabled) ?? [];
  const sentToday = own.reduce((a, n) => a + n.sentToday, 0);
  const limit = own.reduce((a, n) => a + n.dailyLimit, 0);

  return (
    <div className="w-full">
    <section aria-labelledby="wanr-title">
      <div className="flex items-center justify-between gap-3 mb-3">
        <h1 id="wanr-title" className="text-xl font-semibold text-(--text)">WhatsApp-nummers</h1>
        {!adding && <button type="button" className={primary} onClick={() => setAdding(true)}>Nummer toevoegen</button>}
      </div>
      <p className="text-[13px] leading-snug text-(--muted) mb-2">
        Koppel een WhatsApp-nummer aan Claude of aan een agent.
        <button type="button" className="ml-1.5 text-(--accent-text) underline-offset-2 hover:underline" aria-expanded={help} aria-controls="wa-help" onClick={() => setHelp((h) => !h)}>Hoe werkt het</button>
      </p>
      <div id="wa-help" className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none ${help ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`} aria-hidden={!help}>
      <div className="overflow-hidden min-h-0">
      <p className="text-xs text-(--muted) mb-4">
        Elk nummer koppel je met een eigen QR-code (WhatsApp, Gekoppelde apparaten, Apparaat koppelen). In je eigen chat antwoordt Claude; met Eigen nummer antwoordt Claude of een agent namens jou aan je contacten, binnen de vangrails die je zelf instelt. Eigen nummer staat standaard uit en heeft een noodstop.
      </p>
      </div>
      </div>

      {notice && <div className="mb-3 bg-green-500/10 border border-green-500/30 rounded-lg px-4 py-3 text-green-400 text-sm" role="status">{notice}</div>}
      {error && <div className="mb-3 bg-red-500/10 border border-red-500/30 rounded-lg px-4 py-3 text-red-400 text-sm" role="alert">{error}</div>}

      {data?.anyOwn && (
        <div className="wa-banner" role="status">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4M12 17h.01" /></svg>
          <span className="wa-bt"><b>Eigen nummer actief</b> op {own.length} nummer{own.length === 1 ? '' : 's'}. Verstuurd vandaag: {sentToday} van {limit}.</span>
          <button type="button" className="tg-btn w sm" disabled={busy} onClick={() => void act(() => whatsapp.ownOffAll(), 'Eigen nummer staat overal uit; wachtrij geleegd.')}>Alles uit</button>
        </div>
      )}

      {adding && (
        <form className="user-edit bg-(--input) border border-(--border) rounded-card p-4 mb-3 space-y-3"
          onSubmit={(e) => { e.preventDefault(); void act(() => whatsapp.add(newName.trim())).then((ok) => { if (ok) { setAdding(false); setNewName(''); } }); }}>
          <div>
            <label className="block text-xs text-(--muted) mb-1" htmlFor="wa-new">Naam (zie je terug bij de gesprekken)</label>
            <input id="wa-new" className={input} autoFocus maxLength={40} placeholder="Bijvoorbeeld Winkel" value={newName} onChange={(e) => setNewName(e.target.value)} />
          </div>
          <div className="tg-btns cols">
            <button type="submit" className={primary} disabled={busy || !newName.trim()}>Toevoegen</button>
            <button type="button" className={secondary} onClick={() => setAdding(false)}>Annuleren</button>
          </div>
        </form>
      )}

      <div className="space-y-3">
        {data?.numbers.map((n, i) => (
          <NumberCard key={n.id} n={n} index={i} open={open === n.id} busy={busy} agents={tg?.agents ?? []} bots={tg?.bots ?? []}
            onToggle={() => setOpen(open === n.id ? null : n.id)} act={act} />
        ))}
        {data && !data.numbers.length && !adding && (
          <EmptyState icon={NavIcons.whatsapp('w-6 h-6')} title="Nog geen nummers" text="Voeg een nummer toe en scan de QR-code." />
        )}
      </div>
    </section>
    </div>
  );
}

function NumberCard({ n, index, open, busy, agents, bots, onToggle, act }: {
  n: WaNumber; index: number; open: boolean; busy: boolean; agents: AgentBotOverview['agents']; bots: AgentBotOverview['bots'];
  onToggle: () => void; act: Act;
}) {
  const [name, setName] = useState(n.name);
  const [prompt, setPrompt] = useState(n.ownPrompt);
  const [limit, setLimit] = useState(String(n.dailyLimit));
  const [addC, setAddC] = useState('');
  const [groups, setGroups] = useState<{ jid: string; name: string }[] | null>(null);
  const [log, setLog] = useState<WaLogRow[] | null>(null);
  const [logAll, setLogAll] = useState(false);
  const [chatters, setChatters] = useState<WaChatter[]>([]);
  const [sheet, setSheet] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState('');
  const [menu, setMenu] = useState<string | null>(null);
  const [restOpen, setRestOpen] = useState(false);

  // drafts follow the server when it changes elsewhere
  useEffect(() => { setName(n.name); }, [n.name]);
  useEffect(() => { setPrompt(n.ownPrompt); }, [n.ownPrompt]);
  useEffect(() => { setLimit(String(n.dailyLimit)); }, [n.dailyLimit]);

  const isOwn = n.mode === 'own';
  const dirty = name.trim() !== n.name || prompt !== n.ownPrompt || limit !== String(n.dailyLimit);
  const statusLabel = !n.enabled ? 'Uit' : n.linked ? (STATUS[n.status] ?? n.status) : (n.qr ? 'Wacht op scan' : 'Niet gekoppeld');
  const dotCls = n.status === 'ok' && n.enabled ? '' : n.status === 'error' || n.status === 'loggedout' ? 'is-err' : 'is-off';
  const agentName = agents.find((a) => a.id === n.agentId)?.name ?? 'Claude zelf';
  const botName = bots.find((b) => b.id === n.telegramBotId)?.name;

  // requests show on the closed card too, so chatters load regardless of open; the log only while open
  const reload = useCallback(async () => {
    try {
      if (open && n.linked) setLog((await whatsapp.log(n.id)).log);
      setChatters((await whatsapp.chatters(n.id)).chatters);
    } catch { /* ignore */ }
  }, [open, n.id, n.linked]);
  useEffect(() => { void reload(); }, [reload, n.sentToday, n.queued]);
  useEffect(() => {
    const t = setInterval(() => { if (!document.hidden) void reload(); }, 8000);
    return () => clearInterval(t);
  }, [reload]);
  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => { if (!(e.target as Element).closest?.('[data-tg-menu]')) setMenu(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setMenu(null); document.getElementById(`tgm-${menu}`)?.focus(); } };
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key); };
  }, [menu]);
  useEffect(() => {
    if (!open || !n.groupsEnabled || groups) return;
    void whatsapp.groups(n.id).then((g) => setGroups(g.groups)).catch(() => setGroups([]));
  }, [open, n.groupsEnabled, n.id, groups]);

  const patch = (b: Parameters<typeof whatsapp.update>[1], ok?: string) => act(() => whatsapp.update(n.id, b), ok);
  const channelValue = n.notifyChannel ?? '';
  const toShared = (c: WaChatter): SharedChatter => ({ id: c.id, name: c.name ?? c.jid.split('@')[0], status: c.status, requestedAt: c.requested_at, decidedAt: c.decided_at });
  const pending = chatters.filter((c) => c.status === 'pending').map(toShared);
  const approved = chatters.filter((c) => c.status === 'approved').map(toShared);
  const rest = chatters.filter((c) => c.status === 'denied' || c.status === 'revoked').map(toShared);
  const decide = (id: string) => (a: Decision) => void whatsapp.decide(n.id, id, a).then(reload);
  const shown = logAll ? log : log?.slice(0, 5);

  function addContact() {
    const v = addC.trim();
    if (!v || n.contactList.includes(v)) { setAddC(''); return; }
    setAddC('');
    void patch({ contactList: [...n.contactList, v] });
  }

  const guardRow = { padding: 12 } as const;
  return (
    <div className="wa-row-in bg-(--input) border border-(--border) rounded-card" style={{ ['--i' as string]: index }}>
      <button type="button" onClick={onToggle} aria-expanded={open} className="tg-head">
        <span className="tg-avw">
          <span className="tg-ava" aria-hidden>{initials(n.name)}</span>
          <span className={`tg-dot ${dotCls}`} aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="tg-title block truncate">{n.name}</span>
          <span className="tg-sub block truncate">{n.phone ? `+${n.phone.replace(/^\+/, '')} · ` : ''}{statusLabel}</span>
          <span className="tg-sub block truncate" style={{ marginTop: 0 }}>{isOwn ? agentName : 'Claude zelf'}{n.ownEnabled && <span className="text-(--warn)"> · Eigen nummer aan</span>}</span>
        </span>
        {pending.length > 0 && <span className="shrink-0 text-xs font-semibold px-2.5 py-0.5 rounded-full bg-(--accent-strong) text-white">{pending.length} nieuw</span>}
        <span className={`text-(--muted) shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}><Chevron /></span>
      </button>

      {/* pending requests stay visible without opening the card */}
      {!open && pending.length > 0 && (
        <div className="px-4 pb-4">
          <div className="tg-list is-new">{pending.map((c) => <Request key={c.id} c={c} busy={busy} what="wil een antwoord" onDecide={decide(c.id)} />)}</div>
        </div>
      )}

      <div className={`grid transition-[grid-template-rows] duration-300 ease-out ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
        <div className="overflow-hidden">
          <div className="tg-body" data-open={open ? '1' : '0'}>
            {((n.statusMessage && n.status !== 'ok') || err) && (
              <div className="pt-4 space-y-1">
                {n.statusMessage && n.status !== 'ok' && <p className="text-xs text-(--bad)">{n.statusMessage}</p>}
                {err && <p className="text-xs text-(--bad)">{err}</p>}
              </div>
            )}

            <section className="tg-sec" style={sec(0)}>
              <div className="tg-sec-h">Identiteit</div>
              <label className="tg-label" htmlFor={`wan-${n.id}`}>Naam</label>
              <input id={`wan-${n.id}`} className={input} maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
            </section>

            <section className="tg-sec" style={sec(1)}>
              <div className="tg-sec-h">Agents</div>
              <AgentPicker single agents={agents} value={n.agentId ? [n.agentId] : []} onChange={(v) => void patch({ agentId: v[0] ?? null })} />
              <p className="tg-hint mt-2.5">Geen agent gekozen: Claude zelf antwoordt. De agent antwoordt aan je contacten zodra Eigen nummer aan staat; in je eigen chat antwoordt Claude zelf.</p>
            </section>

            <section className="tg-sec" style={sec(2)}>
              <div className="tg-sec-h"><span>Chatters</span><span className="tg-count">{approved.length}</span></div>
              <label className="tg-opt" style={{ cursor: 'pointer', padding: '0 0 10px' }}>
                <span><span className="tg-t block">Nieuwe contacten eerst goedkeuren</span><span className="tg-hint block">Onbekende afzenders krijgen pas antwoord na jouw akkoord.</span></span>
                <button type="button" role="switch" aria-checked={n.approveNew} aria-label="Nieuwe contacten eerst goedkeuren" className="ll-switch" disabled={busy} onClick={() => void patch({ approveNew: !n.approveNew })} />
              </label>
              {pending.length > 0 && (
                <div className="tg-list is-new" style={{ marginBottom: 10 }}>
                  {pending.map((c) => <Request key={c.id} c={c} busy={busy} what="wil een antwoord" onDecide={decide(c.id)} />)}
                </div>
              )}
              <div className="tg-list">
                {!approved.length && <p className="tg-hint" style={{ padding: '16px 12px' }}>Nog niemand.</p>}
                {approved.map((c) => <ChatterRow key={c.id} c={c} busy={busy} menu={menu} setMenu={setMenu} onDecide={decide(c.id)} />)}
                {rest.length > 0 && (
                  <button type="button" className="tg-disc" style={{ minHeight: 44, fontSize: 13, color: 'var(--muted)', fontWeight: 400 }}
                    aria-expanded={restOpen} onClick={() => setRestOpen(!restOpen)}>
                    Geweigerd of ingetrokken ({rest.length})<Chevron />
                  </button>
                )}
                {restOpen && rest.map((c) => <ChatterRow key={c.id} c={c} busy={busy} menu={menu} setMenu={setMenu} onDecide={decide(c.id)} />)}
              </div>
            </section>

            <section className="tg-sec" style={sec(3)}>
              <div className="tg-sec-h">Koppelen</div>
              {!n.linked && n.qr && (
                <div className="pf-fade" style={{ display: 'grid', gap: 10, justifyItems: 'start', marginBottom: 12 }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={n.qr} alt={`WhatsApp QR-code voor ${n.name}`} width={200} height={200} className="rounded-lg bg-white p-2 max-w-full" />
                  <p className="tg-hint">WhatsApp, Gekoppelde apparaten, Apparaat koppelen. De code ververst vanzelf.</p>
                </div>
              )}
              <div className="tg-btns cols">
                {n.linked ? (
                  <button type="button" className={secondary} disabled={busy || !n.enabled || n.status !== 'ok'} onClick={() => void act(() => whatsapp.syncContacts(n.id), 'Contacten gesynchroniseerd.')}>Contacten synchroniseren</button>
                ) : n.qr ? (
                  <button type="button" className={secondary} disabled={busy} onClick={() => void act(() => whatsapp.setEnabled(n.id, false))}>Annuleren</button>
                ) : (
                  <button type="button" className={primary} disabled={busy || (n.enabled && n.status === 'connecting')} onClick={() => void act(() => whatsapp.setEnabled(n.id, true))}>
                    {n.status === 'qr_expired' || n.status === 'loggedout' ? 'Nieuwe QR-code' : 'Scan QR'}
                  </button>
                )}
              </div>
              {n.linked && <p className="tg-hint mt-2.5">{n.contacts.total} contacten.</p>}
              {bots.length > 0 && <div style={{ marginTop: 12 }}><LinkRow label="Telegram-bot" value={botName ?? 'Niet gekoppeld'} onClick={() => setSheet(true)} /></div>}
            </section>

            <section className="tg-sec" style={sec(4)}>
              <div className="tg-sec-h">Eigen nummer</div>
              <div className="tg-list"><div className="tg-list-in">
                <Opt checked={isOwn} disabled={busy || n.ownEnabled} label="Antwoorden namens jou"
                  hint="Claude of de gekozen agent antwoordt in gesprekken van dit nummer, met jouw stuurprompt en de vangrails hieronder. Aanzetten doe je bij de noodstop."
                  onChange={(v) => void patch({ mode: v ? 'own' : 'self' })} />
                {isOwn && (
                  <div style={guardRow}>
                    <div className="tg-sec-h" style={{ marginBottom: 6 }}><label htmlFor={`wap-${n.id}`}>Stuurprompt</label><span className="tabular-nums">{prompt.length} / 6000</span></div>
                    <textarea id={`wap-${n.id}`} className={input} style={{ minHeight: 150, padding: '10px 14px', resize: 'vertical', lineHeight: 1.55 }} maxLength={6000} placeholder={'Voorbeeld: Je beantwoordt berichten voor mijn winkel. Schrijf in de ik-vorm, als ik zelf, zonder ondertekening. Alleen als ik je iets laat doorgeven zeg je: "[mijn voornaam] vroeg mij om door te geven ...".'}
                      value={prompt} onChange={(e) => setPrompt(e.target.value)} />
                    <p className="tg-hint" style={{ marginTop: 6 }}>Schrijf wat wel en wat niet mag. Claude houdt zich hieraan, maar het blijft een model: gebruik ook de vangrails.</p>
                  </div>
                )}
              </div></div>
            </section>

            {isOwn && (
              <>
                <section className="tg-sec" style={sec(5)}>
                  <div className="tg-sec-h">Vangrails</div>
                  <div className="tg-list"><div className="tg-list-in">
                    <div style={guardRow}>
                      <span className="tg-t block" style={{ fontSize: 14 }}>Contacten</span>
                      <span className="tg-hint block" style={{ marginBottom: 8 }}>Wie mag antwoord krijgen</span>
                      <div className="wa-seg" role="group" aria-label="Soort lijst">
                        <button type="button" aria-pressed={n.contactMode === 'only'} disabled={busy} onClick={() => void patch({ contactMode: 'only' })}>Alleen deze</button>
                        <button type="button" aria-pressed={n.contactMode === 'except'} disabled={busy} onClick={() => void patch({ contactMode: 'except' })}>Iedereen behalve</button>
                      </div>
                      <div className="wa-chips">
                        {n.contactList.map((c) => (
                          <span key={c} className="wa-chip">{c}
                            <button type="button" aria-label={`${c} verwijderen`} disabled={busy} onClick={() => void patch({ contactList: n.contactList.filter((x) => x !== c) })}>×</button>
                          </span>
                        ))}
                      </div>
                      <form className="flex gap-2" style={{ marginTop: 8 }} onSubmit={(e) => { e.preventDefault(); addContact(); }}>
                        <input className={input} placeholder="Nummer of naam" aria-label="Contact toevoegen" value={addC} onChange={(e) => setAddC(e.target.value)} />
                        <button type="submit" className={secondary} disabled={busy || !addC.trim()}>Toevoegen</button>
                      </form>
                      {n.contactMode === 'only' && !n.contactList.length && <p className="tg-hint" style={{ marginTop: 6 }}>Lege lijst: niemand krijgt antwoord.</p>}
                    </div>

                    <Opt checked={n.groupsEnabled} disabled={busy} label="Groepen" hint="Standaard uit. Aan: kies per groep." onChange={(v) => void patch({ groupsEnabled: v })} />
                    {n.groupsEnabled && (
                      <div className="tg-chips wa-row-in" style={{ padding: '0 12px 12px' }}>
                        {groups?.map((g) => {
                          const on = n.groupsAllowed.includes(g.jid);
                          return (
                            <button key={g.jid} type="button" className="tg-chip" aria-pressed={on} disabled={busy}
                              onClick={() => void patch({ groupsAllowed: on ? n.groupsAllowed.filter((x) => x !== g.jid) : [...n.groupsAllowed, g.jid] })}>
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M20 6 9 17l-5-5" /></svg>{g.name}
                            </button>
                          );
                        })}
                        {groups && !groups.length && <p className="tg-hint">Nog geen groepen gezien.</p>}
                      </div>
                    )}

                    <div>
                      <div className="tg-opt">
                        <span><label className="tg-t block" htmlFor={`wal-${n.id}`}>Daglimiet</label><span className="tg-hint block">Berichten per dag, daarna stopt Claude tot 00:00. Vandaag {n.sentToday} van {n.dailyLimit}.</span></span>
                        <input id={`wal-${n.id}`} className={input} style={{ width: 88, textAlign: 'right' }} inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value.replace(/\D/g, ''))} />
                      </div>
                      <div className="wa-meter" aria-hidden style={{ margin: '0 12px 12px' }}><i style={{ width: `${Math.min(100, (n.sentToday / Math.max(1, n.dailyLimit)) * 100)}%` }} /></div>
                    </div>

                    <div style={guardRow}>
                      <span className="tg-t block" style={{ fontSize: 14 }}>Meldingen aan jou</span>
                      <div className="wa-notify">
                        <select className={input} aria-label="Wanneer melden" value={n.notifyMode} disabled={busy} onChange={(e) => void patch({ notifyMode: e.target.value as WaNumber['notifyMode'] })}>
                          <option value="each">Bij elk bericht</option><option value="hourly">Samenvatting per uur</option><option value="daily">Samenvatting per dag</option>
                        </select>
                        <select className={input} aria-label="Meldingskanaal" value={channelValue} disabled={busy} onChange={(e) => void patch({ notifyChannel: e.target.value || null })}>
                          <option value="">Kies kanaal</option>
                          <option value="whatsapp">WhatsApp (aan jezelf)</option>
                          {bots.map((b) => <option key={b.id} value={`telegram:${b.id}`}>Telegram, {b.name}</option>)}
                        </select>
                      </div>
                    </div>
                  </div></div>
                </section>

                <section className="tg-sec" style={sec(7)}>
                  <div className="tg-sec-h">Noodstop</div>
                  <div className="tg-danger">
                    <div className="tg-dr">
                      <span className="min-w-0"><span className="tg-t block">{n.ownEnabled ? 'Eigen nummer staat aan' : 'Eigen nummer staat uit'}</span><span className="tg-hint block">Uitzetten kan altijd, ook met /eigenaus in WhatsApp of Telegram.</span></span>
                      {n.ownEnabled
                        ? <button type="button" className="tg-btn w" disabled={busy} onClick={() => void act(() => whatsapp.ownDisable(n.id), 'Eigen nummer staat uit.')}>Uitzetten</button>
                        : <button type="button" className="tg-btn w" disabled={busy || !!n.canEnableOwn || dirty} onClick={() => setConfirm(true)}>Aanzetten</button>}
                    </div>
                  </div>
                  {!n.ownEnabled && (n.canEnableOwn || dirty) && <p className="tg-hint" style={{ marginTop: 6 }}>{dirty ? 'Sla eerst je wijzigingen op.' : n.canEnableOwn}</p>}
                </section>

                <section className="tg-sec" style={sec(8)}>
                  <div className="tg-sec-h"><span>Verstuurd-log</span>{log && log.length > 5 && <button type="button" className="tg-btn g" onClick={() => setLogAll(!logAll)}>{logAll ? 'Minder' : 'Alles tonen'}</button>}</div>
                  {shown?.length ? (
                    <div className="wa-log">
                      {shown.map((r) => (
                        <div key={r.id}>
                          <span className="tm">{when(r.at)}</span><b style={{ fontWeight: 500 }}>{r.name}</b>
                          <span className={`wa-pill ${r.outcome === 'sent' ? 'ok' : 'warn'}`}>{r.outcome === 'sent' ? 'Verstuurd' : 'Geblokkeerd'}</span>
                          <p>{r.outcome === 'sent' ? r.text : r.reason}</p>
                        </div>
                      ))}
                    </div>
                  ) : <p className="tg-hint">Nog niets verstuurd of geblokkeerd.</p>}
                </section>
              </>
            )}

            {n.primary && (
              <section className="tg-sec" style={sec(9)}>
                <div className="tg-sec-h">Berichten via Claude</div>
                <MessengerLink channel="whatsapp" rows />
              </section>
            )}

            <section className="tg-sec" style={sec(10)}>
              <div className="tg-sec-h" style={{ color: 'var(--bad)' }}>Gevarenzone</div>
              <div className="tg-danger">
                <div className="tg-dr">
                  <span className="min-w-0"><span className="tg-t block">{n.enabled ? 'Nummer uitzetten' : 'Nummer aanzetten'}</span><span className="tg-hint block">{n.ownEnabled ? 'Zet eerst Eigen nummer uit.' : 'Stopt antwoorden. Contacten en chatters blijven staan.'}</span></span>
                  <button type="button" className={secondary} disabled={busy || n.ownEnabled} onClick={() => void act(() => whatsapp.setEnabled(n.id, !n.enabled))}>{n.enabled ? 'Uitzetten' : 'Aanzetten'}</button>
                </div>
                {n.linked && (
                  <div className="tg-dr">
                    <span className="min-w-0"><span className="tg-t block">Ontkoppelen</span><span className="tg-hint block">Het apparaat verdwijnt ook uit je telefoon.{n.ownEnabled ? ' Eigen nummer gaat vanzelf uit.' : ''}</span></span>
                    <button type="button" className="tg-btn d" disabled={busy}
                      onClick={() => { if (window.confirm(`${n.name} ontkoppelen? Het apparaat verdwijnt ook uit je telefoon.${n.ownEnabled ? ' Eigen nummer gaat dan vanzelf uit.' : ''}`)) void act(() => whatsapp.unlink(n.id), 'Ontkoppeld.'); }}>Ontkoppelen</button>
                  </div>
                )}
                {!n.primary && (
                  <div className="tg-dr">
                    <span className="min-w-0"><span className="tg-t block">Nummer verwijderen</span><span className="tg-hint block">Gesprekken en agents blijven bestaan.{n.ownEnabled ? ' Eigen nummer gaat vanzelf uit.' : ''}</span></span>
                    <button type="button" className="tg-btn d" disabled={busy}
                      onClick={() => { if (window.confirm(`Nummer "${n.name}" verwijderen? De gesprekken blijven bestaan.${n.ownEnabled ? ' Eigen nummer gaat dan vanzelf uit.' : ''}`)) void act(() => whatsapp.remove(n.id), 'Nummer verwijderd.'); }}>Verwijderen</button>
                  </div>
                )}
              </div>
            </section>

            <div className={`tg-save ${dirty ? 'on' : ''}`} aria-hidden={!dirty} {...(dirty ? {} : { inert: true })}>
              <div>
                <div className="tg-btns">
                  <button type="button" className={secondary} disabled={busy} onClick={() => { setName(n.name); setPrompt(n.ownPrompt); setLimit(String(n.dailyLimit)); }}>Terugzetten</button>
                  <button type="button" className={primary} disabled={busy || !name.trim() || !(Number(limit) >= 1)}
                    onClick={() => void patch({ name: name.trim(), ownPrompt: prompt, dailyLimit: Number(limit) })}>Opslaan</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <ChoiceSheet open={sheet} title="Koppel aan Telegram-bot" hint="Eén bot per nummer. Meldingen van dit nummer gaan dan standaard via die bot."
        items={bots.map((b) => ({ id: b.id, label: b.name, sub: b.botUsername ? `@${b.botUsername}` : undefined }))}
        selected={n.telegramBotId} noneLabel="Geen koppeling"
        onPick={(id) => { void act(() => whatsapp.linkTelegram(n.id, id)).then((ok) => { if (ok) setSheet(false); else setErr('Koppelen mislukt'); }); }}
        onClose={() => setSheet(false)} />

      {confirm && (
        <div className="wa-dlg-wrap" onPointerDown={(e) => { if (e.target === e.currentTarget) setConfirm(false); }}>
          <div className="wa-dlg" role="alertdialog" aria-modal="true" aria-labelledby={`wad-${n.id}`}>
            <h2 id={`wad-${n.id}`}>Eigen nummer aanzetten?</h2>
            <p className="tg-hint">{agentName} antwoordt dan zelf, namens jou, aan contacten van {n.name}.</p>
            <ul>
              <li>Contacten: {n.contactMode === 'only' ? `alleen ${n.contactList.length} gekozen` : `iedereen behalve ${n.contactList.length}`}</li>
              <li>Groepen: {n.groupsEnabled ? `aan (${n.groupsAllowed.length})` : 'uit'}</li>
              <li>Maximaal {n.dailyLimit} berichten per dag</li>
              <li>Jij krijgt een melding ({n.notifyMode === 'each' ? 'bij elk bericht' : n.notifyMode === 'hourly' ? 'per uur' : 'per dag'})</li>
            </ul>
            <div className="tg-btns" style={{ gridTemplateColumns: '1fr 1fr', marginTop: 16 }}>
              <button type="button" className={secondary} autoFocus onClick={() => setConfirm(false)}>Annuleren</button>
              <button type="button" className="tg-btn w" disabled={busy} onClick={() => void act(() => whatsapp.ownEnable(n.id), 'Eigen nummer staat aan.').then(() => setConfirm(false))}>Aanzetten</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
