'use client';

import { useEffect, useRef, useState, FormEvent } from 'react';
import clsx from 'clsx';
import { connectors as connApi, type AgentDef } from '@/lib/api';
import { AgentAvatar } from '@/components/chat/AgentBubble';
import type { Connector } from '@/types';
import MailItem, { Svg, type MailTone } from './MailItem';

/** Personal mailboxes (iCloud, own IMAP: password; Gmail: Google login or app password; Outlook.com: Microsoft login).
 * Claude: read, search, move, flag, drafts; sending only with the owner's switch and a daily limit (not Outlook.com); never delete. */
export type Kind = 'icloud' | 'gmail' | 'imap' | 'outlook';
export const KINDS: Record<Kind, { label: string; tint: string; icon: React.ReactNode; userLabel?: string; placeholder?: string; help?: { text: string; href: string } }> = {
  icloud: {
    label: 'iCloud Mail', tint: 'bg-slate-500', userLabel: 'Apple-ID', placeholder: 'naam@icloud.com',
    help: { text: 'App-specifiek wachtwoord maken', href: 'https://account.apple.com/account/manage' },
    icon: <path d="M7 18a4.5 4.5 0 0 1-.5-9 6 6 0 0 1 11.4 1.6A3.7 3.7 0 0 1 17.5 18z" />,
  },
  gmail: {
    label: 'Gmail', tint: 'bg-red-500', userLabel: 'Gmail-adres', placeholder: 'naam@gmail.com',
    help: { text: 'App-wachtwoord maken (vraagt verificatie in 2 stappen)', href: 'https://myaccount.google.com/apppasswords' },
    icon: <><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="m3.5 7 8.5 6.5 8.5-6.5" /><path d="M3.5 18.5 10 12M20.5 18.5 14 12" /></>,
  },
  imap: {
    label: 'Eigen server', tint: 'bg-teal-600', userLabel: 'Gebruikersnaam', placeholder: 'naam@domein.nl',
    icon: <><rect x="4" y="4" width="16" height="7" rx="1.8" /><rect x="4" y="13" width="16" height="7" rx="1.8" /><path d="M8 7.5h.01M8 16.5h.01" /></>,
  },
  outlook: {
    label: 'Outlook.com', tint: 'bg-blue-600',
    icon: <><rect x="3" y="5" width="18" height="14" rx="2.5" /><circle cx="9" cy="12" r="3" /><path d="M14 9h4M14 12h4M14 15h4" /></>,
  },
};
export const KIND_LIST = Object.keys(KINDS) as Kind[];
export const isKind = (t: string): t is Kind => t in KINDS;

export const SENDABLE: Kind[] = ['icloud', 'gmail', 'imap', 'outlook'];

async function gmailApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/gmail/oauth/${path}`, { credentials: 'include', headers: { 'Content-Type': 'application/json' }, ...init });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}
async function googleLogin(connectorId?: string) {
  const r = await gmailApi<{ url: string }>('start', { method: 'POST', body: JSON.stringify(connectorId ? { connectorId } : {}) });
  window.location.href = r.url;
}

/** Sending switch + daily limit (config.send_enabled / send_limit). Only the owner sets this here; Claude cannot change it. */
function SendSettings({ conn, onSaved }: { conn: Connector; onSaved: () => void }) {
  const cfg = (conn.config ?? {}) as Record<string, unknown>;
  const [on, setOn] = useState(cfg.send_enabled === true);
  const [limit, setLimit] = useState(String(Number(cfg.send_limit) || 20));
  const [err, setErr] = useState('');
  const noSmtp = conn.type === 'imap' && !String(cfg.smtp_host ?? '').trim();
  const noScope = conn.type === 'outlook' && cfg.send_scope !== true;
  const blocked = noSmtp || noScope;
  async function save(next: Record<string, unknown>, undo: () => void) {
    setErr('');
    try { await connApi.update(conn.id, { config: { ...cfg, ...next } }); onSaved(); }
    catch (e) { undo(); setErr((e as Error).message || 'Opslaan mislukt'); }
  }
  function toggle() {
    if (blocked) return;
    const v = !on; setOn(v);
    void save({ send_enabled: v, send_limit: Number(limit) || 20 }, () => setOn(!v));
  }
  function saveLimit() {
    const n = Math.min(Math.max(Math.floor(Number(limit)) || 20, 1), 200);
    setLimit(String(n));
    if (n !== (Number(cfg.send_limit) || 20)) void save({ send_limit: n }, () => setLimit(String(Number(cfg.send_limit) || 20)));
  }
  return (
    <div className="em-sec">
      <div className="min-h-11 flex items-center gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-(--text)">Versturen toestaan</p>
          <p className="text-xs text-(--muted)">{noSmtp ? 'Vul eerst een SMTP-server in (verwijder en koppel opnieuw met SMTP).' : noScope ? 'Log eenmalig opnieuw in met Microsoft (Toevoegen > Outlook.com) om versturen toe te staan.' : on ? 'Claude mag namens jou versturen. Elke mail staat in Verzonden en in de auditlog.' : 'Uit: Claude maakt alleen concepten.'}</p>
        </div>
        <button type="button" role="switch" aria-checked={on} aria-label="Versturen toestaan" disabled={blocked} onClick={toggle} className={clsx('sp-sw shrink-0 disabled:opacity-40', on && 'sp-sw-on')}><i /></button>
      </div>
      <div className={clsx('ll-fold', !on && 'is-shut')}>
        <div>
          <label className="flex items-center gap-3 pb-2">
            <span className="flex-1 text-sm text-(--text)">Maximaal per dag</span>
            <input type="number" min={1} max={200} inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} onBlur={saveLimit}
              onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} className="pf-field w-20! text-right" />
          </label>
          <p className="text-xs text-(--muted) pb-1">Bij het bereiken stopt versturen tot morgen en krijg je een melding.</p>
        </div>
      </div>
      <div className={clsx('ll-fold', !err && 'is-shut')}><div><p className="text-xs text-red-700 dark:text-red-400 pb-1">{err}</p></div></div>
    </div>
  );
}

async function outlookApi<T>(init?: RequestInit): Promise<T> {
  const res = await fetch('/api/outlook/login', { credentials: 'include', headers: { 'Content-Type': 'application/json' }, ...init });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

/** Agent chips (config.agent_ids): saved at once; empty = only your own Claude. */
function AgentPick({ conn, agents, onSaved }: { conn: Connector; agents: AgentDef[]; onSaved: () => void }) {
  const [ids, setIds] = useState<string[]>(Array.isArray(conn.config?.agent_ids) ? (conn.config.agent_ids as string[]) : []);
  const [err, setErr] = useState(false);
  async function toggle(id: string) {
    const prev = ids;
    const next = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
    setIds(next); setErr(false);
    try { await connApi.update(conn.id, { config: { ...(conn.config ?? {}), agent_ids: next } }); onSaved(); }
    catch { setIds(prev); setErr(true); setTimeout(() => setErr(false), 4000); }
  }
  if (!agents.length) return null;
  return (
    <div className="em-sec">
      <p className="text-sm font-semibold text-(--text)">Agents met toegang</p>
      <p className="text-xs text-(--muted)">Leeg = alleen jouw eigen Claude. Een agent zonder vinkje krijgt geen token voor deze mailbox.</p>
      <div className="flex flex-wrap gap-2 mt-2">
        {agents.map((a) => {
          const on = ids.includes(a.id);
          return (
            <button type="button" key={a.id} aria-pressed={on} onClick={() => void toggle(a.id)}
              className={`min-h-9 flex items-center gap-2 pl-1 pr-3 py-1 rounded-full border text-sm transition-all duration-200 ${on ? 'border-(--accent) bg-(--accent)/10 text-(--text)' : 'border-(--border) text-(--muted) hover:text-(--text) hover:border-(--accent)/50'}`}>
              <AgentAvatar name={a.name} avatar={a.avatar} color={a.color} className="w-6 h-6 text-[10px]" />
              {a.name}
            </button>
          );
        })}
      </div>
      <div className={clsx('ll-fold', !err && 'is-shut')}><div><p className="text-xs text-red-700 dark:text-red-400 pt-1">Opslaan mislukt, probeer opnieuw</p></div></div>
    </div>
  );
}

function MailRow({ conn, agents, onChange, fresh }: { conn: Connector; agents: AgentDef[]; onChange: () => void; fresh?: boolean }) {
  const kind = conn.type as Kind;
  const k = KINDS[kind];
  const [busy, setBusy] = useState<'' | 'test' | 'del'>('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [sure, setSure] = useState(false);
  const account = String(conn.config?.account ?? conn.config?.user ?? '');
  const failed = note ? !note.ok : conn.test_status === 'error';
  const oauth = kind === 'gmail' && conn.config?.auth === 'oauth';
  const sendable = SENDABLE.includes(kind);
  const sendOn = sendable && conn.config?.send_enabled === true && !(kind === 'imap' && !String(conn.config?.smtp_host ?? '').trim()) && !(kind === 'outlook' && conn.config?.send_scope !== true);
  const limit = Math.min(Math.max(Math.floor(Number(conn.config?.send_limit) || 20), 1), 200);
  let tone: MailTone = sendOn ? 'ok' : 'read';
  let status = sendOn ? `Versturen aan · max ${limit} per dag` : 'Alleen lezen';
  if (failed) {
    tone = 'err';
    const why = note && !note.ok ? note.text : conn.test_message;
    status = kind === 'outlook' && !why ? 'Login verlopen' : why ? `Test mislukt · ${why}` : 'Test mislukt';
  }
  async function test() {
    setBusy('test'); setNote(null);
    try { const r = await connApi.test(conn.id); setNote({ ok: r.ok, text: r.message }); }
    catch (e) { setNote({ ok: false, text: (e as Error).message }); }
    setBusy('');
  }
  async function remove() {
    setBusy('del');
    try { await connApi.delete(conn.id); onChange(); } catch (e) { setNote({ ok: false, text: (e as Error).message }); setBusy(''); }
  }
  return (
    <MailItem tint={k.tint} icon={k.icon} name={account || conn.name} label={k.label} tone={tone} status={status} fresh={fresh}>
      {sendable && <SendSettings conn={conn} onSaved={onChange} />}
      <AgentPick conn={conn} agents={agents} onSaved={onChange} />
      <div className={clsx('ll-fold', !note && 'is-shut')}>
        <div><p className={clsx('text-xs pb-2', note?.ok ? 'text-green-600 dark:text-green-500' : 'text-red-700 dark:text-red-400')}>{note?.text}</p></div>
      </div>
      <div className="em-acts flex flex-wrap gap-2 pt-3 border-t border-(--border)">
        <button type="button" onClick={() => void test()} disabled={!!busy} className="em-btn"><Svg><path d="m5 12 5 5 9-10" /></Svg>{busy === 'test' ? 'Testen…' : 'Testen'}</button>
        {oauth && <button type="button" onClick={() => void googleLogin(conn.id).catch((e: Error) => setNote({ ok: false, text: e.message }))} className="em-btn"><Svg><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5" /></Svg>Opnieuw inloggen met Google</button>}
        {kind === 'outlook' && failed && <p className="basis-full text-xs text-(--muted)">Login verlopen: voeg Outlook.com opnieuw toe via Toevoegen.</p>}
        <span className="em-sp flex-1" />
        {sure ? (
          <span className="flex items-center gap-1 pop-in">
            <button type="button" onClick={() => void remove()} disabled={busy === 'del'} className="em-btn text-red-700 dark:text-red-400">{busy === 'del' ? 'Bezig…' : 'Zeker?'}</button>
            <button type="button" onClick={() => setSure(false)} className="em-btn">Nee</button>
          </span>
        ) : (
          <button type="button" onClick={() => setSure(true)} className="em-btn text-red-700 dark:text-red-400"><Svg><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></Svg>Verwijderen</button>
        )}
      </div>
    </MailItem>
  );
}

/** Add form for one chosen provider: app password (iCloud, Gmail, own server) or Microsoft login (Outlook.com). Parent keys it by kind. */
export function MailForm({ kind, onAdded, onCancel }: { kind: Kind; onAdded: (text: string) => void; onCancel: () => void }) {
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  const [srv, setSrv] = useState({ host: '', port: '993', tls: 'ssl', email: '', smtpHost: '', smtpPort: '587', smtpTls: 'starttls' });
  const [googleOk, setGoogleOk] = useState(false);
  const [appPw, setAppPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [login, setLogin] = useState<{ userCode: string; verificationUri: string; expiresAt: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);
  useEffect(() => { gmailApi<{ configured: boolean }>('status').then((r) => setGoogleOk(r.configured)).catch(() => setGoogleOk(false)); }, []);
  const reset = () => { setUser(''); setPass(''); setAppPw(false); setSrv({ host: '', port: '993', tls: 'ssl', email: '', smtpHost: '', smtpPort: '587', smtpTls: 'starttls' }); setLogin(null); setBusy(false); if (timer.current) clearInterval(timer.current); };

  async function saveImap(e: FormEvent) {
    e.preventDefault();
    if (kind === 'outlook') return;
    const own = kind === 'imap';
    const u = user.trim(), p = own ? pass : pass.replace(/\s+/g, '');
    if (!u || !p) { setMsg({ ok: false, text: `${KINDS[kind].userLabel} en ${own ? 'wachtwoord' : 'app-wachtwoord'} zijn verplicht` }); return; }
    if (own && !srv.host.trim()) { setMsg({ ok: false, text: 'IMAP-server is verplicht' }); return; }
    const config: Record<string, unknown> = own
      ? { user: u, host: srv.host.trim(), port: Number(srv.port), tls: srv.tls, email: (srv.email.trim() || (u.includes('@') ? u : '')),
          ...(srv.smtpHost.trim() ? { smtp_host: srv.smtpHost.trim(), smtp_port: Number(srv.smtpPort), smtp_tls: srv.smtpTls } : {}), send_enabled: false, agent_ids: [] }
      : { user: u, send_enabled: false, agent_ids: [] };
    setBusy(true); setMsg(null);
    try {
      const label = own ? `${u}${u.includes('@') ? '' : `@${srv.host.trim()}`}` : u;
      const r = await connApi.create({ name: `${KINDS[kind].label} ${label}`.slice(0, 255), type: kind, config, credentials: { password: p } }) as { connector?: { id: string } };
      const id = r.connector?.id;
      const t = id ? await connApi.test(id).catch((er: Error) => ({ ok: false, message: er.message })) : { ok: true, message: '' };
      if (!t.ok && id) {
        await connApi.delete(id).catch(() => undefined);
        setMsg({ ok: false, text: t.message || 'Inloggen mislukt' });
      } else {
        reset(); onAdded(`${u} is gekoppeld.`);
      }
    } catch (er) { setMsg({ ok: false, text: (er as Error).message }); }
    setBusy(false);
  }

  async function startOutlook() {
    setBusy(true); setMsg(null);
    try {
      const l = await outlookApi<{ userCode: string; verificationUri: string; expiresAt: string }>({ method: 'POST' });
      setLogin(l);
      if (timer.current) clearInterval(timer.current);
      timer.current = setInterval(async () => {
        const s = await outlookApi<{ status: string; message: string | null; account: string | null }>().catch(() => null);
        if (!s || s.status === 'pending') return;
        if (timer.current) clearInterval(timer.current);
        if (s.status === 'done') { reset(); onAdded(`${s.account} is gekoppeld.`); }
        else { setMsg({ ok: false, text: s.message ?? 'Inloggen mislukt.' }); setLogin(null); setBusy(false); }
      }, 2500);
    } catch (er) { setMsg({ ok: false, text: (er as Error).message }); setBusy(false); }
  }

  return (
    <section className="em-pick space-y-3">
      <div className="flex items-center gap-3">
        <span className={clsx('em-tile', KINDS[kind].tint)}><Svg className="w-[18px] h-[18px]">{KINDS[kind].icon}</Svg></span>
        <h2 className="flex-1 min-w-0 text-sm font-semibold text-(--text)">{KINDS[kind].label} koppelen</h2>
        <button type="button" onClick={onCancel} className="em-btn">Annuleren</button>
      </div>

      <div>
        <div>
          {kind !== 'outlook' && (
            <form onSubmit={saveImap} className="space-y-3 pt-1">
              {kind === 'gmail' && googleOk && (
                <div className="flex items-center justify-between gap-4">
                  <p className="text-sm text-(--muted)">Log in bij Google en kom vanzelf terug. Google toont mogelijk &quot;app niet geverifieerd&quot;: kies Geavanceerd en ga door.</p>
                  <button type="button" onClick={() => { setBusy(true); void googleLogin().catch((e: Error) => { setMsg({ ok: false, text: e.message }); setBusy(false); }); }} disabled={busy}
                    className="em-btn is-prim shrink-0">{busy ? 'Even geduld…' : 'Inloggen met Google'}</button>
                </div>
              )}
              {kind === 'gmail' && googleOk && (
                <button type="button" onClick={() => setAppPw(!appPw)} aria-expanded={appPw} className="text-xs text-(--muted) hover:text-(--text) underline underline-offset-2">{appPw ? 'Verberg app-wachtwoord' : 'Liever met een app-wachtwoord'}</button>
              )}
              <div className={clsx('ll-fold', kind === 'gmail' && googleOk && !appPw && 'is-shut')}>
              <div className="space-y-3">
              {kind === 'imap' && (
                <div className="grid grid-cols-[1fr_5.5rem_7rem] gap-2 pop-in">
                  <label className="block"><span className="text-xs text-(--muted)">IMAP-server</span>
                    <input value={srv.host} onChange={(e) => setSrv({ ...srv, host: e.target.value })} placeholder="mail.domein.nl" autoComplete="off" className="pf-field mt-1" /></label>
                  <label className="block"><span className="text-xs text-(--muted)">Poort</span>
                    <select value={srv.port} onChange={(e) => setSrv({ ...srv, port: e.target.value, tls: e.target.value === '143' ? 'starttls' : 'ssl' })} className="pf-field mt-1"><option>993</option><option>143</option></select></label>
                  <label className="block"><span className="text-xs text-(--muted)">Beveiliging</span>
                    <select value={srv.tls} onChange={(e) => setSrv({ ...srv, tls: e.target.value })} className="pf-field mt-1"><option value="ssl">SSL/TLS</option><option value="starttls">STARTTLS</option></select></label>
                </div>
              )}
              <label className="block">
                <span className="text-xs text-(--muted)">{KINDS[kind].userLabel}</span>
                <input type={kind === 'imap' ? 'text' : 'email'} autoComplete="off" value={user} onChange={(e) => setUser(e.target.value)} placeholder={KINDS[kind].placeholder} className="pf-field mt-1" />
              </label>
              <label className="block">
                <span className="text-xs text-(--muted)">{kind === 'imap' ? 'Wachtwoord' : 'App-wachtwoord (niet je gewone wachtwoord)'}</span>
                <input type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} className="pf-field mt-1" />
              </label>
              {kind === 'imap' && (
                <div className="space-y-3 pop-in">
                  <label className="block"><span className="text-xs text-(--muted)">E-mailadres (afzender, als de gebruikersnaam geen adres is)</span>
                    <input type="email" value={srv.email} onChange={(e) => setSrv({ ...srv, email: e.target.value })} placeholder="naam@domein.nl" autoComplete="off" className="pf-field mt-1" /></label>
                  <div className="grid grid-cols-[1fr_5.5rem_7rem] gap-2">
                    <label className="block"><span className="text-xs text-(--muted)">SMTP-server (optioneel)</span>
                      <input value={srv.smtpHost} onChange={(e) => setSrv({ ...srv, smtpHost: e.target.value })} placeholder="smtp.domein.nl" autoComplete="off" className="pf-field mt-1" /></label>
                    <label className="block"><span className="text-xs text-(--muted)">Poort</span>
                      <select value={srv.smtpPort} onChange={(e) => setSrv({ ...srv, smtpPort: e.target.value, smtpTls: e.target.value === '465' ? 'ssl' : 'starttls' })} className="pf-field mt-1"><option>587</option><option>465</option><option>25</option><option>2525</option></select></label>
                    <label className="block"><span className="text-xs text-(--muted)">Beveiliging</span>
                      <select value={srv.smtpTls} onChange={(e) => setSrv({ ...srv, smtpTls: e.target.value })} className="pf-field mt-1"><option value="starttls">STARTTLS</option><option value="ssl">SSL/TLS</option></select></label>
                  </div>
                  <p className="text-xs text-(--muted)">SMTP gebruikt dezelfde login als IMAP. Zonder SMTP kan Claude alleen concepten maken.</p>
                </div>
              )}
              {KINDS[kind].help && (
                <a href={KINDS[kind].help!.href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-(--accent) underline underline-offset-2">
                  {KINDS[kind].help!.text}
                  <Svg className="w-3 h-3"><path d="M7 17 17 7M8 7h9v9" /></Svg>
                </a>
              )}
              <div className="flex justify-end">
                <button type="submit" disabled={busy} className="em-btn is-prim">{busy ? 'Verbinden…' : 'Koppelen'}</button>
              </div>
              </div>
              </div>
            </form>
          )}
        </div>
      </div>

      <div>
        <div>
          {kind !== 'outlook' ? null : !login ? (
            <div className="flex items-center justify-between gap-4 pt-1">
              <p className="text-sm text-(--muted)">Voor Outlook.com, Hotmail en Live: lezen, zoeken, concepten en (als je het aanzet) versturen. Werk- of schoolaccounts koppel je als Microsoft 365.</p>
              <button onClick={() => void startOutlook()} disabled={busy} className="em-btn is-prim shrink-0">
                {busy ? 'Even geduld…' : 'Inloggen met Microsoft'}
              </button>
            </div>
          ) : (
            <div className="space-y-3 pt-1 pop-in">
              <p className="text-sm text-(--text)">1. Open <a className="text-(--accent) underline" href={login.verificationUri} target="_blank" rel="noreferrer">{login.verificationUri.replace('https://', '')}</a> en vul deze code in:</p>
              <button onClick={() => { void navigator.clipboard.writeText(login.userCode); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
                className="w-full rounded-xl border border-dashed border-(--border) py-4 font-mono text-2xl tracking-[0.3em] text-(--text) hover:bg-(--bg)/50 transition-colors active:scale-[0.99]" title="Kopiëren">
                {login.userCode}
                <span className="block text-xs font-sans tracking-normal text-(--muted) mt-1">{copied ? 'Gekopieerd' : 'Klik om te kopiëren'}</span>
              </button>
              <p className="text-sm text-(--text)">2. Log in met je Outlook.com-account en sta toegang tot je mail toe.</p>
              <p className="text-xs text-(--muted) flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-(--accent) animate-pulse" />
                Wacht op je login · code geldig tot {new Date(login.expiresAt).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })}
              </p>
            </div>
          )}
        </div>
      </div>

      <div className={clsx('ll-fold', !msg && 'is-shut')}>
        <div>
          <div className={clsx('rounded-lg px-4 py-3 text-sm border', msg?.ok ? 'bg-green-500/10 border-green-500/30 text-green-500' : 'bg-red-500/10 border-red-500/30 text-red-400')}>{msg?.text}</div>
        </div>
      </div>
    </section>
  );
}

/** Personal mailboxes list + the ?gmail= return banner. */
export function usePersonalMail() {
  const [list, setList] = useState<Connector[] | null>(null);
  const load = () => connApi.list().then((r) => setList(r.connectors.filter((c) => isKind(c.type as string)))).catch(() => setList([]));
  const [back, setBack] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    void load();
    const q = new URLSearchParams(window.location.search);
    const g = q.get('gmail');
    if (g) {
      setBack({ ok: g === 'ok', text: q.get('msg') || (g === 'ok' ? 'Gmail gekoppeld' : 'Inloggen met Google mislukt') });
      q.delete('gmail'); q.delete('msg');
      window.history.replaceState(null, '', `${window.location.pathname}${q.toString() ? `?${q}` : ''}`);
      const t = setTimeout(() => setBack(null), 8000);
      return () => clearTimeout(t);
    }
  }, []);
  return { list, load, back, setBack };
}

export { MailRow };
