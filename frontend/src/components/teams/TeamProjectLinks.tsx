'use client';

import { useCallback, useEffect, useState } from 'react';
import { teamsApi } from '@/lib/api';
import { useTranslations } from '@/lib/i18n';
import { Toggle } from '@/components/settings/SettingRow';
import { NavIcons } from '@/components/navItems';
import { InheritBar } from './ProjectGlyph';
import type { TeamProjectLinks, TeamProjectLink } from '@/types';

/** Koppelingen tab of a project: the team's connections and agents one by one on or off, plus own ones added to this project. */
export default function TeamProjectLinksTab({ teamId, tp, manage }: { teamId: string; tp: string; manage: boolean }) {
  const t = useTranslations('teams');
  const [data, setData] = useState<TeamProjectLinks | null>(null);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    try { setData(await teamsApi.projects.links(teamId, tp)); setErr(''); } catch (e) { setErr((e as Error).message); }
  }, [teamId, tp]);
  useEffect(() => { setData(null); void load(); }, [load]);

  async function set(kind: 'connector' | 'agent', refId: string, o: { enabled?: boolean; add?: boolean }) {
    try { await teamsApi.projects.setLink(teamId, tp, { kind, refId, ...o }); await load(); } catch (e) { setErr((e as Error).message); }
  }
  if (!data) return <div className="flex-1 p-6 text-(--muted) text-sm" aria-busy>{err}</div>;

  const group = (kind: 'connector' | 'agent', title: string, rows: TeamProjectLink[], avail: Array<{ id: string; name: string }>) => {
    const team = rows.filter((r) => r.source === 'team'), own = rows.filter((r) => r.source === 'own');
    return (
      <section className="tm-lgrp tm-fade">
        <h2 className="kn-sec">{title}</h2>
        {team.length > 0 && <p className="tm-lsub">{t('projLinksTeam')}</p>}
        {team.map((r) => (
          <div key={r.id} className="tm-lrow"><span className="min-w-0 flex-1 truncate">{r.name}</span>
            <Toggle checked={r.enabled} label={r.name} disabled={!manage} onChange={(v) => void set(kind, r.id, { enabled: v })} /></div>
        ))}
        {own.length > 0 && <p className="tm-lsub">{t('projLinksOwn')}</p>}
        {own.map((r) => (
          <div key={r.id} className="tm-lrow"><span className="min-w-0 flex-1 truncate">{r.name}</span>
            <button type="button" className="pv-icon-btn" title={t('projRemoveOwn')} aria-label={`${t('projRemoveOwn')}: ${r.name}`} onClick={() => void set(kind, r.id, { add: false })}>{NavIcons.trash('w-4 h-4')}</button></div>
        ))}
        {avail.length > 0 && <p className="tm-lsub">{t('projAddOwn')}</p>}
        {avail.map((r) => (
          <div key={r.id} className="tm-lrow"><span className="min-w-0 flex-1 truncate text-(--muted)">{r.name}</span>
            <button type="button" className="pv-icon-btn" title={t('projAddOwn')} aria-label={`${t('projAddOwn')}: ${r.name}`} onClick={() => void set(kind, r.id, { add: true })}>{NavIcons.plus('w-4 h-4')}</button></div>
        ))}
        {rows.length + avail.length === 0 && <p className="tm-lsub">{t('projNone')}</p>}
      </section>
    );
  };
  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 md:px-7">
      <InheritBar text={t('projLinksHint')} />
      {err && <p role="alert" className="tm-err">{err}</p>}
      {group('connector', t('projConnectors'), data.connectors, data.available.connectors)}
      {group('agent', t('projAgents'), data.agents, data.available.agents)}
    </div>
  );
}
