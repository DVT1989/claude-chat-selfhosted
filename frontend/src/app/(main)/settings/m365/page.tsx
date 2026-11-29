'use client';

import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { agentsApi, type AgentDef } from '@/lib/api';
import { AgentAvatar } from '@/components/chat/AgentBubble';
import MailItem, { Svg, M365_ICON } from '@/components/settings/MailItem';
import { MailRow, MailForm, usePersonalMail, KINDS, KIND_LIST, type Kind } from '@/components/settings/PersonalMail';
import { M365LevelSeg, M365_LEVELS, type M365Level } from '@/components/M365Level';

interface Tenant {
  id: string; name: string; is_active: boolean; test_status: string | null; test_message: string | null;
  config: { tenantId: string; tenantName: string; account: string; agent_access?: Record<string, 'read' | 'write'> };
}
interface Login { userCode: string; verificationUri: string; expiresAt: string }

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/m365${path}`, { credentials: 'include', headers: { 'Content-Type': 'application/json' }, ...init });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

type Level = M365Level;

/** One agent with access: avatar, name and a two-step segment; saved at once, check mark on success, slides back on error. */
function AccessRow({ agent, level, onSet }: { agent: AgentDef; level: Level; onSet: (l: Level) => Promise<void> }) {
  const [ok, setOk] = useState(false);
  const [error, setError] = useState(false);
  async function pick(l: Level) {
    if (l === level) return;
    setError(false);
    try { await onSet(l); setOk(true); setTimeout(() => setOk(false), 1200); }
    catch { setError(true); setTimeout(() => setError(false), 4000); }
  }
  return (
    <div className="m3-row px-3 sm:px-1 py-1.5">
      <div className="flex items-center gap-3 min-h-9">
        <AgentAvatar name={agent.name} avatar={agent.avatar} color={agent.color} className="m3-who m3-av w-7 h-7 text-[11px] shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="m3-who m3-name text-sm font-medium text-(--text) truncate">{agent.name}</p>
          <p className="sm:hidden text-xs text-(--muted)">{M365_LEVELS.find((l) => l.v === level)?.full}</p>
        </div>
        <svg className={clsx('m3-ok w-3.5 h-3.5 shrink-0', ok && 'is-on')} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m5 12 5 5 9-10" /></svg>
        <M365LevelSeg value={level} onPick={(l) => void pick(l)} label={`Toegang ${agent.name}`} iconsOnMobile />
      </div>
      <div className={clsx('ll-fold', !error && 'is-shut')}>
        <div><p className="text-xs text-red-700 dark:text-red-400 pt-1 pl-10">Opslaan mislukt, probeer opnieuw</p></div>
      </div>
    </div>
  );
}

/** Agents with access to this tenant (switch under Instellingen > Agents > Koppelingen) and their level: "Lezen" gets a token with only read rights. */
function AgentAccess({ tenant, agents, onSaved }: { tenant: Tenant; agents: AgentDef[]; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [access, setAccess] = useState<Record<string, 'read' | 'write'>>(tenant.config.agent_access ?? {});
  const withAccess = agents.filter((a) => access[a.id]);
  const nRead = withAccess.filter((a) => access[a.id] === 'read').length;
  const nWrite = withAccess.length - nRead;
  const summary = withAccess.length ? `${nRead} lezen, ${nWrite} lezen en schrijven` : 'geen agent heeft toegang';
  async function set(id: string, l: Level) {
    const prev = access;
    const next = { ...access, [id]: l };
    setAccess(next);
    try { await api(`/tenants/${tenant.id}/access`, { method: 'PUT', body: JSON.stringify({ access: next }) }); onSaved(); }
    catch (e) { setAccess(prev); throw e; }
  }
  if (!agents.length) return null;
  return (
    <div className="m3-lvl em-sec">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        className="w-full min-h-11 flex items-center gap-3 text-left">
        <span className="text-sm font-semibold text-(--text)">Rechten per agent</span>
        <span className="flex-1 min-w-0 text-right text-xs text-(--muted) truncate">{summary}</span>
        <svg className={clsx('m3-chev w-4 h-4 text-(--muted) shrink-0', open && 'is-open')} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m6 9 6 6 6-6" /></svg>
      </button>
      <div className={clsx('ll-fold', !open && 'is-shut')}>
        <div>
          {withAccess.length ? (
            <div className="divide-y divide-(--border) -mx-3 sm:mx-0">
              {withAccess.map((a) => <AccessRow key={a.id} agent={a} level={access[a.id]} onSet={(l) => set(a.id, l)} />)}
            </div>
          ) : (
            <p className="text-sm text-(--muted) py-2">Geen agent heeft toegang. Geef toegang via <a href="/settings/agents" className="underline underline-offset-2 hover:text-(--text)">Instellingen &gt; Agents &gt; Koppelingen</a>.</p>
          )}
          <p className="text-xs text-(--muted) pt-2 pb-1">Een agent heeft toegang zodra je hem bij Instellingen &gt; Agents &gt; Koppelingen aanzet; standaard mag hij alleen lezen. Lezen: alleen bekijken. Lezen en schrijven: ook wijzigen. Afgedwongen: een agent zonder toegang krijgt het token niet en wordt geblokkeerd, ook als hulpagent in de gewone chat. Jouw eigen Claude houdt volledige toegang.</p>
        </div>
      </div>
    </div>
  );
}

type Adding = Kind | 'm365';

export default function M365Page() {
  const [tenants, setTenants] = useState<Tenant[] | null>(null);
  const [login, setLogin] = useState<Login | null>(null);
  const [state, setState] = useState<'idle' | 'waiting' | 'done' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const [agents, setAgents] = useState<AgentDef[]>([]);
  const mail = usePersonalMail();
  const [pickOpen, setPickOpen] = useState(false);
  const [adding, setAdding] = useState<Adding | null>(null);
  const [shown, setShown] = useState<Adding | null>(null); // keeps the flow rendered while it folds away
  const seen = useRef<Set<string> | null>(null);

  const load = () => api<{ tenants: Tenant[] }>('/tenants').then((r) => setTenants(r.tenants)).catch((e) => { setState('error'); setMessage(e.message); });
  useEffect(() => { agentsApi.list().then((r) => setAgents(r.agents.filter((a) => !a.shared_by))).catch(() => undefined); }, []);
  useEffect(() => { void load(); return () => { if (timer.current) clearInterval(timer.current); }; }, []);
  useEffect(() => {
    if (adding) { setShown(adding); return; }
    const t = setTimeout(() => setShown(null), 350);
    return () => clearTimeout(t);
  }, [adding]);

  // Items present at first load do not pop in; later arrivals do.
  const ids = tenants && mail.list ? [...tenants.map((t) => t.id), ...mail.list.map((c) => c.id)] : null;
  if (ids && !seen.current) seen.current = new Set(ids);
  const fresh = (id: string) => !!seen.current && !seen.current.has(id);

  function stopLogin() { if (timer.current) clearInterval(timer.current); setLogin(null); }

  async function start() {
    setMessage(''); setState('waiting'); setAdding('m365'); setPickOpen(false);
    try {
      const l = await api<Login>('/login', { method: 'POST' });
      setLogin(l);
      if (timer.current) clearInterval(timer.current);
      timer.current = setInterval(async () => {
        const s = await api<{ status: string; message: string | null; tenantName: string | null }>('/login').catch(() => null);
        if (!s || s.status === 'pending') return;
        if (timer.current) clearInterval(timer.current);
        if (s.status === 'done') { setState('done'); setMessage(`${s.tenantName} is gekoppeld.`); setLogin(null); setAdding(null); void load(); }
        else { setState('error'); setMessage(s.message ?? 'Inloggen mislukt.'); setLogin(null); setAdding(null); }
      }, 2500);
    } catch (e) {
      setState('error'); setMessage((e as Error).message); setAdding(null);
    }
  }

  function cancelAdd() { stopLogin(); setState('idle'); setAdding(null); }

  function choose(k: Adding) {
    setMessage(''); mail.setBack(null); stopLogin(); setState('idle');
    if (k === 'm365') { void start(); return; }
    setPickOpen(false); setAdding(k);
  }

  async function remove(t: Tenant) {
    if (!confirm(`Koppeling met ${t.config.tenantName} verwijderen?`)) return;
    await api(`/tenants/${t.id}`, { method: 'DELETE' }).catch(() => undefined);
    void load();
  }

  const options: { k: Adding; tint: string; icon: React.ReactNode; label: string; hint: string }[] = [
    { k: 'm365', tint: 'bg-sky-600', icon: M365_ICON, label: 'Microsoft 365', hint: 'Werk of school, via apparaatcode' },
    ...KIND_LIST.map((k) => ({ k: k as Adding, tint: KINDS[k].tint, icon: KINDS[k].icon, label: k === 'icloud' ? 'iCloud' : KINDS[k].label,
      hint: { icloud: 'Met app-specifiek wachtwoord', gmail: 'Inloggen met Google', outlook: 'Hotmail of Live, alleen lezen', imap: 'IMAP en optioneel SMTP' }[k] })),
  ];
  const order: Adding[] = ['m365', 'icloud', 'gmail', 'outlook', 'imap'];
  options.sort((a, b) => order.indexOf(a.k) - order.indexOf(b.k));
  const empty = tenants?.length === 0 && mail.list?.length === 0;

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 flex-wrap">
        <div className="flex-1 min-w-0">
          <h1 className="text-xl font-semibold text-(--text)">E-mail</h1>
          <p className="text-sm text-(--muted) mt-1">Al je mailkoppelingen op één plek. Claude leest, zoekt en maakt concepten; versturen zet je per mailbox aan. Agents hebben standaard geen toegang. Verwijderen doet Claude nooit.</p>
        </div>
        <button type="button" className="em-btn em-add is-prim max-sm:w-full" aria-expanded={pickOpen} onClick={() => { setPickOpen(!pickOpen); if (!pickOpen && adding) cancelAdd(); }}>
          <Svg><path d="M12 5v14M5 12h14" /></Svg>Toevoegen
        </button>
      </div>

      <div className={clsx('ll-fold', !pickOpen && 'is-shut')}>
        <div>
          <div className="em-pick" inert={!pickOpen}>
            <h2 className="text-[13px] font-semibold text-(--text) mb-2 ml-1">Wat wil je koppelen?</h2>
            <div className="em-grid">
              {options.map((o, i) => (
                <button key={o.k} type="button" className="em-opt" style={{ '--i': i } as React.CSSProperties} onClick={() => choose(o.k)}>
                  <span className={clsx('em-tile', o.tint)}><Svg className="w-[18px] h-[18px]">{o.icon}</Svg></span>
                  <span className="min-w-0"><b className="block text-sm font-semibold text-(--text)">{o.label}</b><span className="text-xs text-(--muted)">{o.hint}</span></span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className={clsx('ll-fold', !adding && 'is-shut')}>
        <div>
          {shown === 'm365' && (
            <section className="em-pick space-y-3" inert={!adding}>
              <div className="flex items-center gap-3">
                <span className="em-tile bg-sky-600"><Svg className="w-[18px] h-[18px]">{M365_ICON}</Svg></span>
                <h2 className="flex-1 min-w-0 text-sm font-semibold text-(--text)">Microsoft 365 koppelen</h2>
                <button type="button" onClick={cancelAdd} className="em-btn">Annuleren</button>
              </div>
              {!login ? (
                <p className="text-sm text-(--muted) flex items-center gap-2"><span className="w-2 h-2 rounded-full bg-(--accent) animate-pulse" />Even geduld…</p>
              ) : (
                <div className="space-y-3 pop-in">
                  <p className="text-sm text-(--text)">1. Open <a className="text-(--accent) underline" href={login.verificationUri} target="_blank" rel="noreferrer">{login.verificationUri.replace('https://', '')}</a> en vul deze code in:</p>
                  <button
                    onClick={() => { void navigator.clipboard.writeText(login.userCode); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
                    className="w-full rounded-xl border border-dashed border-(--border) py-4 font-mono text-2xl tracking-[0.3em] text-(--text) hover:bg-(--bg)/50 transition-colors active:scale-[0.99]"
                    title="Kopiëren"
                  >
                    {login.userCode}
                    <span className="block text-xs font-sans tracking-normal text-(--muted) mt-1">{copied ? 'Gekopieerd' : 'Klik om te kopiëren'}</span>
                  </button>
                  <p className="text-sm text-(--text)">2. Log in met een beheerder van de tenant en geef toestemming (ook namens de organisatie). Na nieuwe rechten de tenant opnieuw koppelen.</p>
                  <p className="text-xs text-(--muted) flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-(--accent) animate-pulse" />
                    Wacht op je login · code geldig tot {new Date(login.expiresAt).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })}
                  </p>
                </div>
              )}
            </section>
          )}
          {shown && shown !== 'm365' && (
            <div inert={!adding}>
              <MailForm key={shown} kind={shown} onCancel={cancelAdd}
                onAdded={(text) => { setState('done'); setMessage(text); setAdding(null); void mail.load(); }} />
            </div>
          )}
        </div>
      </div>

      <div className={clsx('ll-fold', !message && !mail.back && 'is-shut')}>
        <div>
          <div className={clsx('rounded-lg px-4 py-3 text-sm border', (mail.back ? mail.back.ok : state !== 'error') ? 'bg-green-500/10 border-green-500/30 text-green-600 dark:text-green-500' : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-400')}>
            {mail.back ? mail.back.text : message}
          </div>
        </div>
      </div>

      <section className="em-list">
        {tenants === null || mail.list === null ? <p className="px-4 py-4 text-sm text-(--muted)">Laden…</p> : null}
        {empty && <p className="px-4 py-4 text-sm text-(--muted)">Nog geen mailkoppelingen. Kies Toevoegen om te beginnen.</p>}
        {tenants?.map((t) => {
          const err = t.test_status === 'error';
          const n = agents.filter((a) => t.config.agent_access?.[a.id]).length;
          return (
            <MailItem key={t.id} tint="bg-sky-600" icon={M365_ICON} name={t.config.tenantName} label="Microsoft 365" fresh={fresh(t.id)}
              tone={err ? 'err' : 'ok'} status={err ? (t.test_message ?? 'Opnieuw inloggen nodig') : `${t.config.account} · ${n} ${n === 1 ? 'agent' : 'agents'}`}>
              <p className="text-xs text-(--muted) pb-2 break-all">{t.config.account} · {t.config.tenantId}</p>
              {!err && t.test_message && <p className="text-xs text-amber-700 dark:text-amber-500 pb-2">{t.test_message}</p>}
              <AgentAccess tenant={t} agents={agents} onSaved={() => void load()} />
              <div className="em-acts flex flex-wrap gap-2 pt-3 border-t border-(--border)">
                <button type="button" onClick={() => void start()} disabled={state === 'waiting'} className="em-btn"><Svg><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5" /></Svg>Opnieuw inloggen</button>
                <span className="em-sp flex-1" />
                <button type="button" onClick={() => void remove(t)} className="em-btn text-red-700 dark:text-red-400"><Svg><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></Svg>Verwijderen</button>
              </div>
            </MailItem>
          );
        })}
        {mail.list?.map((c) => <MailRow key={c.id} conn={c} agents={agents} onChange={() => void mail.load()} fresh={fresh(c.id)} />)}
      </section>
    </div>
  );
}
