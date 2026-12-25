'use client';

import { useTranslations } from '@/lib/i18n';
import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { createPortal } from 'react-dom';
import EmptyState from '@/components/ui/EmptyState';
import { NavIcons } from '@/components/navItems';
import { useAuthStore } from '@/lib/store';
import { SettingRow, Toggle } from '@/components/settings/SettingRow';
import GitPanel from './GitPanel';

const API = '/api/federation/admin';
const KINDS: Array<[string, string]> = [
  ['agents', 'Agents'], ['skills', 'Skills'], ['memories', 'Eigen geheugen'], ['lessons', 'Gedeelde lessen'],
  ['tasks', 'Taken'], ['projects', 'Projecten'], ['conversations', 'Gesprekken'],
  ['files', 'Bestanden'], ['profile', 'Profiel'],
];
const GROUPS: Array<[string, string[]]> = [
  ['Configuratie', ['agents', 'skills', 'profile']],
  ['Kennis', ['memories', 'lessons']],
  ['Werk', ['tasks', 'projects', 'conversations', 'files']],
];
const SINGULAR: Record<string, string> = {
  agents: 'Agent', skills: 'Skill', memories: 'Geheugen', lessons: 'Les', tasks: 'Taak', projects: 'Project',
  conversations: 'Gesprek', files: 'Bestand', profile: 'Profiel',
};

type Peer = {
  id: string; name: string; url: string; remote_name: string | null; direction: string | null; enabled: boolean; nightly: boolean; all_users: boolean;
  kinds: Record<string, boolean>; status: string; status_message: string | null; last_sync_at: string | null;
  last_result: Record<string, { created: number; updated: number; conflicts: number; errors: number; pushed: number }> | null; open_conflicts: number;
};
type Key = { id: string; name: string; direction: 'read' | 'readwrite'; key_prefix: string; created_at: string; last_used_at: string | null; revoked_at: string | null };
type Emg = { id: string; peer_id: string | null; key_id: string | null; label: string | null; enabled: boolean; status: string; status_message: string | null; checked_at: string | null; remote_state: string | null; linked: boolean };
type Conflict = { id: string; install_name: string | null; kind: string; name: string; remote: unknown; local: unknown };
type Dlg = { title: string; text: string; label: string; danger?: boolean; onOk: () => void };

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(API + path, {
    method, credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Fout ${res.status}`);
  return data;
}

const absDate = (d: string) => new Date(d).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
function rel(d: string | null, never = 'nog nooit'): string {
  if (!d) return never;
  const s = Math.max(0, (Date.now() - new Date(d).getTime()) / 1000);
  if (s < 60) return 'zojuist';
  if (s < 3600) return `${Math.floor(s / 60)} min geleden`;
  if (s < 86400) return `${Math.floor(s / 3600)} uur geleden`;
  if (s < 7 * 86400) { const n = Math.floor(s / 86400); return `${n} ${n === 1 ? 'dag' : 'dagen'} geleden`; }
  return absDate(d);
}

function Ico({ d, className = '', sw }: { d: string; className?: string; sw?: number }) {
  return <svg className={`in-ico ${className}`} viewBox="0 0 24 24" aria-hidden strokeWidth={sw}><path d={d} /></svg>;
}
const P = {
  plus: 'M12 5v14M5 12h14',
  warn: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  two: 'M7 7h13l-4-4M17 17H4l4 4',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  sync: 'M21 12a9 9 0 0 1-15.5 6.2L3 16M3 12A9 9 0 0 1 18.5 5.8L21 8M21 3v5h-5M3 21v-5h5',
  spin: 'M21 12a9 9 0 1 1-6.2-8.6',
  dots: 'M12 5h.01M12 12h.01M12 19h.01',
  check: 'M5 12l5 5L20 7',
  server: 'M5 4h14a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM5 14h14a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 1 2-2zM7 7h.01M7 17h.01',
  plug: 'M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0V8zM12 18v4',
  pause: 'M8 5v14M16 5v14',
  play: 'M7 4l13 8-13 8z',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
};

function Chip({ p }: { p: Peer }) {
  let cls = 'new', t = 'Nieuw';
  if (!p.enabled) t = 'Gepauzeerd';
  else if (p.status === 'syncing') { cls = 'busy'; t = 'Bezig'; }
  else if (p.status === 'error') { cls = 'err'; t = 'Fout'; }
  else if (p.status === 'ok' || p.status === 'conflicts') { cls = 'ok'; t = 'Verbonden'; }
  return <span className={`in-st ${cls}`}>{t}</span>;
}

function emgState(e: Emg, testing = false): { tone: 'ok' | 'err' | 'off' | 'busy'; t: string } {
  if (testing) return { tone: 'busy', t: 'Testen…' };
  if (!e.enabled) return { tone: 'off', t: 'Uit' };
  if (e.status === 'ok') return { tone: 'ok', t: 'Kanaal actief' };
  if (e.status === 'error') return { tone: 'err', t: 'Kanaal fout' };
  if (e.status === 'remote-off') return { tone: 'off', t: 'Andere kant staat uit' };
  if (e.status === 'readonly') return { tone: 'off', t: 'Alleen-lezen sleutel' };
  if (e.status === 'unsupported') return { tone: 'off', t: 'Andere kant te oud' };
  return { tone: 'off', t: 'Wacht op koppeling' };
}

function EmgLabel({ e, testing = false }: { e: Emg; testing?: boolean }) {
  const st = emgState(e, testing);
  return <span className={`in-emg-l ${st.tone}`}><i aria-hidden="true" /><span key={st.t}>{st.t}</span></span>;
}

function Fold({ open, children, className = '' }: { open: boolean; children: ReactNode; className?: string }) {
  return <div className={`in-fold ${open ? 'open' : ''} ${className}`} aria-hidden={!open}><div>{children}</div></div>;
}

function runSummary(r: NonNullable<Peer['last_result']>): string {
  const t = { c: 0, u: 0, k: 0, e: 0, p: 0 };
  for (const v of Object.values(r)) { t.c += v.created; t.u += v.updated; t.k += v.conflicts; t.e += v.errors; t.p += v.pushed; }
  const parts = [t.c && `${t.c} nieuw`, t.u && `${t.u} bijgewerkt`, t.p && `${t.p} verstuurd`, t.k && `${t.k} ${t.k === 1 ? 'conflict' : 'conflicten'}`, t.e && `${t.e} ${t.e === 1 ? 'fout' : 'fouten'}`].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'niets nieuws';
}

export default function InstallatiesPage() {
  const tnav = useTranslations('nav');
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const [self, setSelf] = useState<{ id: string; name: string } | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [keys, setKeys] = useState<Key[]>([]);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const [keyForm, setKeyForm] = useState({ name: '', direction: 'read' });
  const [peerForm, setPeerForm] = useState({ name: '', url: '', apiKey: '' });
  const [peerErr, setPeerErr] = useState<{ f: 'name' | 'url' | 'apiKey'; m: string } | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  const [emg, setEmg] = useState<Emg[]>([]);
  const [selfName, setSelfName] = useState('');
  const [editSelf, setEditSelf] = useState(false);
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<{ t: string; bad: boolean; show: boolean }>({ t: '', bad: false, show: false });
  const [dlg, setDlg] = useState<Dlg | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const linkRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => { if (user && user.role !== 'admin') router.replace('/settings'); }, [user, router]);

  const say = useCallback((t: string, bad = false) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ t, bad, show: true });
    toastTimer.current = setTimeout(() => setToast((x) => ({ ...x, show: false })), bad ? 6000 : 3500);
  }, []);
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  const load = useCallback(async () => {
    try {
      const [s, p, k, c] = await Promise.all([
        api<{ id: string; name: string }>('/self'), api<{ peers: Peer[] }>('/peers'), api<{ keys: Key[] }>('/keys'), api<{ conflicts: Conflict[] }>('/conflicts'),
      ]);
      setSelf(s); setSelfName((v) => v || s.name);
      api<{ links: Emg[] }>('/emergency').then((e) => setEmg(e.links)).catch(() => {}); setPeers(p.peers); setKeys(k.keys); setConflicts(c.conflicts); setLoadErr('');
    } catch (e) { setLoadErr((e as Error).message); } finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!peers.some((p) => p.status === 'syncing')) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [peers, load]);

  // Menu and dialog: Escape / click outside
  useEffect(() => {
    if (!menu && !dlg) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setMenu(null); setDlg(null); } };
    const onDown = (e: MouseEvent) => { if (menu && !(e.target as Element).closest('.in-menu')) setMenu(null); };
    document.addEventListener('keydown', onKey); document.addEventListener('mousedown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
  }, [menu, dlg]);
  useEffect(() => { if (dlg) cancelRef.current?.focus(); }, [dlg]);

  async function run(id: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(id);
    try { await fn(); say(ok); } catch (e) { say((e as Error).message, true); }
    setBusy(null); await load();
  }

  async function setKind(p: Peer, k: string, on: boolean, label: string) {
    const prev = p.kinds;
    setPeers((l) => l.map((x) => x.id === p.id ? { ...x, kinds: { ...x.kinds, [k]: on } } : x));
    try { await api(`/peers/${p.id}`, 'PATCH', { kinds: { [k]: on } }); say(`${label} staan nu ${on ? 'aan' : 'uit'} voor ${p.name}`); }
    catch (e) { setPeers((l) => l.map((x) => x.id === p.id ? { ...x, kinds: prev } : x)); say((e as Error).message, true); }
  }
  async function setEmgOn(e: Emg, on: boolean) {
    setEmg((l) => l.map((x) => x.id === e.id ? { ...x, enabled: on } : x));
    try { await api(`/emergency/${e.id}`, 'PATCH', { enabled: on }); say(on ? 'Noodherstel staat aan' : 'Noodherstel staat uit, sleutel is ingetrokken'); void load(); }
    catch (er) { setEmg((l) => l.map((x) => x.id === e.id ? { ...x, enabled: e.enabled } : x)); say((er as Error).message, true); }
  }
  function EmgRow({ e }: { e: Emg }) {
    return (
      <>
        <SettingRow label title="Noodherstel" desc="De admin-chat van de andere kant kan diagnose en herstel doen via de watchdog">
          <Toggle checked={e.enabled} label="Noodherstel" onChange={(v) => {
            if (v) { void setEmgOn(e, true); return; }
            confirm({ title: 'Noodherstel uitzetten?', text: 'De noodsleutel wordt aan beide kanten ingetrokken. Daarna is herstel op afstand niet meer mogelijk.', label: 'Uitzetten', danger: true, onOk: () => void setEmgOn(e, false) });
          }} />
        </SettingRow>
        <div className="in-emg">
          <div className="in-emg-t">
            <EmgLabel e={e} testing={busy === `emg-${e.id}`} />
            <small>{e.checked_at ? `Gecontroleerd ${rel(e.checked_at)}` : 'Nog niet gecontroleerd'}</small>
          </div>
          <button type="button" className="pf-btn sm" disabled={!e.enabled || busy === `emg-${e.id}`}
            onClick={() => void run(`emg-${e.id}`, () => api(`/emergency/${e.id}/test`, 'POST', {}), 'Kanaal getest')}>
            Test kanaal
          </button>
        </div>
        <Fold open={e.enabled && e.status === 'error' && !!e.status_message}><div className="in-err" role="alert">{e.status_message}</div></Fold>
      </>
    );
  }
  async function setFlag(p: Peer, patch: { nightly: boolean } | { allUsers: boolean }, ok: string) {
    const prev = { nightly: p.nightly, all_users: p.all_users };
    setPeers((l) => l.map((x) => x.id === p.id ? { ...x, ...('nightly' in patch ? { nightly: patch.nightly } : { all_users: patch.allUsers }) } : x));
    try { await api(`/peers/${p.id}`, 'PATCH', patch); say(ok); }
    catch (e) { setPeers((l) => l.map((x) => x.id === p.id ? { ...x, ...prev } : x)); say((e as Error).message, true); }
  }

  function resolve(c: Conflict, choice: 'local' | 'remote') {
    setBusy(c.id);
    api(`/conflicts/${c.id}/resolve`, 'POST', { choice })
      .then(() => {
        say(choice === 'local' ? 'Lokale versie behouden' : 'Externe versie overgenomen');
        setLeaving((s) => new Set(s).add(c.id));
        setTimeout(() => { setLeaving((s) => { const n = new Set(s); n.delete(c.id); return n; }); void load(); }, 260);
      })
      .catch((e) => say((e as Error).message, true))
      .finally(() => setBusy(null));
  }

  function openLink() {
    setLinkOpen(true);
    setTimeout(() => linkRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 60);
  }

  async function submitPeer(e: React.FormEvent) {
    e.preventDefault(); setPeerErr(null); setBusy('peer');
    try {
      await api('/peers', 'POST', { ...peerForm, allUsers: false });
      setPeerForm({ name: '', url: '', apiKey: '' }); setLinkOpen(false); say('Installatie gekoppeld'); await load();
    } catch (er) {
      const m = (er as Error).message;
      setPeerErr({ f: /401|sleutel|key|geweigerd/i.test(m) ? 'apiKey' : /naam|name/i.test(m) ? 'name' : 'url', m });
    }
    setBusy(null);
  }

  if (!user || user.role !== 'admin') return null;
  const live = keys.filter((k) => !k.revoked_at);
  const visible = conflicts.filter((c) => !leaving.has(c.id));
  const noPeers = !loading && peers.length === 0;
  const linkShown = linkOpen || noPeers;
  const confirm = (d: Dlg) => setDlg(d);

  return (
    <div className="pf in pb-24">
      <div className="max-w-[760px]">
        <div className="in-head">
          <div>
            <h1>{tnav('installations')}</h1>
            <p>Koppel een andere claude-chat en houd je gegevens gelijk.</p>
          </div>
          <button type="button" className="pf-btn sm" onClick={openLink}><Ico d={P.plus} />Koppelen</button>
        </div>

        {loadErr && <div className="pf-note bad" role="alert">{loadErr}</div>}

        {loading ? (
          <div className="pf-card" style={{ padding: 16, display: 'grid', gap: 12 }} aria-busy>
            <div className="in-sk" style={{ width: '45%' }} /><div className="in-sk" style={{ width: '80%' }} />
          </div>
        ) : (<>
          {conflicts.length > 0 && (
            <Fold open={visible.length > 0}>
              <div className="pf-sec">
                <div className="pf-card in-alert">
                  <details open>
                    <summary className="in-sum">
                      <span className="in-tile w"><Ico d={P.warn} /></span>
                      <span className="pf-t"><b>{visible.length} {visible.length === 1 ? 'conflict' : 'conflicten'}</b><small>Aan beide kanten gewijzigd. Niets is overschreven.</small></span>
                      <span className="in-chev" />
                    </summary>
                    <div className="in-cf">
                      {conflicts.map((c) => (
                        <Fold key={c.id} open={!leaving.has(c.id)}>
                          <div className="in-it">
                            <h4>{SINGULAR[c.kind] ?? c.kind} · {c.name}{c.install_name && <small> · van {c.install_name}</small>}</h4>
                            <div className="in-cmp">
                              {([['Lokaal', c.local], ['Extern', c.remote]] as const).map(([t, v]) => (
                                <div key={t}><span>{t}</span><pre>{preview(v)}</pre></div>
                              ))}
                            </div>
                            <div className="in-acts">
                              <button type="button" className="pf-btn" disabled={busy === c.id} onClick={() => resolve(c, 'local')}>Lokaal houden</button>
                              <button type="button" className="pf-btn pri" disabled={busy === c.id} onClick={() => resolve(c, 'remote')}>Extern overnemen</button>
                            </div>
                          </div>
                        </Fold>
                      ))}
                    </div>
                  </details>
                </div>
              </div>
            </Fold>
          )}

          <div className="pf-sec">
            <h2>Gekoppelde installaties</h2>
            {noPeers && (
              <EmptyState className="mb-3" icon={NavIcons.federation('w-5 h-5')} title="Nog geen installaties gekoppeld"
                text="Maak op de andere installatie een sleutel aan en vul hieronder de URL en de sleutel in." />
            )}
            {peers.map((p, i) => {
              const working = busy === p.id || p.status === 'syncing';
              const on = KINDS.filter(([k]) => p.kinds[k]).length;
              return (
                <div key={p.id} className="pf-card in-peer wa-row-in" style={{ ['--i' as string]: i, overflow: 'visible' }}>
                  <div className="in-ph">
                    <span className={`in-tile ${p.enabled ? 'a' : ''}`}><Ico d={P.server} className="!w-5 !h-5" /></span>
                    <div className="in-nm"><b>{p.name}</b><span>{p.url}</span></div>
                    <Chip p={p} />
                  </div>
                  <div className="in-meta">
                    {p.direction && (
                      <span title={p.direction === 'readwrite' ? 'Tweerichting: wijzigingen gaan beide kanten op' : 'Alleen lezen: we halen op, we sturen niets terug'}>
                        <Ico d={p.direction === 'readwrite' ? P.two : P.eye} /><b>{p.direction === 'readwrite' ? 'Tweerichting' : 'Alleen lezen'}</b>
                      </span>
                    )}
                    <span><Ico d={P.clock} />Laatste sync <b title={p.last_sync_at ? absDate(p.last_sync_at) : undefined}>{rel(p.last_sync_at)}</b></span>
                  </div>
                  {p.last_result && <p className="in-res">Laatste run: {runSummary(p.last_result)}</p>}
                  {p.status === 'error' && p.status_message && <div className="in-err" role="alert">{p.status_message}</div>}
                  <div className="in-pa">
                    <button type="button" className="pf-btn pri" disabled={working || !p.enabled}
                      onClick={() => run(p.id, () => api(`/peers/${p.id}/sync`, 'POST', {}), 'Synchronisatie klaar')}>
                      <Ico d={working ? P.spin : P.sync} className={working ? 'in-spin' : ''} />{working ? 'Bezig…' : 'Nu synchroniseren'}
                    </button>
                    <div className="in-menu">
                      <button type="button" className="pf-btn in-more" aria-label="Meer acties" aria-haspopup="menu" aria-expanded={menu === p.id}
                        onClick={() => setMenu(menu === p.id ? null : p.id)}><Ico d={P.dots} sw={3} /></button>
                      {menu === p.id && (
                        <div className="in-pop" role="menu">
                          <button type="button" role="menuitem" onClick={() => { setMenu(null); void run(p.id, () => api(`/peers/${p.id}/test`, 'POST'), 'Verbinding werkt'); }}><Ico d={P.plug} />Test verbinding</button>
                          <button type="button" role="menuitem" onClick={() => { setMenu(null); void run(p.id, () => api(`/peers/${p.id}`, 'PATCH', { enabled: !p.enabled }), p.enabled ? 'Gepauzeerd' : 'Hervat'); }}><Ico d={p.enabled ? P.pause : P.play} />{p.enabled ? 'Pauzeren' : 'Hervatten'}</button>
                          <button type="button" role="menuitem" className="d" onClick={() => { setMenu(null); confirm({ title: 'Koppeling verwijderen?', text: `Koppeling met ${p.name} verwijderen? Al geïmporteerde items blijven staan.`, label: 'Verwijderen', danger: true, onOk: () => void run(p.id, () => api(`/peers/${p.id}`, 'DELETE'), 'Koppeling verwijderd') }); }}><Ico d={P.trash} />Koppeling verwijderen</button>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="in-inner">
                    <details>
                      <summary className="in-sum">
                        <span className="pf-t"><b>Wat gaat mee</b><small>{on} van {KINDS.length} soorten</small></span><span className="in-chev" />
                      </summary>
                      <div className="in-kinds">
                        {GROUPS.map(([g, ks]) => (
                          <div key={g}><h5>{g}</h5>
                            <div className="in-chips">
                              {ks.map((k) => {
                                const label = KINDS.find((x) => x[0] === k)?.[1] ?? k; const sel = !!p.kinds[k];
                                return (
                                  <button key={k} type="button" className="in-kc" aria-pressed={sel} onClick={() => void setKind(p, k, !sel, label)}>
                                    <span className="ck"><svg viewBox="0 0 24 24" aria-hidden><path d={P.check} /></svg></span>{label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    </details>
                    <SettingRow label title="Elke nacht synchroniseren" desc="Automatisch rond 03:00">
                      <Toggle checked={p.nightly} label="Elke nacht synchroniseren" onChange={(v) => void setFlag(p, { nightly: v }, v ? 'Nachtelijke sync staat aan' : 'Nachtelijke sync staat uit')} />
                    </SettingRow>
                    {emg.filter((x) => x.peer_id === p.id).map((x) => <div key={x.id}>{EmgRow({ e: x })}</div>)}
                    <SettingRow label title="Ook andere gebruikers" desc="Standaard gaan alleen jouw eigen items mee">
                      <Toggle checked={p.all_users} label="Ook andere gebruikers" onChange={(v) => {
                        if (!v) { void setFlag(p, { allUsers: false }, 'Alleen jouw items gaan mee'); return; }
                        confirm({ title: 'Ook andere gebruikers?', text: `Ook agents, skills, geheugen, taken, projecten, gesprekken, bestanden en profielen van andere gebruikers synchroniseren met ${p.name}?`, label: 'Aanzetten', onOk: () => void setFlag(p, { allUsers: true }, 'Alle gebruikers gaan mee') });
                      }} />
                    </SettingRow>
                  </div>
                </div>
              );
            })}

            <div ref={linkRef} className="pf-card in-dash">
              <button type="button" className="pf-row" style={{ width: '100%' }} aria-expanded={linkShown} disabled={noPeers}
                onClick={() => setLinkOpen((v) => !v)}>
                <span className="in-tile"><Ico d={P.plus} /></span>
                <span className="pf-t"><b>Installatie koppelen</b><small>URL en sleutel van de andere kant</small></span>
                <span className={`in-chev ${linkShown ? 'open' : ''}`} />
              </button>
              <Fold open={linkShown}>
                <form className="in-fgrid" onSubmit={submitPeer} noValidate={false}>
                  <label><span>Naam</span>
                    <input className={`pf-field ${peerErr?.f === 'name' ? 'in-field-bad' : ''}`} placeholder="Bijv. Thuis-NAS" value={peerForm.name} required tabIndex={linkShown ? 0 : -1}
                      onChange={(e) => { setPeerErr(null); setPeerForm({ ...peerForm, name: e.target.value }); }} />
                    {peerErr?.f === 'name' && <p className="in-fe" role="alert">{peerErr.m}</p>}</label>
                  <label><span>URL</span>
                    <input className={`pf-field ${peerErr?.f === 'url' ? 'in-field-bad' : ''}`} type="url" inputMode="url" placeholder="https://chat.voorbeeld.nl" value={peerForm.url} required tabIndex={linkShown ? 0 : -1}
                      onChange={(e) => { setPeerErr(null); setPeerForm({ ...peerForm, url: e.target.value }); }} />
                    {peerErr?.f === 'url' && <p className="in-fe" role="alert">{peerErr.m}</p>}</label>
                  <label><span>Sleutel</span>
                    <input className={`pf-field ${peerErr?.f === 'apiKey' ? 'in-field-bad' : ''}`} type="password" autoComplete="off" placeholder="fedk_…" value={peerForm.apiKey} required tabIndex={linkShown ? 0 : -1}
                      onChange={(e) => { setPeerErr(null); setPeerForm({ ...peerForm, apiKey: e.target.value }); }} />
                    {peerErr?.f === 'apiKey' && <p className="in-fe" role="alert">{peerErr.m}</p>}</label>
                  <button type="submit" className="pf-btn pri" style={{ height: 44 }} disabled={busy === 'peer'} tabIndex={linkShown ? 0 : -1}>{busy === 'peer' ? 'Koppelen…' : 'Koppelen'}</button>
                </form>
              </Fold>
            </div>
          </div>

          <GitPanel say={say} />

          <div className="pf-sec">
            <h2>Sleutels voor andere installaties</h2>
            <div className="pf-card">
              {live.map((k) => (
                <div key={k.id} className="in-key">
                  <span className="pf-t"><b>{k.name}</b><small>{k.key_prefix}… · {k.direction === 'readwrite' ? 'tweerichting' : 'alleen lezen'} · {k.last_used_at ? `gebruikt ${rel(k.last_used_at)}` : 'nog niet gebruikt'}</small></span>
                  {emg.filter((x) => x.key_id === k.id).map((x) => <EmgLabel key={x.id} e={x} />)}
                  <button type="button" className="pf-btn link bad" onClick={() => confirm({ title: 'Sleutel intrekken?', text: `Sleutel ${k.name} intrekken? De andere kant kan daarna niet meer verbinden.`, label: 'Intrekken', danger: true, onOk: () => void run(k.id, () => api(`/keys/${k.id}`, 'DELETE'), 'Sleutel ingetrokken') })}>Intrekken</button>
                </div>
              ))}
              {self && (<>
                <button type="button" className="pf-row" aria-expanded={editSelf} onClick={() => setEditSelf((v) => !v)}>
                  <span className="pf-t"><b>Naam van deze installatie</b><small>Zo ziet de andere kant jou</small></span>
                  <span className="in-val">{self.name}</span>
                </button>
                <Fold open={editSelf}>
                  <form className="pf-subin" onSubmit={(e) => { e.preventDefault(); void run('self', async () => { await api('/self', 'PATCH', { name: selfName }); setEditSelf(false); }, 'Naam opgeslagen'); }}>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input className="pf-field" value={selfName} onChange={(e) => setSelfName(e.target.value)} aria-label="Naam van deze installatie" tabIndex={editSelf ? 0 : -1} />
                      <button type="submit" className="pf-btn pri" style={{ height: 44 }} disabled={!selfName.trim() || selfName === self.name} tabIndex={editSelf ? 0 : -1}>Opslaan</button>
                    </div>
                  </form>
                </Fold>
              </>)}
              {newKey && (
                <div className="in-newkey" role="status">
                  <p>Bewaar deze sleutel nu, hij wordt niet opnieuw getoond:</p>
                  <code>{newKey}</code>
                  <div className="in-acts">
                    <button type="button" className="pf-btn pri" onClick={() => { void navigator.clipboard?.writeText(newKey); say('Sleutel gekopieerd'); }}>Kopieer</button>
                    <button type="button" className="pf-btn" onClick={() => setNewKey(null)}>Sluiten</button>
                  </div>
                </div>
              )}
              <div className="pf-row" style={{ borderTop: '1px solid var(--border)' }}>
                <button type="button" className="pf-btn" style={{ width: '100%', height: 44 }} aria-expanded={keyOpen} onClick={() => setKeyOpen((v) => !v)}>Nieuwe sleutel maken</button>
              </div>
              <Fold open={keyOpen}>
                <form className="pf-subin" style={{ gap: 12 }} onSubmit={(e) => { e.preventDefault(); void run('key', async () => { const r = await api<{ key: string }>('/keys', 'POST', keyForm); setNewKey(r.key); setKeyForm({ name: '', direction: 'read' }); setKeyOpen(false); }, 'Sleutel aangemaakt'); }}>
                  <input className="pf-field" placeholder="Voor welke installatie?" value={keyForm.name} required tabIndex={keyOpen ? 0 : -1}
                    onChange={(e) => setKeyForm({ ...keyForm, name: e.target.value })} />
                  <div className="pf-seg in-seg2" data-v={keyForm.direction === 'readwrite' ? 1 : 0} role="group" aria-label="Richting">
                    <span className="pill" />
                    <button type="button" aria-pressed={keyForm.direction === 'read'} tabIndex={keyOpen ? 0 : -1} onClick={() => setKeyForm({ ...keyForm, direction: 'read' })}>Eenrichting</button>
                    <button type="button" aria-pressed={keyForm.direction === 'readwrite'} tabIndex={keyOpen ? 0 : -1} onClick={() => setKeyForm({ ...keyForm, direction: 'readwrite' })}>Tweerichting</button>
                  </div>
                  <small style={{ color: 'var(--muted)', fontSize: 13 }}>{keyForm.direction === 'readwrite' ? 'De ander mag lezen en schrijven.' : 'De ander mag alleen lezen.'}</small>
                  <button type="submit" className="pf-btn pri" style={{ height: 44 }} disabled={busy === 'key'} tabIndex={keyOpen ? 0 : -1}>Sleutel maken</button>
                </form>
              </Fold>
            </div>
          </div>
        </>)}
      </div>

      {mounted && createPortal(<div className="pf in">
      <div className={`in-toast ${toast.bad ? 'bad' : ''} ${toast.show ? 'show' : ''}`} role={toast.bad ? 'alert' : 'status'} aria-live="polite">
        <i><Ico d={toast.bad ? 'M12 8v5M12 17h.01' : P.check} sw={3} className="!w-[13px] !h-[13px]" /></i><span>{toast.t}</span>
      </div>

      {dlg && (
        <div className="in-ov" onMouseDown={(e) => { if (e.target === e.currentTarget) setDlg(null); }}>
          <div className="in-dlg" role="alertdialog" aria-modal="true" aria-labelledby="in-dlg-t">
            <h3 id="in-dlg-t">{dlg.title}</h3>
            <p>{dlg.text}</p>
            <div className="in-acts">
              <button type="button" ref={cancelRef} className="pf-btn" onClick={() => setDlg(null)}>Annuleren</button>
              <button type="button" className={`pf-btn ${dlg.danger ? 'dng' : 'pri'}`} onClick={() => { const d = dlg; setDlg(null); d.onOk(); }}>{dlg.label}</button>
            </div>
          </div>
        </div>
      )}
      </div>, document.body)}
    </div>
  );
}

function preview(v: unknown): string {
  if (v == null) return '(niet meer aanwezig)';
  const o = { ...(v as Record<string, unknown>) };
  if (typeof o.b64 === 'string') {
    try { const bin = atob(o.b64); const txt = decodeURIComponent(escape(bin)); return `${o.root}/${o.path} (${bin.length} bytes)\n\n${txt.slice(0, 1800)}`; } catch { return `${o.root}/${o.path}`; }
  }
  if ('avatar' in o) return `Naam: ${String(o.name ?? '')}\nAvatar: ${typeof o.avatar === 'string' ? `afbeelding (${Math.round(o.avatar.length / 1024)} KB)` : 'geen'}`;
  if (Array.isArray(o.messages)) o.messages = `${o.messages.length} berichten`;
  if (o.files && typeof o.files === 'object') o.files = Object.keys(o.files as object);
  return JSON.stringify(o, null, 1).slice(0, 2000);
}
