'use client';

import { useState, useEffect, useRef, FormEvent, Suspense } from 'react';
import EmptyState from '@/components/ui/EmptyState';
import { NavIcons } from '@/components/navItems';
import { useTranslations } from '@/lib/i18n';
import { connectors as connApi, agentsApi, type AgentDef } from '@/lib/api';
import { AgentAvatar } from '@/components/chat/AgentBubble';
import type { Connector } from '@/types';
import BrowserConnectorCard from '@/components/devices/BrowserConnectorCard';
import GoogleSearchConsoleCard, { GoogleLogo } from '@/components/GoogleSearchConsoleCard';
import GdapCard from '@/components/GdapCard';
import { ConfirmInline, IconBtn, Ico, PfHead } from '@/components/settings/ui';
import { api as devApi, ago, type Device } from '@/components/devices/shared';
import { Toggle } from '@/components/settings/SettingRow';

async function ninjaLogin(connectorId?: string) {
  const res = await fetch('/api/ninjaone/oauth/start', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(connectorId ? { connectorId } : {}) });
  const data = await res.json().catch(() => ({})) as { url?: string; error?: string };
  if (!res.ok || !data.url) throw new Error(data.error ?? `HTTP ${res.status}`);
  window.location.href = data.url;
}

const CONNECTOR_TYPES = [
  { value: 'git',    label: 'Git',       fields: [{ key: 'url',  label: 'Repository URL', type: 'text' }],                                                                credFields: [{ key: 'token', label: 'Access Token', type: 'password' }, { key: 'username', label: 'Gebruikersnaam', type: 'text' }] },
  { value: 'github', label: 'GitHub',    fields: [],                                                                                                                       credFields: [{ key: 'token', label: 'Token (github.com/settings/tokens)', type: 'password' }] },
  { value: 'ssh',    label: 'SSH',       fields: [{ key: 'host', label: 'Host', type: 'text' }, { key: 'port', label: 'Poort', type: 'number' }],                         credFields: [{ key: 'username', label: 'Gebruikersnaam', type: 'text' }, { key: 'password', label: 'Wachtwoord (of private key hieronder)', type: 'password', optional: true }, { key: 'private_key', label: 'Private key (optioneel, plak de hele sleutel)', type: 'textarea', optional: true }, { key: 'sudo_password', label: 'Sudo wachtwoord (optioneel)', type: 'password', optional: true }] },
  { value: 'sftp',   label: 'SFTP',      fields: [{ key: 'host', label: 'Host', type: 'text' }, { key: 'port', label: 'Poort (standaard 22)', type: 'number' }, { key: 'dir', label: 'Startmap (optioneel)', type: 'text' }], credFields: [{ key: 'username', label: 'Gebruikersnaam', type: 'text' }, { key: 'password', label: 'Wachtwoord (of private key hieronder)', type: 'password', optional: true }, { key: 'private_key', label: 'Private key (optioneel, plak de hele sleutel)', type: 'textarea', optional: true }] },
  { value: 'ftp',    label: 'FTP',       fields: [{ key: 'host', label: 'Host', type: 'text' }],                                                                          credFields: [{ key: 'username', label: 'Gebruikersnaam', type: 'text' }, { key: 'password', label: 'Wachtwoord', type: 'password' }] },
  { value: 'smb',    label: 'SMB/Samba', fields: [{ key: 'host', label: 'Host', type: 'text' }, { key: 'share', label: 'Share naam', type: 'text' }],                     credFields: [{ key: 'username', label: 'Gebruikersnaam', type: 'text' }, { key: 'password', label: 'Wachtwoord', type: 'password' }] },
  { value: 'focustrack', label: 'FocusTrack', fields: [{ key: 'url', label: 'Serveradres, bijv. https://focustrack.voorbeeld.nl', type: 'text' }],                         credFields: [{ key: 'key', label: 'Koppelingssleutel (AIO-site › API-sleutels › soort Koppeling)', type: 'password' }] },
  { value: 'ninjaone', label: 'NinjaOne', agents: true, fields: [
      { key: 'region', label: 'Regio / instance', type: 'select', options: [['eu', 'EU (eu.ninjarmm.com)'], ['app', 'Global (app.ninjarmm.com)'], ['ca', 'Canada (ca.ninjarmm.com)'], ['oc', 'Oceanië (oc.ninjarmm.com)'], ['us2', 'US2 (us2.ninjarmm.com)'], ['custom', 'Eigen URL']] },
      { key: 'url', label: 'Eigen URL, bijv. https://tenant.rmmservice.eu', type: 'text', onlyRegion: 'custom' }],
    credFields: [{ key: 'client_id', label: 'Client ID (NinjaOne › Beheer › Apps › API › Client app-ID)', type: 'text' }, { key: 'client_secret', label: 'Client Secret', type: 'password' }] },
  { value: 'agenthub', label: 'AgentHub', agents: true, fields: [{ key: 'url', label: 'Hub-adres (leeg = https://hub.example.com)', type: 'text' }, { key: 'ip', label: 'Intern IP van de hub (leeg = 172.21.16.55)', type: 'text' }], credFields: [{ key: 'token', label: 'Agent-token (AgentHub, scope purchase.intake)', type: 'password' }] },
  { value: 'm365app', label: 'Microsoft 365 (app: mailbox of OneDrive/SharePoint)', agents: true, fields: [{ key: 'target', label: 'Doel', type: 'select', options: [['mailbox', 'Mailbox'], ['drive', 'OneDrive/SharePoint (map)']] }, { key: 'tenantId', label: 'Tenant-ID (GUID)', type: 'text' }, { key: 'clientId', label: 'Client-ID van de Entra-app (GUID)', type: 'text' }, { key: 'mailbox', label: 'Mailbox, bijv. administratie@voorbeeld.nl', type: 'text', onlyTarget: 'mailbox' }, { key: 'siteId', label: 'Site-ID (bijv. host,guid,guid; of leeg met Drive-ID)', type: 'text', onlyTarget: 'drive' }, { key: 'driveId', label: 'Drive-ID (alternatief voor Site-ID)', type: 'text', onlyTarget: 'drive' }, { key: 'pathPrefix', label: 'Alleen deze map, bijv. Pocket/Conversations', type: 'text', onlyTarget: 'drive' }, { key: 'allowWrite', label: 'Schrijven toestaan (verwijderen kan nooit)', type: 'select', options: [['nee', 'Nee, alleen lezen'], ['ja', 'Ja, ook schrijven']], onlyTarget: 'drive' }], credFields: [{ key: 'client_secret', label: 'Client secret van de Entra-app', type: 'password' }] },
  { value: 'unifi', label: 'UniFi', agents: true, fields: [], credFields: [] },
  { value: 'snipeit', label: 'Snipe-IT', agents: true, fields: [], credFields: [] },
  { value: 'api', label: 'REST API', agents: true, fields: [], credFields: [] },
  { value: 'gripp', label: 'GRIPP', agents: true, fields: [], credFields: [{ key: 'token', label: 'API-token (GRIPP › Instellingen › API)', type: 'password' }] },
  { value: 'python', label: 'Python',    fields: [],                                                                                                                       credFields: [] },
  // eigen flow (inloggen of koppelcode), geen formulier
  { value: 'google-search-console', label: 'Google Search Console', fields: [], credFields: [] },
  { value: 'gdap', label: 'GDAP Helpdesk', fields: [], credFields: [] },
  { value: 'browser', label: 'Browser (Chrome)', fields: [], credFields: [] },
  { value: 'aio', label: 'AIO Dashboard', fields: [], credFields: [] },
] as const;
const SPECIAL_TYPES = ['google-search-console', 'gdap', 'browser', 'aio'];
// Stap 1: gegroepeerde tegels (binnen een groep alfabetisch). badge: wat er na kiezen volgt.
type Badge = 'google' | 'code';
const TILE_GROUPS: { title: string; items: { value: string; label: string; hint: string; code: string; badge?: Badge }[] }[] = [
  { title: 'Servers & bestanden', items: [
    { value: 'ftp', label: 'FTP', hint: 'Bestanden op een FTP-server', code: 'FTP' },
    { value: 'git', label: 'Git', hint: 'Een Git-repository via URL', code: 'GIT' },
    { value: 'github', label: 'GitHub', hint: 'Repo\'s met token', code: 'GH' },
    { value: 'sftp', label: 'SFTP', hint: 'Bestanden via SSH', code: 'SFT' },
    { value: 'smb', label: 'SMB/Samba', hint: 'Netwerkshare', code: 'SMB' },
    { value: 'ssh', label: 'SSH', hint: 'Shell en sudo op een server', code: 'SSH' },
  ] },
  { title: 'Microsoft & Google', items: [
    { value: 'google-search-console', label: 'Google Search Console', hint: 'SEO-gegevens, alleen lezen', code: 'G', badge: 'google' },
    { value: 'gdap', label: 'GDAP Helpdesk', hint: 'Helpdeskacties in klanttenants (CSP)', code: 'GD', badge: 'code' },
    { value: 'm365app', label: 'Microsoft 365', hint: 'Entra-app: mailbox of OneDrive/SharePoint', code: 'M365' },
  ] },
  { title: 'API\'s & apps', items: [
    { value: 'focustrack', label: 'FocusTrack', hint: 'Tijdregistratie', code: 'FT' },
    { value: 'gripp', label: 'GRIPP', hint: 'Projecten en uren', code: 'GRI' },
    { value: 'ninjaone', label: 'NinjaOne', hint: 'RMM-beheer', code: 'NIN' },
    { value: 'python', label: 'Python', hint: 'Scripts uitvoeren', code: 'PY' },
    { value: 'api', label: 'REST API', hint: 'Elke API met sleutel of token', code: 'API' },
    { value: 'snipeit', label: 'Snipe-IT', hint: 'Assetbeheer', code: 'SNI' },
    { value: 'agenthub', label: 'AgentHub', hint: 'Inkoop-intake', code: 'HUB' },
    { value: 'unifi', label: 'UniFi', hint: 'Netwerk, cloud of lokaal', code: 'UNI' },
  ] },
  { title: 'Apparaten & browsers', items: [
    { value: 'aio', label: 'AIO Dashboard', hint: 'AIO en FocusTrack bedienen', code: 'AIO', badge: 'code' },
    { value: 'browser', label: 'Browser (Chrome)', hint: 'Tabbladen lezen en bedienen', code: 'CHR', badge: 'code' },
  ] },
];
const TILE_META = Object.fromEntries(TILE_GROUPS.flatMap((g) => g.items).map((it) => [it.value, it]));
const BADGE_TEXT: Record<Badge, string> = { google: '↗ Google', code: 'Koppelcode' };
const CONN_KEY = 'cc.connForm';
const rowKey = (c: Connector) => (c.type === 'api' ? (c.config?.preset === 'unifi' ? 'unifi' : c.config?.preset === 'snipeit' ? 'snipeit' : 'api') : (c.type as string));
const isAio = (d: Device) => /^AIO/i.test(d.os_name ?? '');

const ChromeIcon = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z" />
  </svg>
);
const AioIcon = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9 4v16" /><path d="M13 9h4M13 13h4" />
  </svg>
);
/** "..." menu with Verwijderen (inline "Zeker?" inside the popover). Closes on outside click and Esc. */
function RowMenu({ name, onDelete, onRelogin }: { name: string; onDelete: () => void; onRelogin?: () => void }) {
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const close = () => { setClosing(true); setTimeout(() => { setOpen(false); setClosing(false); }, 150); };
  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { close(); ref.current?.querySelector<HTMLElement>('.pf-ico')?.focus(); } };
    document.addEventListener('mousedown', down); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  }, [open]);
  return (
    <span ref={ref} className="cn-menu">
      <IconBtn label={`${name}: meer acties`} onClick={() => (open ? close() : setOpen(true))}>{Ico.more}</IconBtn>
      {open && (
        <span className={`cn-pop pf-pop${closing ? ' closing' : ''}`} role="menu">
          {onRelogin && (
            <>
              <button type="button" role="menuitem" className="cn-item" onClick={() => { close(); onRelogin(); }}><span aria-hidden>↻</span>Opnieuw inloggen</button>
              <span className="cn-sep" role="separator" />
            </>
          )}
          <ConfirmInline prompt="Zeker?" onConfirm={() => { close(); onDelete(); }}
            trigger={(o) => <button type="button" role="menuitem" className="cn-item bad" onClick={o}>{Ico.trash}{onRelogin ? 'Ontkoppelen' : 'Verwijderen'}</button>} />
        </span>
      )}
    </span>
  );
}

type ConnectorTypeValue = (typeof CONNECTOR_TYPES)[number]['value'];

function ConnectorsPage() {
  const t = useTranslations('settings.connectors');
  const tCommon = useTranslations('common');
  const [list, setList] = useState<Connector[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [type, setType] = useState<ConnectorTypeValue>('git');
  const [step, setStep] = useState<'pick' | 'form'>('pick');
  const [q, setQ] = useState('');
  const [leaving, setLeaving] = useState(false);
  const goStep = (next: 'pick' | 'form', before?: () => void) => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const apply = () => { before?.(); setStep(next); setLeaving(false); };
    if (reduce) apply(); else { setLeaving(true); setTimeout(apply, 140); }
  };
  const [configVals, setConfigVals] = useState<Record<string, string>>({});
  const [credVals, setCredVals] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [testing, setTesting] = useState<string | null>(null);
  const [testMsg, setTestMsg] = useState<Record<string, { ok: boolean; msg: string }>>({});
  const [browsers, setBrowsers] = useState<Device[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [myAgents, setMyAgents] = useState<AgentDef[]>([]);
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [notes, setNotes] = useState('');
  const [adv, setAdv] = useState(false);
  const [ninjaOauth, setNinjaOauth] = useState(false);
  const [ninjaMode, setNinjaMode] = useState<null | 'api'>(null);
  const [ninjaBusy, setNinjaBusy] = useState(false);
  const scrollNinja = useRef(false);

  async function load() {
    try {
      const res = await connApi.list();
      setList(res.connectors.filter((c) => !['m365', 'icloud', 'gmail', 'imap', 'outlook'].includes(c.type as string))); // mailboxes live under E-mail
    } catch { /* ignore */ } finally { setLoaded(true); }
  }

  async function loadBrowsers() {
    try { const r = await devApi<{ devices: Device[] }>(''); setBrowsers(r.devices.filter((d) => d.os === 'browser')); } catch { /* ignore */ }
  }

  useEffect(() => {
    load(); loadBrowsers();
    fetch('/api/ninjaone/oauth/status', { credentials: 'include' }).then((r) => r.json()).then((d: { configured?: boolean }) => setNinjaOauth(!!d.configured)).catch(() => { /* ignore */ });
    const nq = new URLSearchParams(window.location.search);
    if (nq.get('ninjaone')) {
      const m = nq.get('msg') ?? '';
      if (nq.get('ninjaone') === 'ok') setNotice(m); else setError(m);
      scrollNinja.current = true;
      window.history.replaceState(null, '', window.location.pathname);
    }
    agentsApi.list().then((r) => setMyAgents(r.agents.filter((a) => !a.shared_by))).catch(() => { /* ignore */ });
    // terugkeer van Google-login: formulier met de Google-kaart openen zodat de melding zichtbaar is
    let back = !!new URLSearchParams(window.location.search).get('google');
    try { const st = JSON.parse(sessionStorage.getItem(CONN_KEY) || 'null'); if (st?.type === 'google-search-console' && Date.now() - st.at < 15 * 60_000) back = true; } catch { /* ignore */ }
    if (back) { setType('google-search-console'); setStep('form'); setShowForm(true); }
  }, []);
  const special = SPECIAL_TYPES.includes(type);
  useEffect(() => {
    if (!scrollNinja.current || !loaded) return;
    const el = document.querySelector<HTMLElement>('[data-ninja-row]');
    if (el) { scrollNinja.current = false; el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' }); }
  }, [list, loaded]);
  const ninjaAsk = type === 'ninjaone' && ninjaOauth && !editingId && ninjaMode === null;
  const ninjaOauthEdit = type === 'ninjaone' && !!editingId && configVals.auth === 'oauth';
  async function startNinjaOauth() {
    setNinjaBusy(true); setError('');
    try { await ninjaLogin(); } catch (e) { setError((e as Error).message); setNinjaBusy(false); }
  }

  const selectedType = CONNECTOR_TYPES.find((ct) => ct.value === type);

  function resetForm() {
    setName(''); setConfigVals({}); setCredVals({}); setAgentIds([]); setNotes(''); setAdv(false);
    setEditingId(null); setError('');
    setType('git'); setStep('pick'); setQ(''); setLeaving(false); try { sessionStorage.removeItem(CONN_KEY); } catch { /* ignore */ }
  }

  function pickType(value: string, label: string, isSpecial: boolean) {
    // vooringevulde naam; een bestaande naam krijgt een volgnummer
    let n = label, i = 2;
    while (!isSpecial && list.some((c) => c.name === n)) n = `${label} ${i++}`;
    if (value === 'google-search-console') { try { sessionStorage.setItem(CONN_KEY, JSON.stringify({ type: value, at: Date.now() })); } catch { /* ignore */ } }
    goStep('form', () => { setType(value as ConnectorTypeValue); setConfigVals({}); setCredVals({}); setAgentIds([]); setNotes(''); setAdv(false); setError(''); setNinjaMode(null); setName(isSpecial ? '' : n); });
  }

  function startEdit(conn: Connector) {
    if (conn.type === 'sudo') {
      // Legacy type — can't edit through new form. Suggest delete + recreate as SSH with sudo_password.
      setError('Oude sudo connector — verwijder en voeg toe aan een SSH connector via "Sudo wachtwoord" veld.');
      return;
    }
    setEditingId(conn.id);
    setNinjaMode('api');
    setName(conn.name);
    const isUnifi = conn.type === 'api' && conn.config?.preset === 'unifi';
    const isSnipe = conn.type === 'api' && conn.config?.preset === 'snipeit';
    setType((isUnifi ? 'unifi' : isSnipe ? 'snipeit' : conn.type) as ConnectorTypeValue);
    setAdv(false);
    const cfg: Record<string, string> = {};
    Object.entries(conn.config ?? {}).forEach(([k, v]) => { if (k !== 'agent_ids') cfg[k] = String(v ?? ''); });
    setAgentIds(Array.isArray(conn.config?.agent_ids) ? (conn.config.agent_ids as string[]) : []);
    if (conn.type === 'api') {
      cfg.preset_sel = isUnifi ? (conn.config?.variant === 'local' ? 'unifi-local' : 'unifi-cloud') : '';
      cfg.allow_self_signed = String(conn.config?.allow_self_signed === true);
      setNotes(conn.notes ?? '');
    }
    setConfigVals(cfg);
    setCredVals({}); // credentials never returned — empty means "keep existing"
    setStep('form'); setShowForm(true);
    setError('');
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (step === 'pick' && !editingId) return;
    setError('');
    try {
      const cfg: Record<string, unknown> = {};
      const credentials: Record<string, unknown> = {};
      selectedType?.fields.forEach((f) => { if (configVals[f.key]) cfg[f.key] = configVals[f.key]; });
      if (type === 'm365app') { cfg.target = configVals.target || 'mailbox'; if (cfg.target === 'mailbox') { delete cfg.siteId; delete cfg.driveId; delete cfg.pathPrefix; delete cfg.allowWrite; } else { delete cfg.mailbox; cfg.allowWrite = configVals.allowWrite || 'nee'; } cfg.agent_ids = agentIds; }
      if (type === 'ninjaone') { cfg.region = configVals.region || 'eu'; if (cfg.region !== 'custom') delete cfg.url; cfg.agent_ids = agentIds; if (configVals.auth === 'oauth') cfg.auth = 'oauth'; }
      if (type === 'api' || type === 'unifi' || type === 'snipeit') {
        const snipe = type === 'snipeit';
        const sel = type === 'unifi' ? (configVals.preset_sel || 'unifi-cloud') : '';
        const unifi = sel.startsWith('unifi');
        const auth = unifi ? 'header' : snipe ? 'bearer' : (configVals.auth_type || 'header');
        Object.assign(cfg, {
          preset: unifi ? 'unifi' : snipe ? 'snipeit' : '', variant: sel === 'unifi-local' ? 'local' : sel === 'unifi-cloud' ? 'cloud' : undefined,
          host: sel === 'unifi-local' || snipe ? configVals.host : undefined, base_url: unifi || snipe ? undefined : configVals.base_url,
          auth_type: auth, auth_name: auth === 'header' || auth === 'query' ? (unifi ? 'X-API-KEY' : configVals.auth_name) : undefined,
          access: configVals.access || 'read', blocked: configVals.blocked || '', docs_url: configVals.docs_url || '',
          allow_self_signed: sel === 'unifi-local' || (!unifi && configVals.allow_self_signed === 'true'), agent_ids: agentIds,
        });
        const keep: Record<string, string[]> = { header: ['value'], bearer: ['value'], query: ['value'], basic: ['username', 'password'], oauth2: ['client_id', 'client_secret', 'token_url', 'scope'] };
        keep[auth].forEach((k) => { if (credVals[k]) credentials[k] = credVals[k]; });
      }
      if (type === 'gripp' || type === 'agenthub' || type === 'm365app') cfg.agent_ids = agentIds;
      selectedType?.credFields.forEach((f) => { if (credVals[f.key]) credentials[f.key] = credVals[f.key]; });
      const extra = type === 'api' || type === 'unifi' || type === 'snipeit' ? { notes } : {};

      if (editingId) {
        // Edit: only send credentials if user filled at least one cred field
        const hasCreds = Object.keys(credentials).length > 0;
        await connApi.update(editingId, {
          name,
          config: cfg, ...extra,
          ...(hasCreds ? { credentials } : {}),
        });
        setNotice('Connector bijgewerkt');
      } else {
        await connApi.create({
          name, type: type === 'unifi' || type === 'snipeit' ? 'api' : type, config: cfg, ...extra,
          credentials: Object.keys(credentials).length > 0 ? credentials : undefined,
        });
        setNotice('Connector toegevoegd');
      }
      resetForm();
      setShowForm(false);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleTest(id: string) {
    setTesting(id);
    try {
      const res = await connApi.test(id);
      setTestMsg((m) => ({ ...m, [id]: { ok: res.ok, msg: res.message } }));
      // the test button shows the result right away (✓ / ✗)
      setList((prev) => prev.map((c) => (c.id === id ? { ...c, test_status: res.ok ? 'ok' : 'error' } : c)));
    } catch (err) {
      setTestMsg((m) => ({ ...m, [id]: { ok: false, msg: (err as Error).message } }));
      setList((prev) => prev.map((c) => (c.id === id ? { ...c, test_status: 'error' } : c)));
    } finally {
      setTesting(null);
    }
  }

  async function handleDelete(id: string) {
    try {
      await connApi.delete(id);
      setList((l) => l.filter((c) => c.id !== id));
    } catch { /* ignore */ }
  }

  return (
    <div className="pf">
      <PfHead title={t('title')} desc="Koppelingen waar Claude en agents mee werken.">
        <button onClick={() => { resetForm(); setShowForm(!showForm); }} className={`pf-btn${showForm ? '' : ' pri'}`}>
          {showForm ? tCommon('cancel') : t('add')}
        </button>
      </PfHead>

      {notice && (
        <div className="pf-note ok" role="status">
          {notice}
        </div>
      )}
      {error && (
        <div className="pf-note bad" role="alert">
          {error}
        </div>
      )}


      {showForm && (
        <form onSubmit={handleSubmit} className="pf-in mb-6 bg-(--input) border border-(--border) rounded-card p-4 space-y-3">
          {step === 'pick' && !editingId ? (
            <div key="pick" className={`cn-step${leaving ? ' is-out' : ' pf-in'} space-y-1`}>
              <p className="text-sm font-medium mb-2">Kies een type</p>
              <div className="cn-search">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
                <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoek een type" aria-label="Zoek een type" autoComplete="off"
                  onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); if (e.key === 'Escape' && q) { e.preventDefault(); e.stopPropagation(); setQ(''); } }} />
              </div>
              {(() => {
                const needle = q.trim().toLowerCase();
                let n = 0;
                const groups = TILE_GROUPS.map((g) => ({ ...g, items: g.items.filter((it) => !needle || `${it.label} ${it.hint} ${g.title}`.toLowerCase().includes(needle)) })).filter((g) => g.items.length > 0);
                const total = groups.reduce((a, g) => a + g.items.length, 0);
                return (
                  <>
                    <p className="sr-only" role="status" aria-live="polite">{total === 0 ? 'Geen types gevonden' : `${total} types`}</p>
                    {total === 0 && <p className="text-sm text-(--muted) pf-in mt-4">Geen type gevonden voor &ldquo;{q}&rdquo;.</p>}
                    {groups.map((g, gi) => (
                      <section key={g.title} aria-labelledby={`cn-g${gi}`}>
                        <h3 id={`cn-g${gi}`} className="cn-grp">{g.title}</h3>
                        <div className="cn-grid">
                          {g.items.map((it) => (
                            <button type="button" key={it.value} onClick={() => pickType(it.value, it.label, SPECIAL_TYPES.includes(it.value))}
                              className="cn-pick pf-in" style={{ '--i': Math.min(n++, 8) } as React.CSSProperties}>
                              <span className="conn-type" aria-hidden>{it.value === 'google-search-console' ? <GoogleLogo className="w-4 h-4" /> : it.value === 'browser' ? <ChromeIcon /> : it.value === 'aio' ? <AioIcon /> : it.code}</span>
                              <span className="cn-pick-t">
                                <span className="cn-pick-n">{it.label}</span>
                                <span className="cn-pick-h">{it.hint}</span>
                                {it.badge && <span className="cn-pick-b">{BADGE_TEXT[it.badge]}</span>}
                              </span>
                            </button>
                          ))}
                        </div>
                      </section>
                    ))}
                  </>
                );
              })()}
            </div>
          ) : (
          <div key="form" className={`cn-step${leaving ? ' is-out' : ' pf-in'} space-y-3`}>
          <div className="cn-head">
            <span className="conn-type" aria-hidden>{type === 'google-search-console' ? <GoogleLogo className="w-4 h-4" /> : type === 'browser' ? <ChromeIcon /> : type === 'aio' ? <AioIcon /> : (TILE_META[type]?.code ?? type.slice(0, 3).toUpperCase())}</span>
            <div className="cn-head-t">
              <b>{selectedType ? (TILE_META[type]?.label ?? selectedType.label) : ''}</b>
              <span>{editingId ? 'Connector bewerken' : 'Nieuwe connector'}</span>
            </div>
            {!editingId && (
              <button type="button" className="pf-btn link cn-back" onClick={() => (type === 'ninjaone' && ninjaOauth && ninjaMode === 'api' ? goStep('form', () => setNinjaMode(null)) : goStep('pick', () => setError('')))}>
                <span aria-hidden>‹ </span>Ander type
              </button>
            )}
          </div>

          {ninjaAsk ? (
            <div className="pf-in">
              <p className="text-[13px] text-(--muted) mb-2">Hoe wil je koppelen?</p>
              <div className="cn-ask">
                <button type="button" className="cn-opt pri" disabled={ninjaBusy} onClick={() => void startNinjaOauth()}>
                  <b>{ninjaBusy ? 'Bezig...' : 'OAuth2 ↗'}</b><span>Inloggen met je NinjaOne-account</span>
                </button>
                <button type="button" className="cn-opt" disabled={ninjaBusy} onClick={() => goStep('form', () => setNinjaMode('api'))}>
                  <b>API</b><span>Client-gegevens invullen</span>
                </button>
              </div>
            </div>
          ) : (<>
          <div className={special ? 'hidden' : ''}>
            <label className="pf-lbl">{t('name')}</label>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} required={!special}
              autoFocus={!editingId} onFocus={(e) => { if (!editingId) e.currentTarget.select(); }}
              className="pf-field"
              placeholder={t('namePlaceholder')} />
          </div>

          {type === 'google-search-console' && !editingId && (
            <p className="text-xs text-(--muted)">Je gaat naar Google om in te loggen en komt hier terug.</p>
          )}
          {type === 'google-search-console' && (
            <GoogleSearchConsoleCard embedded connected={list.some((c) => c.type === 'google-search-console')} onChanged={load} />
          )}
          {type === 'gdap' && !editingId && (
            <GdapCard connected={list.some((c) => c.type === 'gdap')} onChanged={() => { void load(); setShowForm(false); resetForm(); }} />
          )}
          {type === 'browser' && <BrowserConnectorCard mode="add" onChanged={() => { loadBrowsers(); setShowForm(false); resetForm(); }} />}
          {type === 'aio' && <BrowserConnectorCard mode="add" kind="aio" onChanged={() => { loadBrowsers(); setShowForm(false); resetForm(); }} />}

          {selectedType?.fields.filter((f) => (!('onlyRegion' in f) || (configVals.region || 'eu') === f.onlyRegion) && (!('onlyTarget' in f) || (configVals.target || 'mailbox') === f.onlyTarget)).map((f) => (
            <div key={f.key} className="pf-in">
              <label className="pf-lbl">{f.label}</label>
              {'options' in f ? (
                <select value={configVals[f.key] || (f.key === 'region' ? 'eu' : f.key === 'target' ? 'mailbox' : f.key === 'allowWrite' ? 'nee' : '')} onChange={(e) => setConfigVals((v) => ({ ...v, [f.key]: e.target.value }))}
                  className="pf-field">
                  {f.options.map(([val, lab]) => <option key={val} value={val}>{lab}</option>)}
                </select>
              ) : (
              <input type={f.type} value={configVals[f.key] ?? ''} onChange={(e) => setConfigVals((v) => ({ ...v, [f.key]: e.target.value }))}
                className="pf-field" />
              )}
            </div>
          ))}

          {(type === 'api' || type === 'unifi' || type === 'snipeit') && (() => {
            const snipe = type === 'snipeit';
            const sel = type === 'unifi' ? (configVals.preset_sel || 'unifi-cloud') : '';
            const unifi = sel.startsWith('unifi');
            const auth = unifi ? 'header' : snipe ? 'bearer' : (configVals.auth_type || 'header');
            const cv = (k: string) => configVals[k] ?? '';
            const setC = (k: string, v: string) => setConfigVals((x) => ({ ...x, [k]: v }));
            const setK = (k: string, v: string) => setCredVals((x) => ({ ...x, [k]: v }));
            const ph = editingId ? '••••••• (ongewijzigd)' : '';
            const secret = (k: string, label: string, kind: 'password' | 'text' = 'password') => (
              <div key={k} className="pf-in"><label className="pf-lbl">{label}</label>
                <input type={kind} value={credVals[k] ?? ''} onChange={(e) => setK(k, e.target.value)} placeholder={ph} autoComplete="off" className="pf-field" /></div>
            );
            return (
              <>
                {unifi && (
                  <div className="pf-in">
                    <label className="pf-lbl">Soort</label>
                    <select value={sel} onChange={(e) => setC('preset_sel', e.target.value)} className="pf-field">
                      <option value="unifi-cloud">Cloud (api.ui.com)</option>
                      <option value="unifi-local">Lokale console</option>
                    </select>
                  </div>
                )}
                {sel === 'unifi-local' && (
                  <div className="pf-in"><label className="pf-lbl">IP-adres of hostnaam van de console</label>
                    <input type="text" value={cv('host')} onChange={(e) => setC('host', e.target.value)} className="pf-field" required /></div>
                )}
                {snipe && (
                  <div className="pf-in"><label className="pf-lbl">Adres van Snipe-IT, bijv. https://assets.voorbeeld.nl</label>
                    <input type="url" value={cv('host')} onChange={(e) => setC('host', e.target.value)} className="pf-field" required /></div>
                )}
                {!unifi && !snipe && (
                  <>
                    <div className="pf-in"><label className="pf-lbl">Basis-URL, bijv. https://api.voorbeeld.nl/v1</label>
                      <input type="url" value={cv('base_url')} onChange={(e) => setC('base_url', e.target.value)} className="pf-field" required /></div>
                    <div className="pf-in"><label className="pf-lbl">Authenticatie</label>
                      <select value={auth} onChange={(e) => setC('auth_type', e.target.value)} className="pf-field">
                        <option value="header">Header met eigen naam en waarde</option>
                        <option value="bearer">Bearer-token</option>
                        <option value="basic">Basic (gebruikersnaam en wachtwoord)</option>
                        <option value="query">Query-parameter</option>
                        <option value="oauth2">OAuth2 client credentials</option>
                      </select></div>
                    {(auth === 'header' || auth === 'query') && (
                      <div className="pf-in"><label className="pf-lbl">{auth === 'header' ? 'Headernaam, bijv. X-API-KEY' : 'Parameternaam, bijv. api_key'}</label>
                        <input type="text" value={cv('auth_name')} onChange={(e) => setC('auth_name', e.target.value)} className="pf-field" required /></div>
                    )}
                  </>
                )}
                <p className="text-xs text-(--muted) border-t border-(--border) pt-2">
                  {t('credentials')}
                  {editingId && <span className="ml-2 italic">— leeg = ongewijzigd</span>}
                </p>
                {auth === 'basic' ? <>{secret('username', 'Gebruikersnaam', 'text')}{secret('password', 'Wachtwoord')}</>
                  : auth === 'oauth2' ? <>{secret('client_id', 'Client ID', 'text')}{secret('client_secret', 'Client Secret')}{secret('token_url', 'Token-URL (leeg = basis-URL/oauth/token)', 'text')}{secret('scope', 'Scope (optioneel)', 'text')}</>
                  : secret('value', unifi ? 'API-sleutel (UniFi › Instellingen › Integraties / API)' : snipe ? 'API-token (Snipe-IT › je profiel › API-sleutels beheren)' : auth === 'bearer' ? 'Token' : 'Waarde')}
                <div className="pf-in border-t border-(--border) pt-2">
                  <label className="pf-lbl">Toegang</label>
                  <select value={cv('access') || 'read'} onChange={(e) => setC('access', e.target.value)} className="pf-field">
                    <option value="read">Alleen lezen (alleen GET)</option>
                    <option value="readwrite">Lezen en schrijven (POST, PUT, PATCH, DELETE)</option>
                  </select>
                </div>
                <div className="border-t border-(--border) pt-1">
                  <button type="button" className="tg-disc" style={{ paddingLeft: 2, paddingRight: 2 }} onClick={() => setAdv(!adv)} aria-expanded={adv}>Geavanceerd<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m6 9 6 6 6-6" /></svg></button>
                  <div className={`grid transition-[grid-template-rows] duration-300 ease-out motion-reduce:transition-none ${adv ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
                    <div className="overflow-hidden" inert={!adv}>
                      <div className="space-y-3 pt-1 pb-1">
                      <div className="pf-in"><label className="pf-lbl">Geblokkeerd (een regel per item: DELETE, /pad of POST /pad)</label>
                        <textarea rows={3} value={cv('blocked')} onChange={(e) => setC('blocked', e.target.value)} spellCheck={false}
                          className="pf-field" style={{ height: 'auto', padding: '10px 14px', fontSize: 12, fontFamily: 'ui-monospace, monospace' }} /></div>
                      <div className="pf-in"><label className="pf-lbl">OpenAPI- of docs-URL</label>
                        <input type="url" value={cv('docs_url') || (unifi ? 'https://developer.ui.com/' : snipe ? 'https://snipe-it.readme.io/reference/api-overview' : '')} onChange={(e) => setC('docs_url', e.target.value)} className="pf-field" /></div>
                      {sel !== 'unifi-cloud' && !unifi && (
                        <div className="pf-in flex items-center justify-between gap-3">
                          <span className="text-sm">Self-signed certificaat toestaan</span>
                          <Toggle checked={cv('allow_self_signed') === 'true'} onChange={(v) => setC('allow_self_signed', String(v))} label="Self-signed certificaat toestaan" />
                        </div>
                      )}
                      <div className="pf-in"><label className="pf-lbl">Notities voor Claude (vult de agent zelf aan){(unifi || snipe) && !editingId ? `, leeg = bekende ${unifi ? 'UniFi' : 'Snipe-IT'}-endpoints` : ''}</label>
                        <textarea rows={5} maxLength={4000} value={notes} onChange={(e) => setNotes(e.target.value)} spellCheck={false}
                          className="pf-field" style={{ height: 'auto', padding: '10px 14px', fontSize: 12, fontFamily: 'ui-monospace, monospace' }} /></div>
                      </div>
                    </div>
                  </div>
                </div>
              </>
            );
          })()}

          {(selectedType?.credFields.length ?? 0) > 0 && !ninjaOauthEdit && (
            <>
              <p className="text-xs text-(--muted) border-t border-(--border) pt-2">
                {t('credentials')}
                {editingId && <span className="ml-2 italic">— leeg = ongewijzigd</span>}
              </p>
              {selectedType?.credFields.map((f) => (
                <div key={f.key}>
                  <label className="pf-lbl">{f.label}</label>
                  {f.type === 'textarea' ? (
                    <textarea rows={4}
                      value={credVals[f.key] ?? ''}
                      onChange={(e) => setCredVals((v) => ({ ...v, [f.key]: e.target.value }))}
                      placeholder={editingId ? '••••••• (ongewijzigd)' : '-----BEGIN OPENSSH PRIVATE KEY-----'}
                      spellCheck={false}
                      className="pf-field" style={{ height: 'auto', padding: '10px 14px', fontSize: 12, fontFamily: 'ui-monospace, monospace' }} />
                  ) : (
                  <input type={f.type}
                    value={credVals[f.key] ?? ''}
                    onChange={(e) => setCredVals((v) => ({ ...v, [f.key]: e.target.value }))}
                    placeholder={editingId ? '••••••• (ongewijzigd)' : ''}
                    className="pf-field" />
                  )}
                </div>
              ))}
            </>
          )}

          {'agents' in (selectedType ?? {}) && (
            <div className="border-t border-(--border) pt-2">
              <p className="text-xs text-(--muted) mb-2">Agents met toegang (leeg = alleen jouw hoofd-Claude, en alle agents als je niets kiest bij een oudere koppeling)</p>
              {myAgents.length === 0 ? <p className="text-xs text-(--muted)">Je hebt nog geen eigen agents.</p> : (
                <div className="flex flex-wrap gap-2">
                  {myAgents.map((a) => {
                    const on = agentIds.includes(a.id);
                    return (
                      <button type="button" key={a.id} aria-pressed={on}
                        onClick={() => setAgentIds((x) => on ? x.filter((i) => i !== a.id) : [...x, a.id])}
                        className={`flex items-center gap-2 pl-1 pr-3 py-1 rounded-full border text-sm transition-all duration-200 ${on ? 'border-(--accent) bg-(--accent)/10 text-(--text)' : 'border-(--border) text-(--muted) hover:text-(--text) hover:border-(--accent)/50'}`}>
                        <AgentAvatar name={a.name} avatar={a.avatar} color={a.color} className="w-6 h-6 text-[10px]" />
                        {a.name}
                        <svg className={`w-3.5 h-3.5 transition-all duration-200 ${on ? 'opacity-100 scale-100' : 'opacity-0 scale-50 -ml-1.5'}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M20 6 9 17l-5-5" /></svg>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {!special && <div className="flex gap-2 pt-1">
            <button type="submit" className="pf-btn pri">
              {editingId ? 'Opslaan' : t('save')}
            </button>
            <button type="button" onClick={() => { resetForm(); setShowForm(false); }} className="pf-btn link">
              {tCommon('cancel')}
            </button>
          </div>}
          </>)}
          </div>
          )}
        </form>
      )}

      <div className="space-y-2">
        {loaded && list.length === 0 && browsers.length === 0 && (
          <EmptyState icon={NavIcons.connectors('w-5 h-5')} title="Nog geen connectoren"
            text={t('empty').replace('Sudo of Python', 'Sudo, Python of FocusTrack')}
            action={showForm ? undefined : { label: 'Connector toevoegen', onClick: () => { resetForm(); setShowForm(true); } }} />
        )}

        {list.map((conn, i) => {
          const tm = testMsg[conn.id];
          const testing_ = testing === conn.id;
          return (
          <div key={conn.id} className="cn-row pf-in" {...(conn.type === 'ninjaone' ? { 'data-ninja-row': '' } : {})} style={{ '--i': Math.min(i, 10) } as React.CSSProperties}>
            <span className="conn-type" aria-hidden>{conn.type === 'google-search-console' ? <GoogleLogo className="w-4 h-4" /> : (TILE_META[rowKey(conn)]?.code ?? conn.type.slice(0, 3).toUpperCase())}</span>
            <div className="cn-main">
              <div className="cn-name">
                <b>{conn.name}</b>
                <span className="cn-type">{TILE_META[rowKey(conn)]?.label ?? conn.type}</span>
                {Array.isArray(conn.config?.agent_ids) && (conn.config.agent_ids as string[]).length > 0 && (
                  <span className="inline-flex items-center gap-1" title="Agents met toegang">
                    {(conn.config.agent_ids as string[]).map((id) => myAgents.find((a) => a.id === id)).filter((a): a is AgentDef => !!a).map((a) => (
                      <AgentAvatar key={a.id} name={a.name} avatar={a.avatar} color={a.color} className="w-5 h-5 text-[9px]" />
                    ))}
                  </span>
                )}
              </div>
              <div className="cn-chips">
                <button type="button"
                  onClick={async () => {
                    try {
                      await connApi.update(conn.id, { isActive: !conn.is_active } as never);
                      setList(prev => prev.map(c => c.id === conn.id ? { ...c, is_active: !c.is_active } : c));
                    } catch (e) { setError((e as Error).message); }
                  }}
                  aria-pressed={conn.is_active} title={conn.is_active ? 'Connector uitschakelen' : 'Connector inschakelen'}
                  className={`pf-pill cn-state ${conn.is_active ? 'ok' : 'off'}`}>
                  <span className={`cn-dot${conn.is_active ? ' on' : ''}`} aria-hidden />
                  {conn.is_active ? 'Actief' : 'Uit'}
                </button>
                {conn.is_active && conn.test_status === 'ok' && <span key="ok" className="pf-pill ok pf-pop" title={tm?.msg}><span className="w-3 h-3 inline-flex">{Ico.check}</span>Getest OK</span>}
                {conn.is_active && conn.test_status === 'error' && <span key="err" className="pf-pill bad pf-pop" title={tm?.msg ?? 'Laatste test mislukt'}><span className="w-3 h-3 inline-flex">{Ico.x}</span>Test mislukt</span>}
              </div>
              {tm && !tm.ok && <p className="cn-msg" title={tm.msg}>{tm.msg}</p>}
            </div>
            <div className="cn-acts">
              <button type="button" onClick={() => handleTest(conn.id)} disabled={testing_ || !conn.is_active}
                aria-label={`${conn.name} testen`} title={conn.is_active ? 'Testen' : 'Staat uit'}
                className="pf-btn pf-t32 cn-test">
                {testing_
                  ? <svg className="animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden><circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity=".25" strokeWidth="2.5" /><path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" /></svg>
                  : <span className="inline-flex w-3.5 h-3.5">{Ico.bolt}</span>}
                <span className="cn-test-l">Testen</span>
              </button>
              <IconBtn label={`${conn.name} bewerken`} onClick={() => conn.type === 'google-search-console' || conn.type === 'gdap' ? setExpanded((x) => x === conn.id ? null : conn.id) : startEdit(conn)}>{Ico.edit}</IconBtn>
              <RowMenu name={conn.name} onDelete={() => void handleDelete(conn.id)}
                onRelogin={conn.type === 'ninjaone' && conn.config?.auth === 'oauth' ? () => void ninjaLogin(conn.id).catch((e: Error) => setError(e.message)) : undefined} />
            </div>
            {expanded === conn.id && (
              <div className="w-full user-edit">
                {conn.type === 'gdap' ? <GdapCard connected onChanged={load} /> : <GoogleSearchConsoleCard embedded connected onChanged={load} />}
              </div>
            )}
          </div>
          );
        })}

        {browsers.map((b, i) => (
          <div key={b.id} className="cn-row pf-in" style={{ '--i': Math.min(list.length + i, 10) } as React.CSSProperties}>
            <span className="conn-type" aria-hidden>{isAio(b) ? <AioIcon /> : <ChromeIcon />}</span>
            <div className="cn-main">
              <div className="cn-name">
                <b>{b.name}</b>
                <span className="cn-type">{isAio(b) ? 'AIO Dashboard' : 'browser'}</span>
              </div>
              <div className="cn-chips">
                <span className={`pf-pill ${b.online ? 'ok' : 'off'}`} title={b.online ? 'Online' : `Offline, ${ago(b.last_seen_at)}`}>{b.online ? 'Online' : 'Offline'}</span>
              </div>
            </div>
            <div className="cn-acts">
              <IconBtn label={`${b.name} bewerken`} onClick={() => setExpanded((x) => x === b.id ? null : b.id)}>{Ico.edit}</IconBtn>
            </div>
            {expanded === b.id && (
              <div className="w-full user-edit">
                <BrowserConnectorCard mode="manage" onlyId={b.id} onChanged={loadBrowsers} />
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function ConnectorsSettings() {
  const tCommon = useTranslations('common');
  return (
    <Suspense fallback={<div className="animate-pulse text-(--muted) text-sm">{tCommon('loading')}</div>}>
      <ConnectorsPage />
    </Suspense>
  );
}
