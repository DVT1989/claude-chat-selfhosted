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
import { ConfirmInline, IconBtn, Ico, PfHead } from '@/components/settings/ui';
import { api as devApi, ago, type Device } from '@/components/devices/shared';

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
  { value: 'm365app', label: 'Microsoft 365 (app: mailbox of OneDrive/SharePoint)', agents: true, fields: [{ key: 'target', label: 'Doel', type: 'select', options: [['mailbox', 'Mailbox'], ['drive', 'OneDrive/SharePoint (map)']] }, { key: 'tenantId', label: 'Tenant-ID (GUID)', type: 'text' }, { key: 'clientId', label: 'Client-ID van de Entra-app (GUID)', type: 'text' }, { key: 'mailbox', label: 'Mailbox, bijv. administratie@voorbeeld.nl', type: 'text', onlyTarget: 'mailbox' }, { key: 'siteId', label: 'Site-ID (bijv. host,guid,guid; of leeg met Drive-ID)', type: 'text', onlyTarget: 'drive' }, { key: 'driveId', label: 'Drive-ID (alternatief voor Site-ID)', type: 'text', onlyTarget: 'drive' }, { key: 'pathPrefix', label: 'Alleen deze map, bijv. Pocket/Conversations', type: 'text', onlyTarget: 'drive' }, { key: 'allowWrite', label: 'Schrijven toestaan (verwijderen kan nooit)', type: 'select', options: [['nee', 'Nee, alleen lezen'], ['ja', 'Ja, ook schrijven']], onlyTarget: 'drive' }], credFields: [{ key: 'client_secret', label: 'Client secret van de Entra-app', type: 'password' }] },
  { value: 'gripp', label: 'GRIPP', agents: true, fields: [], credFields: [{ key: 'token', label: 'API-token (GRIPP › Instellingen › API)', type: 'password' }] },
  { value: 'python', label: 'Python',    fields: [],                                                                                                                       credFields: [] },
  // eigen flow (inloggen of koppelcode), geen formulier
  { value: 'google-search-console', label: 'Google Search Console', fields: [], credFields: [] },
  { value: 'browser', label: 'Browser (Chrome)', fields: [], credFields: [] },
  { value: 'aio', label: 'AIO Dashboard', fields: [], credFields: [] },
] as const;
const SPECIAL_TYPES = ['google-search-console', 'browser', 'aio'];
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
function RowMenu({ name, onDelete }: { name: string; onDelete: () => void }) {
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
          <ConfirmInline prompt="Zeker?" onConfirm={() => { close(); onDelete(); }}
            trigger={(o) => <button type="button" role="menuitem" className="cn-item bad" onClick={o}>{Ico.trash}Verwijderen</button>} />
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
    agentsApi.list().then((r) => setMyAgents(r.agents.filter((a) => !a.shared_by))).catch(() => { /* ignore */ });
    // terugkeer van Google-login: formulier met de Google-kaart openen zodat de melding zichtbaar is
    if (new URLSearchParams(window.location.search).get('google')) { setType('google-search-console'); setShowForm(true); }
  }, []);
  const special = SPECIAL_TYPES.includes(type);

  const selectedType = CONNECTOR_TYPES.find((ct) => ct.value === type);

  function resetForm() {
    setName(''); setConfigVals({}); setCredVals({}); setAgentIds([]);
    setEditingId(null); setError('');
    setType('git');
  }

  function startEdit(conn: Connector) {
    if (conn.type === 'sudo') {
      // Legacy type — can't edit through new form. Suggest delete + recreate as SSH with sudo_password.
      setError('Oude sudo connector — verwijder en voeg toe aan een SSH connector via "Sudo wachtwoord" veld.');
      return;
    }
    setEditingId(conn.id);
    setName(conn.name);
    setType(conn.type as ConnectorTypeValue);
    const cfg: Record<string, string> = {};
    Object.entries(conn.config ?? {}).forEach(([k, v]) => { if (k !== 'agent_ids') cfg[k] = String(v ?? ''); });
    setAgentIds(Array.isArray(conn.config?.agent_ids) ? (conn.config.agent_ids as string[]) : []);
    setConfigVals(cfg);
    setCredVals({}); // credentials never returned — empty means "keep existing"
    setShowForm(true);
    setError('');
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    try {
      const cfg: Record<string, unknown> = {};
      const credentials: Record<string, unknown> = {};
      selectedType?.fields.forEach((f) => { if (configVals[f.key]) cfg[f.key] = configVals[f.key]; });
      if (type === 'm365app') { cfg.target = configVals.target || 'mailbox'; if (cfg.target === 'mailbox') { delete cfg.siteId; delete cfg.driveId; delete cfg.pathPrefix; delete cfg.allowWrite; } else { delete cfg.mailbox; cfg.allowWrite = configVals.allowWrite || 'nee'; } cfg.agent_ids = agentIds; }
      if (type === 'ninjaone') { cfg.region = configVals.region || 'eu'; if (cfg.region !== 'custom') delete cfg.url; cfg.agent_ids = agentIds; }
      if (type === 'gripp' || type === 'm365app') cfg.agent_ids = agentIds;
      selectedType?.credFields.forEach((f) => { if (credVals[f.key]) credentials[f.key] = credVals[f.key]; });

      if (editingId) {
        // Edit: only send credentials if user filled at least one cred field
        const hasCreds = Object.keys(credentials).length > 0;
        await connApi.update(editingId, {
          name,
          config: cfg,
          ...(hasCreds ? { credentials } : {}),
        });
        setNotice('Connector bijgewerkt');
      } else {
        await connApi.create({
          name, type, config: cfg,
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
          <p className="text-xs text-(--muted) mb-3 ml-0.5">
            {editingId ? 'Connector bewerken' : 'Nieuwe connector'}
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className={special ? 'hidden' : ''}>
              <label className="pf-lbl">{t('name')}</label>
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} required={!special}
                className="pf-field"
                placeholder={t('namePlaceholder')} />
            </div>
            <div>
              <label className="pf-lbl">{t('type')}</label>
              <select value={type} disabled={!!editingId}
                onChange={(e) => { setType(e.target.value as ConnectorTypeValue); setConfigVals({}); setCredVals({}); }}
                className="pf-field disabled:opacity-60">
                {CONNECTOR_TYPES.map((ct) => (
                  <option key={ct.value} value={ct.value}>{ct.label}</option>
                ))}
              </select>
            </div>
          </div>

          {type === 'google-search-console' && (
            <GoogleSearchConsoleCard embedded connected={list.some((c) => c.type === 'google-search-console')} onChanged={load} />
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

          {(selectedType?.credFields.length ?? 0) > 0 && (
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
          <div key={conn.id} className="cn-row pf-in" style={{ '--i': Math.min(i, 10) } as React.CSSProperties}>
            <span className="conn-type" aria-hidden>{conn.type === 'google-search-console' ? <GoogleLogo className="w-4 h-4" /> : conn.type.slice(0, 3).toUpperCase()}</span>
            <div className="cn-main">
              <div className="cn-name">
                <b>{conn.name}</b>
                <span className="cn-type">{conn.type}</span>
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
              <IconBtn label={`${conn.name} bewerken`} onClick={() => conn.type === 'google-search-console' ? setExpanded((x) => x === conn.id ? null : conn.id) : startEdit(conn)}>{Ico.edit}</IconBtn>
              <RowMenu name={conn.name} onDelete={() => void handleDelete(conn.id)} />
            </div>
            {expanded === conn.id && (
              <div className="w-full user-edit">
                <GoogleSearchConsoleCard embedded connected onChanged={load} />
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
