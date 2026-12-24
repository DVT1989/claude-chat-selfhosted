'use client';

import { useCallback, useEffect, useState } from 'react';
import { teamsApi } from '@/lib/api';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import { ConfirmInline } from '@/components/settings/ui';
import UserAvatar from '@/components/UserAvatar';
import M365Connect from './M365Connect';
import type { TeamFilesState } from './TeamFiles';
import type { Team, TeamLink } from '@/types';

type Links = { can_manage: boolean; shared: TeamLink[]; available: TeamLink[] };

/** Koppelingen tab: the team link (Microsoft 365), links members share, and your own. The Microsoft status comes from TeamView (shared with Bestanden). */
export default function TeamLinks({ team, fs }: { team: Team; fs: TeamFilesState }) {
  const t = useTranslations('teams.links');
  const [data, setData] = useState<Links | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const { reload } = fs;

  const load = useCallback(async () => {
    try { setData(await teamsApi.links.get(team.id)); setErr(''); } catch (e) { setErr((e as Error).message); }
  }, [team.id]);
  useEffect(() => { void load(); void reload(); }, [load, reload]);

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusy(id); setErr('');
    try { await fn(); await load(); } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  }
  const manage = !!data?.can_manage;
  const Sec = ({ title, tag, text }: { title: string; tag: string; text: string }) => (
    <div className="kn-secw">
      <h2 className="kn-sec">{title}<span className="kn-tag2">{tag}</span></h2>
      <p>{text}</p>
    </div>
  );
  const row = (l: TeamLink, i: number, shared: boolean) => {
    const by = l.mine ? null : team.members.find((m) => m.name === l.by);
    return (
      <li key={l.id} className="kn-doc kn-lrow tm-fade" style={{ '--i': Math.min(i, 12) } as React.CSSProperties}>
        <span className="kn-docicon" aria-hidden>{NavIcons.connectors('w-4 h-4')}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] font-medium text-(--text)">{l.name}</span>
          <span className="kn-l2">
            {l.type.toUpperCase()}
            {shared && l.mine && <> · <span className="kn-av"><UserAvatar /></span>{t('youShare')}</>}
            {shared && !l.mine && l.by && <> · {by && <span className="kn-av"><UserAvatar user={{ avatar: by.avatar, name: by.name, email: by.id }} /></span>}{t('sharedBy', { name: l.by })}</>}
          </span>
        </span>
        {manage && (shared
          ? <ConfirmInline prompt={t('sure')} yes={t('yes')} no={t('no')} onConfirm={() => act(l.id, () => teamsApi.links.unlink(team.id, l.id))}
              trigger={(open) => <button className="kn-btn kn-btn-s" disabled={busy === l.id} onClick={open}>{t('stopShare')}</button>} />
          : <button className="kn-btn kn-btn-s" disabled={busy === l.id} onClick={() => act(l.id, () => teamsApi.links.link(team.id, l.id))}>{t('shareWith')}</button>)}
      </li>
    );
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="tm-wrap space-y-4">
        <p className="text-[13.5px] text-(--muted)">{t('intro')}</p>
        {err && <p role="alert" className="tm-fade kn-err">{err}</p>}

        <Sec title={t('secTeam')} tag={t('tagTeam')} text={t('descTeam')} />
        <M365Connect team={team} fs={fs} variant="card" />

        <Sec title={t('secShared')} tag={t('tagShared')} text={t('descShared')} />
        {data && data.shared.length === 0 && <p className="tm-fade text-(--muted) text-[13.5px] text-center py-3">{t('none')}</p>}
        {data && data.shared.length > 0 && <ul className="tm-card !p-0 overflow-hidden">{data.shared.map((l, i) => row(l, i, true))}</ul>}

        {manage && (
          <>
            <Sec title={t('secAvailable')} tag={t('tagMine')} text={t('descMine')} />
            {data && data.available.length === 0 && <p className="tm-fade text-(--muted) text-[13.5px] text-center py-3">{t('noneAvailable')}</p>}
            {data && data.available.length > 0 && <ul className="tm-card !p-0 overflow-hidden">{data.available.map((l, i) => row(l, i, false))}</ul>}
          </>
        )}
      </div>
    </div>
  );
}
