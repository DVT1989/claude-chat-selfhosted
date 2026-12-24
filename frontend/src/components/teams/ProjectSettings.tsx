'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { teamsApi } from '@/lib/api';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import UserAvatar from '@/components/UserAvatar';
import type { Team, TeamProjectDetail } from '@/types';

/** Project settings: a drawer on desktop, a sheet on phones. Name, access (all team members or a selection), the 365 folder (read-only here) and delete. */
export default function ProjectSettings({ team, detail, onClose, onSaved, onDeleted }: {
  team: Team; detail: TeamProjectDetail; onClose: () => void; onSaved: () => void; onDeleted: () => void;
}) {
  const t = useTranslations('teams');
  const [name, setName] = useState(detail.name);
  const [restricted, setRestricted] = useState(detail.restricted);
  const [sel, setSel] = useState<Set<string>>(new Set(detail.memberIds));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [sure, setSure] = useState(false);
  const [closing, setClosing] = useState(false);

  const close = () => { setClosing(true); window.setTimeout(onClose, 200); };
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setClosing(true); window.setTimeout(onClose, 200); } };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [onClose]);

  const toggle = (id: string) => setSel((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  async function save() {
    if (!name.trim() || busy) return;
    setBusy(true); setErr('');
    try {
      await teamsApi.projects.patch(team.id, detail.id, { name: name.trim(), restricted, ...(restricted ? { memberIds: [...sel] } : {}) });
      onSaved(); close();
    } catch (e) { setErr((e as Error).message || t('projectExists')); } finally { setBusy(false); }
  }
  async function remove() {
    setBusy(true);
    try { await teamsApi.projects.remove(team.id, detail.id); onDeleted(); } catch (e) { setErr((e as Error).message); setBusy(false); }
  }

  return createPortal(
    <div className={clsx('tm-dr-root', closing && 'tm-dr-out')}>
      <div className="tm-dr-scrim" onMouseDown={close} />
      <div className="tm-dr" role="dialog" aria-modal="true" aria-label={t('projSettings')}>
        <i className="sw-grip" aria-hidden />
        <h3>{t('projSettings')}</h3>
        <label className="tm-lbl" htmlFor="tp-name">{t('projName')}</label>
        <input id="tp-name" className="tm-field" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        <span className="tm-lbl">{t('projAccess')}</span>
        <div className="tm-seg" role="radiogroup" aria-label={t('projAccess')}>
          <button type="button" role="radio" aria-checked={!restricted} className={clsx(!restricted && 'on')} onClick={() => setRestricted(false)}>{t('accessAll')}</button>
          <button type="button" role="radio" aria-checked={restricted} className={clsx(restricted && 'on')} onClick={() => setRestricted(true)}>{t('accessSel')}</button>
        </div>
        {restricted && (
          <div className="tm-members tm-fade" role="group" aria-label={t('projMembers')}>
            {team.members.map((m) => {
              const on = sel.has(m.id);
              return (
                <button type="button" key={m.id} role="checkbox" aria-checked={on} className="tm-mrow" onClick={() => toggle(m.id)}>
                  <span className="tm-mav"><UserAvatar user={{ avatar: m.avatar, name: m.name, email: m.id }} /></span>
                  <span className="min-w-0 flex-1 truncate text-left">{m.name}</span>
                  <i className={clsx('tm-cb', on && 'on')}>{on && NavIcons.check('w-3.5 h-3.5')}</i>
                </button>
              );
            })}
          </div>
        )}
        <span className="tm-lbl">{t('projFolder')}</span>
        <p className="tm-note">{detail.folder ? `${detail.folder.siteName ? `${detail.folder.siteName} / ` : ''}${detail.folder.name}` : t('projFolderNone')}</p>
        {err && <p role="alert" className="tm-err">{err}</p>}
        <div className="tm-danger">
          {!sure ? (
            <button type="button" className="tm-btn tm-btn-line-bad" onClick={() => setSure(true)}>{NavIcons.trash('w-4 h-4')}{t('projDelete')}</button>
          ) : (
            <div className="tm-fade">
              <p className="tm-note" role="alert">{t('projDeleteSure', { name: detail.name, n: detail.chat_count })}</p>
              <div className="tm-btns">
                <button type="button" className="tm-btn" onClick={() => setSure(false)}>{t('projCancel')}</button>
                <button type="button" className="tm-btn tm-btn-bad" disabled={busy} onClick={() => void remove()}>{t('projDeleteYes')}</button>
              </div>
            </div>
          )}
        </div>
        <div className="tm-btns">
          <button type="button" className="tm-btn" onClick={close}>{t('projCancel')}</button>
          <button type="button" className="tm-btn tm-btn-pri" disabled={busy || !name.trim()} onClick={() => void save()}>{t('projSave')}</button>
        </div>
      </div>
    </div>, document.body);
}
