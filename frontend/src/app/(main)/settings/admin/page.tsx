'use client';

import { useState, useEffect, useRef, FormEvent } from 'react';
import Link from 'next/link';
import { useTranslations } from '@/lib/i18n';
import { admin } from '@/lib/api';
import { useAuthStore } from '@/lib/store';
import type { AdminSession } from '@/types';
import { ConfirmInline, PfHead, Ico } from '@/components/settings/ui';
import { Toggle } from '@/components/settings/SettingRow';

type UserRow = {
  id: string;
  email: string;
  name: string | null;
  role: 'user' | 'admin';
  is_active: boolean;
  conversation_count: string;
};

type Stats = { users: number; conversations: number; messages: number; totalTokens: number };

function fmt(n: number) { return n.toLocaleString('nl-NL'); }



export default function AdminUsersPage() {
  const t = useTranslations('settings.admin');
  const tCommon = useTranslations('common');
  const currentUser = useAuthStore((s) => s.user);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Create user form
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'user' | 'admin'>('user');
  const [creating, setCreating] = useState(false);
  const [createMsg, setCreateMsg] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [newId, setNewId] = useState<string | null>(null);
  const firstField = useRef<HTMLInputElement>(null);
  const [pageErr, setPageErr] = useState('');

  // Stats
  const [stats, setStats] = useState<Stats | null>(null);

  // Sessions modal
  const [sessionsUser, setSessionsUser] = useState<UserRow | null>(null);
  const [sessions, setSessions] = useState<AdminSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  // which user's edit panel is open, and the new password typed there
  const [editing, setEditing] = useState<string | null>(null);
  const [pwNew, setPwNew] = useState('');
  const [rowMsg, setRowMsg] = useState('');

  async function handleSetPassword(u: UserRow) {
    try {
      await admin.updateUser(u.id, { password: pwNew });
      setPwNew('');
      setRowMsg('Wachtwoord ingesteld. Geef het door aan de gebruiker.');
    } catch (err) {
      setPageErr((err as Error).message);
    }
  }

  async function loadStats() {
    try { setStats(await admin.getStats() as Stats); } catch { /* ignore */ }
  }

  async function openSessions(u: UserRow) {
    setSessionsUser(u);
    setSessions([]);
    setSessionsLoading(true);
    try {
      const r = await admin.listSessions(u.id);
      setSessions(r.sessions);
    } catch (e) {
      setPageErr((e as Error).message);
    } finally {
      setSessionsLoading(false);
    }
  }

  async function revokeAllSessions() {
    if (!sessionsUser) return;
    try {
      const r = await admin.revokeSessions(sessionsUser.id);
      setRowMsg(`${r.revoked} sessie(s) ingetrokken`);
      setSessions([]);
    } catch (e) {
      setPageErr((e as Error).message);
    }
  }

  async function loadUsers() {
    try {
      const res = await admin.listUsers();
      setUsers(res.users as UserRow[]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { loadUsers(); loadStats(); }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setCreateMsg('');
    try {
      const created = await admin.createUser({ username, name, password, role }) as { id?: string; user?: { id?: string } } | undefined;
      setNewId(created?.user?.id ?? created?.id ?? null);
      setUsername('');
      setName('');
      setPassword('');
      setRole('user');
      setCreateMsg('');
      setFormOpen(false);
      await loadUsers();
      setTimeout(() => setNewId(null), 1400);
    } catch (err) {
      setCreateMsg(`✗ ${(err as Error).message}`);
    } finally {
      setCreating(false);
    }
  }

  async function handleDelete(id: string, userEmail: string) {
    void userEmail;
    try {
      await admin.deleteUser(id);
      setUsers((prev) => prev.filter((u) => u.id !== id));
    } catch (err) {
      setPageErr((err as Error).message);
    }
  }

  async function handleToggleRole(u: UserRow) {
    const next = u.role === 'admin' ? 'user' : 'admin';
    try {
      await admin.updateUser(u.id, { role: next });
      setUsers((prev) => prev.map((x) => x.id === u.id ? { ...x, role: next } : x));
    } catch (err) {
      setPageErr((err as Error).message);
    }
  }

  async function handleToggleActive(id: string, current: boolean) {
    try {
      await admin.updateUser(id, { isActive: !current });
      setUsers((prev) => prev.map((u) => u.id === id ? { ...u, is_active: !current } : u));
    } catch (err) {
      setPageErr((err as Error).message);
    }
  }

  // Esc closes the create form; focus goes to the first field once it has unfolded
  useEffect(() => {
    if (!formOpen) return;
    const f = setTimeout(() => firstField.current?.focus({ preventScroll: true }), 240);
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setFormOpen(false); };
    window.addEventListener('keydown', key);
    return () => { clearTimeout(f); window.removeEventListener('keydown', key); };
  }, [formOpen]);

  if (loading) return <div className="text-(--muted) text-sm">{tCommon('loading')}</div>;

  return (
    <div className="pf space-y-8">
      {pageErr && <div className="pf-note bad" role="alert" onClick={() => setPageErr("")}>{pageErr}</div>}
      {/* Stats */}
      <section>
        {/* wraps cleanly on phones: title on its own line, the two actions together below it */}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 mb-3">
          <h2 className="text-lg font-semibold text-(--text) whitespace-nowrap">Systeem statistieken</h2>
          <div className="flex items-center gap-2 shrink-0">
            <Link href="/settings/admin/logs" className="text-xs text-(--accent) hover:underline whitespace-nowrap">
              Auditlog bekijken
            </Link>
            <button onClick={loadStats} className="text-xs text-(--muted) hover:text-(--text) px-2 py-1 rounded hover:bg-(--input)">
              Vernieuwen
            </button>
          </div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {[
            { label: 'Gebruikers', val: stats?.users },
            { label: 'Gesprekken', val: stats?.conversations },
            { label: 'Berichten', val: stats?.messages },
            { label: 'Totaal tokens', val: stats?.totalTokens },
          ].map((s) => (
            <div key={s.label} className="bg-(--input) border border-(--border) rounded-card p-4">
              <div className="text-xs text-(--muted) mb-1">{s.label}</div>
              <div className="text-xl font-semibold text-(--text)">
                {s.val === undefined ? '…' : fmt(s.val)}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Sessions modal */}
      {sessionsUser && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center px-4" onClick={() => setSessionsUser(null)}>
          <div className="bg-(--bg) border border-(--border) rounded-card p-5 max-w-2xl w-full max-h-[80vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-semibold text-(--text)">Sessies — {sessionsUser.email}</h3>
              <button onClick={() => setSessionsUser(null)} className="text-(--muted) hover:text-(--text)">✕</button>
            </div>
            <div className="mb-3">
              <ConfirmInline prompt={`Alle sessies van ${sessionsUser.email} intrekken?`} yes="Intrekken" onConfirm={() => void revokeAllSessions()}
                trigger={(open) => <button onClick={open} disabled={sessions.length === 0} className="pf-btn dng pf-t32">Alle sessies intrekken</button>} />
            </div>
            {sessionsLoading ? (
              <div className="text-(--muted) text-sm">Laden…</div>
            ) : sessions.length === 0 ? (
              <div className="text-(--muted) text-sm">Geen actieve sessies.</div>
            ) : (
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-(--border) text-left text-(--muted)">
                    <th className="py-2">Aangemaakt</th>
                    <th className="py-2">Verloopt</th>
                    <th className="py-2">IP</th>
                    <th className="py-2">User-Agent</th>
                  </tr>
                </thead>
                <tbody>
                  {sessions.map((s) => (
                    <tr key={s.id} className="border-b border-(--border) last:border-0">
                      <td className="py-2 text-(--muted)">{new Date(s.created_at).toLocaleString('nl-NL')}</td>
                      <td className="py-2 text-(--muted)">{new Date(s.expires_at).toLocaleString('nl-NL')}</td>
                      <td className="py-2 text-(--muted)">{s.ip_address ?? '—'}</td>
                      <td className="py-2 text-(--muted) truncate max-w-[200px]" title={s.user_agent ?? ''}>{s.user_agent ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* Users list */}
      <section>
        <PfHead title={`${t('usersTitle')} (${users.length})`} desc={<span className="md:hidden">{users.length} gebruikers</span>}>
          <button type="button" className="pf-btn pri" aria-expanded={formOpen} onClick={() => setFormOpen((o) => !o)}>
            <span key={String(formOpen)} className="pf-fade inline-flex items-center gap-1.5">
              {formOpen ? <>Sluiten<span className="w-3.5 h-3.5 inline-flex" style={{ transform: 'rotate(180deg)' }}>{Ico.chev}</span></> : <>+ Gebruiker toevoegen</>}
            </span>
          </button>
        </PfHead>
        <div className={`pf-fold${formOpen ? ' open' : ''}`} aria-hidden={!formOpen} {...(!formOpen ? { inert: true } : {})}>
          <div>
            <form onSubmit={handleCreate} className="pf-card" style={{ padding: 16, marginBottom: 16 }}>
              <div className="ad-grid">
                <div>
                  <label className="pf-lbl" htmlFor="nu-user">{t('username')}</label>
                  <input id="nu-user" ref={firstField} type="text" value={username} onChange={(e) => setUsername(e.target.value)} required
                    placeholder={t('usernamePlaceholder')} className="pf-field" />
                </div>
                <div>
                  <label className="pf-lbl" htmlFor="nu-name">{t('fullName')}</label>
                  <input id="nu-name" type="text" value={name} onChange={(e) => setName(e.target.value)} required
                    placeholder={t('fullNamePlaceholder')} className="pf-field" />
                </div>
                <div>
                  <label className="pf-lbl" htmlFor="nu-pw">{t('password')}</label>
                  <input id="nu-pw" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8}
                    autoComplete="new-password" placeholder={t('passwordPlaceholder')} className="pf-field" />
                </div>
                <div>
                  <label className="pf-lbl" htmlFor="nu-role">{t('role')}</label>
                  <select id="nu-role" value={role} onChange={(e) => setRole(e.target.value as 'user' | 'admin')} className="pf-field">
                    <option value="user">{t('roleUser')}</option>
                    <option value="admin">{t('roleAdmin')}</option>
                  </select>
                </div>
              </div>
              <div className="ad-submit">
                {createMsg && <span className="text-xs" style={{ color: 'var(--bad)' }} role="alert">{createMsg}</span>}
                <button type="submit" disabled={creating} className="pf-btn pri">{creating ? t('creating') : t('createBtn')}</button>
              </div>
            </form>
          </div>
        </div>
        {error && (
          <div className="pf-note bad" role="alert">{error}</div>
        )}
        <div className="space-y-2">
          {users.map((u, i) => {
            const self = u.id === currentUser?.id;
            const open = editing === u.id;
            return (
              <div key={u.id} className={`user-card pf-in ${open ? 'is-open' : ''}${u.id === newId ? ' pf-hi' : ''}`} style={{ '--i': Math.min(i, 10) } as React.CSSProperties}>
                <button type="button" className="w-full flex items-center gap-3 text-left" aria-expanded={open}
                  onClick={() => { setEditing(open ? null : u.id); setPwNew(''); setRowMsg(''); }}>
                  <span className="user-initial" aria-hidden>{(u.name?.[0] ?? u.email[0] ?? '?').toUpperCase()}</span>
                  <span className="flex-1 min-w-0">
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="font-medium text-(--text) text-sm truncate">{u.name || u.email}</span>
                      {self && <span className="text-[11px] text-(--muted)">(jij)</span>}
                    </span>
                    <span className="block text-xs text-(--muted) truncate">{u.email} · {u.conversation_count} gesprekken</span>
                  </span>
                  <span className={`role-pill ${u.role === 'admin' ? 'is-admin' : ''}`}>{u.role === 'admin' ? t('roleAdmin') : t('roleUser')}</span>
                  {!u.is_active && <span className="role-pill is-off">Uit</span>}
                  <svg className={`w-4 h-4 text-(--muted) shrink-0 transition-transform duration-200 ${open ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                </button>

                {open && (
                  <div className="user-edit">
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div>
                        <p className="text-xs text-(--muted) mb-1.5">Rol</p>
                        <div className="sub-tabs">
                          {(['user', 'admin'] as const).map((r) => (
                            u.role === r || self ? (
                              <button key={r} type="button" disabled
                                className={`sub-tab ${u.role === r ? 'sub-tab-on role-on' : ''}`}>
                                {r === 'admin' ? t('roleAdmin') : t('roleUser')}
                              </button>
                            ) : (
                              <ConfirmInline key={r} prompt="Zeker? Wordt overal afgemeld" yes="Ja" onConfirm={() => void handleToggleRole(u)}
                                trigger={(open) => <button type="button" onClick={open} className="sub-tab">{r === 'admin' ? t('roleAdmin') : t('roleUser')}</button>} />
                            )
                          ))}
                        </div>
                        {self && <p className="text-[11px] text-(--muted) mt-1.5">Je eigen rol kun je niet wijzigen.</p>}
                      </div>
                      <div>
                        <p className="text-xs text-(--muted) mb-1.5">Account</p>
                        <div className="flex items-center gap-3 h-11">
                          <Toggle checked={u.is_active} disabled={self} label="Account actief" onChange={() => void handleToggleActive(u.id, u.is_active)} />
                          <span className="text-sm text-(--text)">{u.is_active ? 'Actief: kan inloggen' : 'Uitgeschakeld'}</span>
                        </div>
                      </div>
                    </div>

                    <div className="mt-4">
                      <p className="text-xs text-(--muted) mb-1.5">Nieuw wachtwoord instellen</p>
                      <div className="flex gap-2">
                        <input type="password" value={pwNew} onChange={(e) => setPwNew(e.target.value)} minLength={8}
                          placeholder="Minimaal 8 tekens…" autoComplete="new-password" aria-label="Nieuw wachtwoord"
                          className="pf-field flex-1 min-w-0" />
                        <ConfirmInline prompt="Zeker? Wordt overal afgemeld" yes="Instellen" onConfirm={() => void handleSetPassword(u)}
                          trigger={(open) => <button type="button" disabled={pwNew.length < 8} onClick={open} className="pf-btn pri">Instellen</button>} />
                      </div>
                    </div>

                    {rowMsg && <p className="pf-note ok mt-3" role="status">{rowMsg}</p>}

                    <div className="flex flex-wrap gap-2 mt-4 pt-4 border-t border-(--border)">
                      <button type="button" onClick={() => openSessions(u)} className="pf-btn">Sessies bekijken</button>
                      {!self && (
                        <ConfirmInline prompt={t('deleteConfirm', { email: u.email })} yes={t('deleteUser')} onConfirm={() => void handleDelete(u.id, u.email)}
                          trigger={(open) => <button type="button" onClick={open} className="pf-btn dng">{t('deleteUser')}</button>} />
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
