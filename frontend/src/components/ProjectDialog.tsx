'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { useTranslations } from '@/lib/i18n';
import { projectsApi } from '@/lib/api';
import { NavIcons } from '@/components/navItems';
import type { Project } from '@/types';

export const PROJECT_COLORS: Record<string, string> = {
  terracotta: '#D97757',
  amber: '#D99A2B',
  olive: '#7A8F3A',
  teal: '#1F9A8A',
  blue: '#3B82F6',
  violet: '#8B5CF6',
  rose: '#E0587A',
  slate: '#71717A',
};

export function projectColor(name: string | undefined): string {
  return PROJECT_COLORS[name ?? ''] ?? PROJECT_COLORS.terracotta;
}

function Ico({ c, children }: { c?: string; children: React.ReactNode }) {
  return <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>;
}

/** Choosable tile icons (Designer, 2026-12-01); unknown keys fall back to folder */
export const PROJECT_ICONS: Record<string, (c?: string) => React.ReactNode> = {
  folder: (c) => NavIcons.folder(c),
  building: (c) => <Ico c={c}><path d="M5 21V4a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v17M15 9h3a1 1 0 0 1 1 1v11M3 21h18M9 7h2M9 11h2M9 15h2" /></Ico>,
  museum: (c) => <Ico c={c}><path d="M3 9l9-5 9 5ZM6 12v6M10 12v6M14 12v6M18 12v6M4 21h16" /></Ico>,
  home: (c) => <Ico c={c}><path d="M4 11l8-7 8 7M6 10v10h12V10M10 20v-5h4v5" /></Ico>,
  briefcase: (c) => <Ico c={c}><rect x="3" y="7" width="18" height="13" rx="2" /><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M3 13h18" /></Ico>,
  users: (c) => <Ico c={c}><circle cx="9" cy="8" r="3" /><path d="M3 20v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1M16 5a3 3 0 0 1 0 6M18 14a5 5 0 0 1 3 5v1" /></Ico>,
  heart: (c) => <Ico c={c}><path d="M12 20S4 15 4 9.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8 2.5C20 15 12 20 12 20Z" /></Ico>,
  star: (c) => <Ico c={c}><path d="M12 3l3 6 6 1-4.5 4.5 1 6.5-5.5-3-5.5 3 1-6.5L3 10l6-1Z" /></Ico>,
  rocket: (c) => <Ico c={c}><path d="M12 3c3 2 5 5 5 9l-2 4H9l-2-4c0-4 2-7 5-9ZM9 16l-3 1 1-4M15 16l3 1-1-4M12 19v2" /><circle cx="12" cy="10" r="1.5" /></Ico>,
  code: (c) => <Ico c={c}><path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13 6l-2 12" /></Ico>,
  server: (c) => <Ico c={c}><rect x="3" y="4" width="18" height="6" rx="2" /><rect x="3" y="14" width="18" height="6" rx="2" /><path d="M7 7h.01M7 17h.01" /></Ico>,
  cloud: (c) => <Ico c={c}><path d="M7 19a4 4 0 0 1-1-7.9 6 6 0 0 1 11.5-1A4.5 4.5 0 0 1 17 19Z" /></Ico>,
  shield: (c) => <Ico c={c}><path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6ZM9 12l2 2 4-4" /></Ico>,
  book: (c) => <Ico c={c}><path d="M5 4h10a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3ZM5 17a3 3 0 0 1 3-3h10" /></Ico>,
  palette: (c) => <Ico c={c}><path d="M12 3a9 9 0 1 0 0 18c1.5 0 2-1 2-2s-1-1.5-1-2.5S14 15 15.5 15H18a3 3 0 0 0 3-3c0-5-4-9-9-9Z" /><path d="M7.5 11h.01M10 7.5h.01M14.5 7.5h.01" /></Ico>,
  globe: (c) => <Ico c={c}><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></Ico>,
};

export function projectIcon(icon: string | undefined | null, c?: string) {
  return (PROJECT_ICONS[icon ?? ''] ?? PROJECT_ICONS.folder)(c);
}

/** Tile in the project's colour with its icon (list cards, project header, move menu) */
export function ProjectTile({ color, icon, size = 40 }: { color: string; icon?: string | null; size?: number }) {
  return (
    <span aria-hidden className="proj-tile shrink-0" style={{ '--pc': projectColor(color), width: size, height: size } as React.CSSProperties}>
      {projectIcon(icon, size >= 40 ? 'w-5 h-5' : 'w-4 h-4')}
    </span>
  );
}

/**
 * New project (name + colour) and project settings (also instructions, delete).
 * Slides up as a sheet on phones and scales in as a dialog on desktop.
 */
export default function ProjectDialog({ project, onClose, onSaved, onDeleted, hideDelete, team }: {
  hideDelete?: boolean;
  /** the project is a team: team wording in the dialog */
  team?: boolean;
  project: Project | null;
  onClose: () => void;
  onSaved: (p: Project) => void;
  onDeleted?: () => void;
}) {
  const t0 = useTranslations('conversations');
  const TEAM: Record<string, string> = { dialogNewTitle: 'teamDlg.newTitle', dialogEditTitle: 'teamDlg.editTitle', name: 'teamDlg.name', namePlaceholder: 'teamDlg.namePlaceholder', deleteProject: 'teamDlg.delete', instructionsPlaceholder: 'teamDlg.instructionsPlaceholder', instructionsHint: 'teamDlg.instructionsHint', confirmDeleteProject: 'teamDlg.confirmDelete' };
  const t: typeof t0 = ((k: string, v?: Record<string, string | number>) => t0((team && TEAM[k]) || k, v)) as typeof t0;
  const editing = !!project;
  const [name, setName] = useState(project?.name ?? '');
  const [color, setColor] = useState(project?.color ?? 'terracotta');
  const [icon, setIcon] = useState(project?.icon && PROJECT_ICONS[project.icon] ? project.icon : 'folder');
  const [instructions, setInstructions] = useState(project?.instructions ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [shown, setShown] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const r = requestAnimationFrame(() => setShown(true));
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', k);
    if (!editing) setTimeout(() => nameRef.current?.focus(), 120);
    return () => { cancelAnimationFrame(r); window.removeEventListener('keydown', k); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function close() {
    setShown(false);
    setTimeout(onClose, 220);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setErr('');
    try {
      const res = editing
        ? await projectsApi.update(project!.id, { name: name.trim(), color, icon, instructions })
        : await projectsApi.create({ name: name.trim(), color, icon, instructions: instructions || undefined });
      onSaved(res.project);
      close();
    } catch (e2) {
      setBusy(false);
      const x = e2 as Error & { status?: number };
      if (x.status === 409) setErr(x.message);
    }
  }

  async function remove() {
    if (!project || !confirm(t('confirmDeleteProject', { name: project.name }))) return;
    try { await projectsApi.delete(project.id); onDeleted?.(); close(); } catch { /* ignore */ }
  }

  return createPortal(
    <div className={clsx('pd-root', shown && 'pd-on')} role="dialog" aria-modal="true" aria-label={editing ? t('dialogEditTitle') : t('dialogNewTitle')}>
      <div className="pd-backdrop" onClick={close} />
      <form className="pd-sheet" onSubmit={(e) => void save(e)}>
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-[17px] font-semibold text-(--text)">{editing ? t('dialogEditTitle') : t('dialogNewTitle')}</h2>
          <ProjectTile color={color} icon={icon} size={36} />
        </div>

        <label className="block mt-4">
          <span className="pd-label">{t('name')}</span>
          <input ref={nameRef} value={name} onChange={(e) => { setName(e.target.value); if (err) setErr(''); }} maxLength={120}
            placeholder={t('namePlaceholder')} className="pd-input" aria-invalid={!!err} />
          {err && <p role="alert" className="tm-fade mt-1.5 text-[13px] text-red-400">{err}</p>}
        </label>

        <div className="mt-4">
          <span className="pd-label">{t('color')}</span>
          <div className="flex flex-wrap gap-2.5 mt-1.5" role="radiogroup" aria-label={t('color')}>
            {Object.entries(PROJECT_COLORS).map(([key, hex]) => (
              <button key={key} type="button" role="radio" aria-checked={color === key} aria-label={t(`colors.${key}`)} title={t(`colors.${key}`)}
                onClick={() => setColor(key)} className={clsx('pd-dot', color === key && 'pd-dot-on')} style={{ '--pc': hex } as React.CSSProperties}>
                {NavIcons.check('w-4 h-4')}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-4">
          <span className="pd-label">{t('icon')}</span>
          <div className="pd-icons mt-1.5" role="radiogroup" aria-label={t('icon')} style={{ '--pc': projectColor(color) } as React.CSSProperties}>
            {Object.keys(PROJECT_ICONS).map((key) => (
              <button key={key} type="button" role="radio" aria-checked={icon === key} aria-label={key} title={key}
                onClick={() => setIcon(key)} className={clsx('pd-ico', icon === key && 'pd-ico-on')}>
                {projectIcon(key, 'w-[22px] h-[22px]')}
              </button>
            ))}
          </div>
        </div>

        <label className="block mt-4">
          <span className="pd-label">{t('instructions')}</span>
          <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={editing ? 7 : 4}
            placeholder={t('instructionsPlaceholder')} className="pd-input pd-area" />
          <span className="block mt-1 text-xs text-(--muted)">{t('instructionsHint')}</span>
        </label>

        <div className="flex items-center gap-2 mt-5">
          {editing && !hideDelete && (
            <button type="button" onClick={() => void remove()} className="pd-btn pd-btn-danger mr-auto">
              {NavIcons.trash('w-4 h-4')}<span>{t('deleteProject')}</span>
            </button>
          )}
          <button type="button" onClick={close} className={clsx('pd-btn', (!editing || hideDelete) && 'ml-auto')}>{t('cancel')}</button>
          <button type="submit" disabled={!name.trim() || busy} className="pd-btn pd-btn-primary">{editing ? t('save') : t('create')}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
