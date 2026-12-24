'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import EmptyState from '@/components/ui/EmptyState';
import { NavIcons } from '@/components/navItems';
import { telegramBots, whatsapp, type WaNumber, type InviteTtl, type AgentBot, type AgentBotOverview, type AgentBotChatter } from '@/lib/api';
import MessengerLink from '@/components/settings/MessengerLink';
import { AgentPicker, Chevron, ChatterRow as SharedRow, ChoiceSheet, LinkRow, Opt, Request as SharedRequest, initials, sec, when } from '@/components/settings/BotShared';

const input = 'tg-input';
const primary = 'tg-btn p';
const secondary = 'tg-btn s';
const danger = 'tg-btn d';

/** All Telegram bots in one list, each the same: agents optional, chatters, links and options under Geavanceerd. */
export default function TelegramAgentBots() {
  const [data, setData] = useState<AgentBotOverview | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try { setData(await telegramBots.list()); } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // requests arrive while the page is open
  useEffect(() => {
    const t = setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => clearInterval(t);
  }, [load]);

  async function act(fn: () => Promise<AgentBotOverview>): Promise<boolean> {
    setBusy(true); setError('');
    try { setData(await fn()); return true; }
    catch (e) { setError((e as Error).message); return false; }
    finally { setBusy(false); }
  }

  const pending = data?.bots.reduce((n, b) => n + b.chatters.filter((c) => c.status === 'pending').length, 0) ?? 0;

  return (
    <section aria-labelledby="tgbots-title">
      <div className="flex items-center justify-between gap-3 mb-3">
        <h1 id="tgbots-title" className="text-xl font-semibold text-(--text) flex items-center gap-2">
          Telegram-bots
          {pending > 0 && <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-(--accent-strong) text-white">{pending} aanvraag{pending === 1 ? '' : 'en'}</span>}
        </h1>
        {!adding && <button type="button" className={primary} onClick={() => setAdding(true)}>Bot toevoegen</button>}
      </div>
      <p className="text-[13px] leading-snug text-(--muted) mb-2">
        Koppel een Telegram-bot aan Claude of aan je agents.
        <button type="button" className="ml-1.5 text-(--accent-text) underline-offset-2 hover:underline" aria-expanded={help} aria-controls="tg-help" onClick={() => setHelp((h) => !h)}>Hoe werkt het</button>
      </p>
      <div id="tg-help" className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none ${help ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`} aria-hidden={!help}>
      <div className="overflow-hidden min-h-0">
      <p className="text-xs text-(--muted) mb-4">
        Zonder agents praat je bot met Claude zelf, met agents met die agents. Jezelf koppel je met de koppellink; anderen komen binnen met een uitnodigingslink of na jouw goedkeuring.
        Elke chatter ziet alleen zijn eigen gesprekken; jij ziet in de bot al je gesprekken (of, met agents, de gesprekken met die agents).
        Een nieuwe bot maak je bij <a className="text-(--accent) underline" href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a> met <code>/newbot</code>; plak daarna de token.
      </p>
      </div>
      </div>

      {error && <div className="mb-3 bg-red-500/10 border border-red-500/30 rounded-lg px-4 py-3 text-red-400 text-sm">{error}</div>}

      {adding && data && (
        <BotForm agents={data.agents} busy={busy} onCancel={() => setAdding(false)}
          onSave={async (v) => { if (await act(() => telegramBots.create(v))) setAdding(false); }} />
      )}

      <div className="space-y-3">
        {data?.bots.map((b, i) => (
          <BotCard key={b.id} bot={b} agents={data.agents} index={i} open={open === b.id} busy={busy}
            onToggle={() => setOpen(open === b.id ? null : b.id)} act={act} />
        ))}
        {data && !data.bots.length && !adding && (
          <EmptyState icon={NavIcons.bot('w-6 h-6')} title="Nog geen bots" text="Voeg een bot toe en plak de token van @BotFather." action={{ label: 'Bot toevoegen', onClick: () => setAdding(true) }} />
        )}
      </div>
    </section>
  );
}

function BotForm({ agents, busy, onSave, onCancel }: {
  agents: AgentBotOverview['agents']; busy: boolean; onCancel: () => void;
  onSave: (v: { name: string; botToken: string; agentIds: string[]; ratePerHour: number }) => void;
}) {
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [ids, setIds] = useState<string[]>([]);
  const [rate, setRate] = useState('20');
  return (
    <form className="user-edit bg-(--input) border border-(--border) rounded-card p-4 mb-3 space-y-3"
      onSubmit={(e) => { e.preventDefault(); onSave({ name: name.trim(), botToken: token.trim(), agentIds: ids, ratePerHour: Math.max(0, Number(rate) || 0) }); }}>
      <div>
        <label className="block text-xs text-(--muted) mb-1" htmlFor="tgb-name">Naam (zie je terug bij de gesprekken)</label>
        <input id="tgb-name" className={input} maxLength={64} value={name} onChange={(e) => setName(e.target.value)} placeholder="Bijvoorbeeld Studiobot" />
      </div>
      <div>
        <label className="block text-xs text-(--muted) mb-1" htmlFor="tgb-token">Bot-token van @BotFather</label>
        <input id="tgb-token" className={input} type="password" autoComplete="off" placeholder="123456789:AA..." value={token} onChange={(e) => setToken(e.target.value)} />
      </div>
      <div>
            <p className="text-xs text-(--muted) mb-1">Agents, optioneel (geen: Claude zelf antwoordt; een: die agent; meer: @naam of het team kiest)</p>
            <AgentPicker agents={agents} value={ids} onChange={setIds} />
      </div>
      <div>
        <label className="block text-xs text-(--muted) mb-1" htmlFor="tgb-rate">Berichten per uur per gast (0 = onbeperkt; jijzelf hebt geen limiet)</label>
        <input id="tgb-rate" className={input} style={{ width: 84, textAlign: 'right' }} inputMode="numeric" value={rate} onChange={(e) => setRate(e.target.value.replace(/\D/g, ''))} />
      </div>
      <div className="tg-btns cols">
        <button type="submit" className={primary} disabled={busy || !token.trim() || !name.trim()}>Opslaan</button>
        <button type="button" className={secondary} onClick={onCancel}>Annuleren</button>
      </div>
    </form>
  );
}

const STATUS_LABEL: Record<string, string> = { ok: 'Actief', off: 'Uit', error: 'Fout' };

function BotCard({ bot, agents, index, open, busy, onToggle, act }: {
  bot: AgentBot; agents: AgentBotOverview['agents']; index: number; open: boolean; busy: boolean;
  onToggle: () => void; act: (fn: () => Promise<AgentBotOverview>) => Promise<boolean>;
}) {
  const [ids, setIds] = useState(bot.agentIds);
  const [name, setName] = useState(bot.name);
  const [rate, setRate] = useState(String(bot.ratePerHour));
  const [token, setToken] = useState('');
  const [tokOpen, setTokOpen] = useState(false);
  const [adv, setAdv] = useState(false);
  const [restOpen, setRestOpen] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  const [invTtl, setInvTtl] = useState<InviteTtl>('24h');
  const [invMax, setInvMax] = useState('');
  const [grpRate, setGrpRate] = useState(String(bot.groupRatePerHour));
  const [own, setOwn] = useState<{ code: string; expiresAt: string | null; link: string | null } | null>(null);
  const [copied, setCopied] = useState('');
  const [err, setErr] = useState('');
  const pending = bot.chatters.filter((c) => c.status === 'pending');
  const approved = bot.chatters.filter((c) => c.status === 'approved');
  const rest = bot.chatters.filter((c) => c.status === 'denied' || c.status === 'revoked');
  const hasOwner = approved.some((c) => c.isOwner);
  const dirty = ids.slice().sort().join() !== bot.agentIds.slice().sort().join() || rate !== String(bot.ratePerHour) || name.trim() !== bot.name;
  const dotCls = bot.status === 'ok' ? '' : bot.status === 'error' ? 'is-err' : 'is-off';
  const agentNames = agents.filter((x) => bot.agentIds.includes(x.id)).map((x) => x.name).join(', ') || 'Claude zelf';

  // one menu at a time; closes on outside click or Escape and returns focus to its trigger
  useEffect(() => {
    if (!menu) return;
    const id = menu;
    const down = (e: PointerEvent) => { if (!(e.target as Element).closest?.('[data-tg-menu]')) setMenu(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setMenu(null); document.getElementById(`tgm-${id}`)?.focus(); } };
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key); };
  }, [menu]);

  async function copy(text: string, key: string) {
    try { await navigator.clipboard.writeText(text); setCopied(key); setTimeout(() => setCopied(''), 1500); } catch { /* ignore */ }
  }
  async function ownerLink() {
    setErr('');
    try { setOwn(await telegramBots.code(bot.id, 'owner')); } catch (e) { setErr((e as Error).message); }
  }
  async function pickAvatar(file: File | undefined) {
    if (!file) return;
    setErr('');
    try { const url = await resizeToDataUrl(file, 256); await act(() => telegramBots.update(bot.id, { avatar: url })); }
    catch (e) { setErr((e as Error).message); }
  }
  const opt = (k: 'optCommands' | 'optFull' | 'optMessenger' | 'optPreMessage' | 'optGroups' | 'optGroupRead', v: boolean) => void act(() => telegramBots.update(bot.id, { [k]: v }));
  function reset() { setIds(bot.agentIds); setName(bot.name); setRate(String(bot.ratePerHour)); }

  return (
    <div className="wa-row-in bg-(--input) border border-(--border) rounded-card" style={{ ['--i' as string]: index }}>
      <button type="button" onClick={onToggle} aria-expanded={open} className="tg-head">
        <span className="tg-avw">
          {bot.avatar
            ? <img src={bot.avatar} alt="" className="tg-ava" />
            : <span className="tg-ava" aria-hidden>{initials(bot.name)}</span>}
          <span className={`tg-dot ${dotCls}`} aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="tg-title block truncate">{bot.name}</span>
          <span className="tg-sub block truncate">{bot.botUsername ? `@${bot.botUsername} · ` : ''}{STATUS_LABEL[bot.status] ?? bot.status}</span>
          <span className="tg-sub block truncate" style={{ marginTop: 0 }}>{agentNames} · {approved.length} chatter{approved.length === 1 ? '' : 's'}{bot.enabled && !hasOwner && <span className="text-(--warn)"> · nog geen eigenaar</span>}</span>
        </span>
        {pending.length > 0 && <span className="shrink-0 text-xs font-semibold px-2.5 py-0.5 rounded-full bg-(--accent-strong) text-white">{pending.length} nieuw</span>}
        <span className={`text-(--muted) shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}><Chevron /></span>
      </button>

      {/* pending requests stay visible without opening the card */}
      {!open && pending.length > 0 && (
        <div className="px-4 pb-4">
          <div className="tg-list is-new">{pending.map((c) => <SharedRequest key={c.id} c={c} busy={busy} onDecide={(a) => void act(() => telegramBots.decide(bot.id, c.id, a))} />)}</div>
        </div>
      )}

      <div className={`grid transition-[grid-template-rows] duration-300 ease-out ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
        <div className="overflow-hidden">
          <div className="tg-body" data-open={open ? '1' : '0'}>
            {(bot.statusMessage || err) && (
              <div className="pt-4 space-y-1">
                {bot.statusMessage && <p className="text-xs text-(--bad)">{bot.statusMessage}</p>}
                {err && <p className="text-xs text-(--bad)">{err}</p>}
              </div>
            )}

            <section className="tg-sec" style={sec(0)}>
              <div className="tg-sec-h">Identiteit</div>
              <div className="tg-id">
                <label className="tg-avbtn" aria-label="Avatar kiezen">
                  {bot.avatar ? <img src={bot.avatar} alt="" className="tg-ava" /> : <span className="tg-ava" aria-hidden>{initials(bot.name)}</span>}
                  <span className="tg-cam" aria-hidden>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z" /><circle cx="12" cy="13" r="3" /></svg>
                  </span>
                  <input type="file" accept="image/png,image/jpeg,image/webp" className="sr-only" disabled={busy}
                    onChange={(e) => { void pickAvatar(e.target.files?.[0]); e.target.value = ''; }} />
                </label>
                <div className="flex-1 min-w-0">
                  <label className="tg-label" htmlFor={`name-${bot.id}`}>Naam</label>
                  <input id={`name-${bot.id}`} className={input} maxLength={64} value={name} onChange={(e) => setName(e.target.value)} />
                </div>
              </div>
              {bot.avatar && (
                <div className="mt-2">
                  <button type="button" className="tg-btn g" disabled={busy} onClick={() => void act(() => telegramBots.update(bot.id, { avatar: '' }))}>Avatar weg</button>
                </div>
              )}
            </section>

            <section className="tg-sec" style={sec(1)}>
              <div className="tg-sec-h">Agents</div>
              <AgentPicker agents={agents} value={ids} onChange={setIds} />
              <p className="tg-hint mt-2.5">Geen agent gekozen: Claude zelf antwoordt. Meer agents: @naam of de gespreksleider kiest.</p>
              <div className="tg-lead mt-4">
                    <label htmlFor={`lead-${bot.id}`} className="min-w-0">
                      <span className="block text-sm text-(--text)">Gespreksleider</span>
                      <span className="tg-hint block">{bot.agentIds.length >= 2 ? 'Bepaalt wie antwoordt als dat niet duidelijk is. Vraag je het aan iedereen, dan antwoordt elke agent kort.' : 'Kies en bewaar minstens 2 agents om een gespreksleider te kiezen.'}</span>
                    </label>
                    <select id={`lead-${bot.id}`} className={`${input} tg-lead-sel`} disabled={busy || bot.agentIds.length < 2}
                      value={bot.leaderAgentId ?? ''} onChange={(e) => void act(() => telegramBots.update(bot.id, { leaderAgentId: e.target.value || null }))}>
                      <option value="">Claude (standaard)</option>
                      {agents.filter((x) => bot.agentIds.includes(x.id)).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select>
              </div>
              <div className="flex items-center justify-between gap-4 mt-4">
                <label htmlFor={`rate-${bot.id}`} className="min-w-0">
                  <span className="block text-sm text-(--text)">Berichten per uur per gast</span>
                  <span className="tg-hint block">0 is onbeperkt</span>
                </label>
                <input id={`rate-${bot.id}`} className={input} style={{ width: 84, textAlign: 'right' }} inputMode="numeric" value={rate} onChange={(e) => setRate(e.target.value.replace(/\D/g, ''))} />
              </div>
              <div className={`tg-save ${dirty ? 'on' : ''}`} aria-hidden={!dirty} {...(dirty ? {} : { inert: true })}>
                <div>
                  <div className="tg-btns">
                    <button type="button" className={secondary} disabled={busy} onClick={reset}>Terugzetten</button>
                    <button type="button" className={primary} disabled={busy || !dirty || !name.trim()}
                      onClick={() => void act(() => telegramBots.update(bot.id, { name: name.trim(), agentIds: ids, ratePerHour: Number(rate) || 0 }))}>Opslaan</button>
                  </div>
                </div>
              </div>
            </section>

            <section className="tg-sec" style={sec(2)}>
              <div className="tg-sec-h"><span>Chatters</span><span className="tg-count">{approved.length}</span></div>
              {pending.length > 0 && (
                <div className="tg-list is-new" style={{ marginBottom: 10 }}>
                  {pending.map((c) => <SharedRequest key={c.id} c={c} busy={busy} onDecide={(a) => void act(() => telegramBots.decide(bot.id, c.id, a))} />)}
                </div>
              )}
              <div className="tg-list">
                {!approved.length && <p className="tg-hint" style={{ padding: '16px 12px' }}>Nog niemand.</p>}
                {approved.map((c) => <SharedRow key={c.id} c={c} busy={busy} menu={menu} setMenu={setMenu} onDecide={(a) => void act(() => telegramBots.decide(bot.id, c.id, a))} />)}
                {rest.length > 0 && (
                  <button type="button" className="tg-disc" style={{ minHeight: 44, fontSize: 13, color: 'var(--muted)', fontWeight: 400 }}
                    aria-expanded={restOpen} onClick={() => setRestOpen(!restOpen)}>
                    Geweigerd of ingetrokken ({rest.length})<Chevron />
                  </button>
                )}
                {restOpen && rest.map((c) => <SharedRow key={c.id} c={c} busy={busy} menu={menu} setMenu={setMenu} onDecide={(a) => void act(() => telegramBots.decide(bot.id, c.id, a))} />)}
              </div>
            </section>

            <section className="tg-sec" style={sec(3)}>
              <div className="tg-sec-h">Koppelen</div>
              {bot.enabled && !hasOwner && (
                <p className="tg-hint" style={{ marginBottom: 10, color: 'var(--warn)' }}>Nog geen eigenaar. Zonder eigenaar kunnen taken en chats niet via deze bot naar Telegram versturen. Tik op Koppel mezelf en stuur de code naar de bot.</p>
              )}
              <div className="tg-inv">
                <label className="tg-hint block" htmlFor={`ttl-${bot.id}`}>Uitnodiging geldig voor</label>
                <div className="flex gap-2" style={{ marginTop: 4, marginBottom: 10 }}>
                  <select id={`ttl-${bot.id}`} className={input} value={invTtl} onChange={(e) => setInvTtl(e.target.value as InviteTtl)}>
                    <option value="1h">1 uur</option><option value="24h">24 uur</option><option value="7d">7 dagen</option><option value="none">Zonder einde</option>
                  </select>
                  <input className={input} type="number" min={1} max={1000} inputMode="numeric" placeholder="Max. keer te gebruiken" aria-label="Maximum aantal keer gebruiken"
                    value={invMax} onChange={(e) => setInvMax(e.target.value.replace(/\D/g, ''))} />
                </div>
              </div>
              <div className="tg-btns cols">
                <button type="button" className={secondary} disabled={busy || !bot.enabled} onClick={() => void ownerLink()}>
                  {hasOwner ? 'Opnieuw koppelen' : 'Koppel mezelf'}
                </button>
                <button type="button" className={secondary} disabled={busy || !bot.enabled}
                  onClick={() => void act(async () => { await telegramBots.code(bot.id, 'invite', { ttl: invTtl, maxUses: invMax ? Number(invMax) : null }); return telegramBots.list(); })}>
                  {bot.invite ? 'Nieuwe uitnodigingslink' : 'Uitnodigingslink'}
                </button>
              </div>
              {open && <WhatsAppLink botId={bot.id} />}
              {own && (
                <div className="tg-link">
                  <p className="tg-hint" style={{ marginBottom: 6 }}>Geldig tot {when(own.expiresAt)}. Daarmee word jij de eigenaar van deze bot, zonder goedkeuring.</p>
                  <div className="flex items-start gap-2">
                    {own.link
                      ? <code className="flex-1 min-w-0"><a className="text-(--accent-text)" href={own.link} target="_blank" rel="noreferrer">{own.link}</a></code>
                      : <code className="flex-1 min-w-0">/start {own.code}</code>}
                    <button type="button" className="tg-btn g shrink-0" onClick={() => void copy(own.link ?? `/start ${own.code}`, 'own')}>{copied === 'own' ? 'Gekopieerd' : 'Kopiëren'}</button>
                  </div>
                </div>
              )}
              {bot.invite && (
                <div className="tg-link">
                  <p className="tg-hint" style={{ marginBottom: 6 }}>
                    Uitnodiging, {bot.invite.expiresAt ? `geldig tot ${when(bot.invite.expiresAt)}` : 'zonder einde'}
                    {bot.invite.maxUses ? `, ${bot.invite.uses} van ${bot.invite.maxUses} keer gebruikt` : bot.invite.uses ? `, ${bot.invite.uses} keer gebruikt` : ''}. Wie hem opent is meteen goedgekeurd.
                  </p>
                  <div className="flex items-start gap-2">
                    <code className="flex-1 min-w-0">{bot.invite.link}</code>
                    <button type="button" className="tg-btn g shrink-0" onClick={() => void copy(bot.invite!.link, 'inv')}>{copied === 'inv' ? 'Gekopieerd' : 'Kopiëren'}</button>
                  </div>
                  <div className="tg-share">
                    {bot.invite.qr && <img src={bot.invite.qr} alt="QR-code van de uitnodigingslink" width={160} height={160} className="tg-qr" />}
                    <a className="tg-btn s" href={`https://t.me/share/url?url=${encodeURIComponent(bot.invite.link)}&text=${encodeURIComponent(`Praat met ${bot.name} op Telegram`)}`} target="_blank" rel="noreferrer">Delen via Telegram</a>
                  </div>
                </div>
              )}
            </section>

            <section className="tg-sec" style={sec(4)}>
              <div className="tg-list">
                <button type="button" className="tg-disc" onClick={() => setAdv(!adv)} aria-expanded={adv}>Geavanceerd<Chevron size={18} /></button>
                <div className={`grid transition-[grid-template-rows] duration-300 ease-out ${adv ? 'grid-rows-[1fr]' : 'grid-rows-[0fr] !border-t-0'}`}>
                  <div className="overflow-hidden">
                    <div className="tg-list-in" style={{ borderTop: '1px solid var(--border)' }}>
                      <Opt checked={bot.optCommands} disabled={busy} onChange={(v) => opt('optCommands', v)}
                        label="Commando's" hint="/resume, /nieuw en /status: doorgaan op een eerder gesprek of een nieuw beginnen. Zonder agents zie jij al je gesprekken, met agents alleen die met die agents; gasten alleen hun eigen." />
                      <Opt checked={bot.optFull} disabled={busy} onChange={(v) => opt('optFull', v)}
                        label="Volledige antwoorden" hint="Ook code en commando's in de antwoorden, zoals in de app. Uit: alleen gewone taal. Geldt voor jou als eigenaar; gasten krijgen altijd gewone taal." />
                      <Opt checked={bot.optPreMessage} disabled={busy} onChange={(v) => opt('optPreMessage', v)}
                        label="Voorafberichtje bij lang antwoord" hint="Duurt een antwoord langer dan 5 seconden, dan stuurt de bot eerst een kort berichtje als 'Momentje, ik ga het even voor je uitzoeken'. Uit: alleen de typ-indicator ('typt...')." />
                      <Opt checked={bot.optMessenger} disabled={busy} onChange={(v) => opt('optMessenger', v)}
                        label="Meldingen en taken via deze bot" hint="Deze bot is je standaardkanaal voor meldingen van taken en gesprekken uit de app. Kan maar bij één bot aan staan; per taak kun je een andere bot kiezen. Staat het bij geen enkele bot aan, dan gebruiken we de eerste actieve bot met een gekoppelde eigenaar." />
                      {bot.optMessenger && <div className="wa-row-in" style={{ padding: 12 }}><MessengerLink channel="telegram" /></div>}
                      <Opt checked={bot.optGroups} disabled={busy} onChange={(v) => opt('optGroups', v)}
                        label="Groepen" hint="De bot mag aan een groep worden toegevoegd, na jouw goedkeuring hier. Hij antwoordt alleen op @naam, een antwoord op zijn bericht of een commando. Eén gedeeld gesprek per groep, altijd met gastrechten: nooit jouw koppelingen of Microsoft 365, ook niet als jij zelf iets vraagt." />
                      {bot.optGroups && (
                        <div className="wa-row-in">
                          <Opt checked={bot.optGroupRead} disabled={busy} onChange={(v) => opt('optGroupRead', v)}
                            label="Meelezen" hint="Houdt de laatste 25 groepsberichten bij als context. Werkt alleen met privacymodus uit: zet in @BotFather /setprivacy op Disable en voeg de bot daarna opnieuw toe aan de groep." />
                          <div className="tg-opt">
                            <span><label className="tg-t block" htmlFor={`gr-${bot.id}`}>Limiet per uur per groep</label><span className="tg-hint block">Aantal vragen aan de bot per uur. 0 = geen limiet.</span></span>
                            <input id={`gr-${bot.id}`} className={input} style={{ width: 88 }} type="number" min={0} max={1000} inputMode="numeric" value={grpRate} disabled={busy}
                              onChange={(e) => setGrpRate(e.target.value.replace(/\D/g, ''))}
                              onBlur={() => { const n = Number(grpRate) || 0; if (n !== bot.groupRatePerHour) void act(() => telegramBots.update(bot.id, { groupRatePerHour: n })); }} />
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <section className="tg-sec" style={sec(5)}>
              <div className="tg-sec-h" style={{ color: 'var(--bad)' }}>Gevarenzone</div>
              <div className="tg-danger">
                <div className="tg-dr">
                  <span className="min-w-0"><span className="tg-t block">{bot.enabled ? 'Bot uitzetten' : 'Bot aanzetten'}</span><span className="tg-hint block">Stopt antwoorden. Chatters blijven staan.</span></span>
                  <button type="button" className={secondary} disabled={busy}
                    onClick={() => void act(() => telegramBots.update(bot.id, { enabled: !bot.enabled }))}>{bot.enabled ? 'Uitzetten' : 'Aanzetten'}</button>
                </div>
                <div>
                  <div className="tg-dr">
                    <span className="min-w-0"><span className="tg-t block">Token vervangen</span><span className="tg-hint block">Chatters moeten daarna opnieuw toestemming geven.</span></span>
                    <button type="button" className={secondary} aria-expanded={tokOpen} onClick={() => setTokOpen(!tokOpen)}>Vervangen</button>
                  </div>
                  {tokOpen && (
                    <div className="tg-tok">
                      <input className={input} type="password" autoComplete="off" placeholder="Nieuwe bot-token" value={token} onChange={(e) => setToken(e.target.value)} aria-label="Nieuwe bot-token" />
                      <button type="button" className="tg-btn d" disabled={busy || !token.trim()}
                        onClick={() => { if (confirm('Een andere bot betekent dat alle chatters opnieuw toestemming nodig hebben. Doorgaan?')) void act(() => telegramBots.update(bot.id, { botToken: token.trim() })).then((ok) => { if (ok) { setToken(''); setTokOpen(false); } }); }}>Token vervangen</button>
                    </div>
                  )}
                </div>
                <div className="tg-dr">
                  <span className="min-w-0"><span className="tg-t block">Bot verwijderen</span><span className="tg-hint block">Gesprekken blijven bestaan.</span></span>
                  <button type="button" className={danger} disabled={busy}
                    onClick={() => { if (confirm(`Bot "${bot.name}" verwijderen? De gesprekken blijven bestaan.`)) void act(() => telegramBots.remove(bot.id)); }}>Verwijderen</button>
                </div>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

async function resizeToDataUrl(file: File, px: number): Promise<string> {
  const bmp = await createImageBitmap(file).catch(() => { throw new Error('Kan deze afbeelding niet lezen.'); });
  const side = Math.min(bmp.width, bmp.height);
  const c = document.createElement('canvas');
  c.width = c.height = Math.min(px, side);
  c.getContext('2d')!.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, c.width, c.height);
  return c.toDataURL('image/webp', 0.85);
}

/** Row that opens a choice sheet to link this bot to one of your WhatsApp numbers (notifications and "wie antwoordt"). */
function WhatsAppLink({ botId }: { botId: string }) {
  const [nums, setNums] = useState<WaNumber[] | null>(null);
  const [sheet, setSheet] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { void whatsapp.list().then((o) => setNums(o.numbers)).catch(() => setNums([])); }, []);
  if (!nums?.length) return null;
  const linked = nums.find((n) => n.telegramBotId === botId) ?? null;
  async function pick(id: string | null) {
    setErr('');
    try {
      if (id) setNums((await whatsapp.linkTelegram(id, botId)).numbers);
      else if (linked) setNums((await whatsapp.linkTelegram(linked.id, null)).numbers);
      setSheet(false);
    } catch (e) { setErr((e as Error).message); }
  }
  return (
    <div className="pick-box">
      <LinkRow label="WhatsApp-nummer" value={linked ? `${linked.name}${linked.phone ? ` · ${linked.phone}` : ''}` : 'Niet gekoppeld'} onClick={() => setSheet(true)} />
      {err && <p className="tg-hint" style={{ color: 'var(--bad)' }}>{err}</p>}
      <ChoiceSheet open={sheet} title="Koppel aan WhatsApp" hint="Eén nummer per bot. Meldingen van dat nummer kunnen dan via deze bot binnenkomen."
        items={nums.map((n) => ({ id: n.id, label: n.name, sub: n.phone ?? 'Nog niet gekoppeld' }))}
        selected={linked?.id ?? null} noneLabel="Geen koppeling" onPick={(id) => void pick(id)} onClose={() => setSheet(false)} />
    </div>
  );
}
