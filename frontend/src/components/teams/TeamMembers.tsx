'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { projectsApi, teamsApi } from '@/lib/api';
import { useAuthStore } from '@/lib/store';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import UserAvatar from '@/components/UserAvatar';
import ShareDialog from '@/components/ShareDialog';
import type { Project, Team, TeamMember, TeamRole, TeamUsageRow } from '@/types';

type Range = '7d' | 'month' | 'prev';
type Cand = { id: string; name: string; avatar: string | null; email?: string };

/** Leden tab: roles, invite, remove, usage per member and a way into the agents of the team. */
/** Set by the Uitnodigen button: the search field takes focus once the Leden tab shows. */
export const inviteFocus = { pending: false };

export default function TeamMembers({ team, onChanged }: { team: Team; onChanged: () => void | Promise<void> }) {
  const t = useTranslations('teams');
  const me = useAuthStore((s) => s.user?.id);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [myRole, setMyRole] = useState<TeamRole>(team.role);
  const [q, setQ] = useState('');
  const [cands, setCands] = useState<Cand[]>([]);
  const [range, setRange] = useState<Range>('7d');
  const [usage, setUsage] = useState<TeamUsageRow[]>([]);
  const [share, setShare] = useState<Project | null>(null);
  const [err, setErr] = useState('');
  const manage = myRole === 'owner' || myRole === 'admin';
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const go = () => { if (inviteFocus.pending && searchRef.current) { inviteFocus.pending = false; searchRef.current.focus(); } };
    go();
    window.addEventListener('cc:invite-focus', go);
    return () => window.removeEventListener('cc:invite-focus', go);
  }, [manage]);

  const load = useCallback(async () => {
    try { const r = await teamsApi.members(team.id); setMembers(r.members); setMyRole(r.my_role); } catch { /* ignore */ }
  }, [team.id]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { teamsApi.usage(team.id, range).then((r) => setUsage(r.usage)).catch(() => setUsage([])); }, [team.id, range]);
  useEffect(() => {
    if (!manage || q.trim().length < 2) { setCands([]); return; }
    const h = setTimeout(() => { projectsApi.candidates(team.id, q.trim()).then((r) => setCands(r.users)).catch(() => setCands([])); }, 200);
    return () => clearTimeout(h);
  }, [q, team.id, manage]);

  async function act(fn: () => Promise<unknown>) {
    setErr('');
    try { await fn(); await load(); await onChanged(); } catch (e) { setErr((e as Error).message); }
  }
  async function openAgents() {
    try { const p = (await projectsApi.list()).projects.find((x) => x.id === team.id); if (p) setShare(p); } catch { /* ignore */ }
  }
  const roleLabel = (r: TeamRole) => t(r === 'owner' ? 'roleOwner' : r === 'admin' ? 'roleAdmin' : 'roleMember');
  const byId = new Map(usage.map((u) => [u.user_id, u]));
  const name = (id: string) => members.find((m) => m.id === id)?.name ?? '';

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="tm-wrap space-y-5">
        {manage && (
          <section className="tm-card tm-fade">
            <label className="block text-[13px] font-semibold text-(--muted) mb-2" htmlFor="tm-search">{t('searchPeople')}</label>
            <input id="tm-search" ref={searchRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('searchPeoplePh')}
              className="w-full h-11 px-3 rounded-xl border border-(--border) bg-(--input) text-[15px] text-(--text) focus:outline-none focus:border-(--accent)" />
            {q.trim().length >= 2 && (
              <ul className="mt-2 space-y-1">
                {cands.length === 0 && <li className="text-[13px] text-(--muted) py-2">{t('noCandidates')}</li>}
                {cands.map((c) => (
                  <li key={c.id} className="tm-fade flex items-center gap-3 py-1.5">
                    <UserAvatar size="md" user={{ avatar: c.avatar, name: c.name, email: c.id }} />
                    <span className="min-w-0 flex-1 truncate text-[14.5px] text-(--text)">{c.name}</span>
                    <button className="pd-btn" onClick={() => act(async () => { await projectsApi.addMemberRole(team.id, c.id, 'member'); setQ(''); })}>{t('addAs')}</button>
                  </li>
                ))}
              </ul>
            )}
            {err && <p role="alert" className="mt-2 text-[13px] text-red-400">{err}</p>}
          </section>
        )}

        <ul className="tm-card divide-y divide-(--border) !p-0 overflow-hidden">
          {members.map((m, i) => (
            <li key={m.id} className="tm-row !cursor-default" style={{ '--i': Math.min(i, 12) } as React.CSSProperties}>
              <UserAvatar size="md" user={{ avatar: m.avatar, name: m.name, email: m.id }} />
              <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-(--text)">{m.name}{m.id === me && <span className="text-(--muted) font-normal"> ({t('you')})</span>}</span>
              {m.role === 'owner' || !manage || m.id === me ? (
                <span className={clsx(m.role === 'owner' ? 'tm-owner' : 'text-[13px] text-(--muted)')}>{roleLabel(m.role)}</span>
              ) : (
                <select className="tm-role" value={m.role} aria-label={`${t('role')}: ${m.name}`}
                  onChange={(e) => act(() => teamsApi.setRole(team.id, m.id, e.target.value as 'admin' | 'member'))}>
                  <option value="admin">{t('roleAdmin')}</option>
                  <option value="member">{t('roleMember')}</option>
                </select>
              )}
              {m.role !== 'owner' && (manage || m.id === me) && (
                <button className="pv-icon-btn" title={m.id === me ? t('leave') : t('remove')} aria-label={`${m.id === me ? t('leave') : t('remove')}: ${m.name}`}
                  onClick={() => act(() => projectsApi.removeMember(team.id, m.id))}>{NavIcons.trash('w-4 h-4')}</button>
              )}
            </li>
          ))}
        </ul>

        <section className="tm-card tm-fade">
          <div className="flex items-center gap-2 flex-wrap mb-3">
            <h2 className="flex-1 min-w-0 text-[15px] font-semibold text-(--text)">{t('usage')}</h2>
            {(['7d', 'month', 'prev'] as Range[]).map((r) => (
              <button key={r} onClick={() => setRange(r)} aria-pressed={range === r} className={clsx('tm-chip !h-8 !px-3 !text-[13px]', range === r && 'tm-chip-on')}>
                {t(r === '7d' ? 'usage7' : r === 'month' ? 'usageMonth' : 'usagePrev')}
              </button>
            ))}
          </div>
          {usage.length === 0 ? <p className="text-[13px] text-(--muted)">{t('usageNone')}</p> : (
            <ul className="space-y-3">
              {members.filter((m) => byId.has(m.id)).map((m) => { const u = byId.get(m.id)!; return (
                <li key={m.id}>
                  <div className="flex justify-between text-[13.5px] text-(--text)"><span className="truncate">{name(m.id)}</span><span className="text-(--muted) shrink-0">{u.questions} {t('questions')} · {u.tokens.toLocaleString()} {t('tokens')}</span></div>
                  <div className="tm-bar mt-1"><i style={{ width: `${Math.max(2, Math.round(u.share * 100))}%`, background: 'var(--accent)' }} /></div>
                </li>
              ); })}
            </ul>
          )}
          <p className="mt-3 text-[12.5px] text-(--muted)">{t('usageHint')}</p>
        </section>

        <section className="tm-card tm-fade">
          <h2 className="text-[15px] font-semibold text-(--text)">{t('agents')}</h2>
          <p className="mt-1 text-[13px] text-(--muted)">{t('agentsHint')}</p>
          {manage && <button className="pd-btn mt-3" onClick={openAgents}>{t('manageAgents')}</button>}
        </section>
      </div>
      {share && <ShareDialog project={share} onClose={() => setShare(null)} onChanged={() => { void load(); void onChanged(); }} onLeft={() => { setShare(null); void onChanged(); }} />}
    </div>
  );
}
