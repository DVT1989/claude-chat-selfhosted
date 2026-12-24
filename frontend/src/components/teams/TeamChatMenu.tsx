'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { conversations as convApi, teamsApi } from '@/lib/api';
import { useChatStore } from '@/lib/store';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import AvatarDialog from '@/components/AvatarDialog';
import type { Conversation, Team } from '@/types';

export interface ChatMenuState { id: string; x: number; y: number }

/** Long-press (phone) and right-click (desktop) on a team chat row: same press pattern as ConversationList. */
export function useChatPress(open: (s: ChatMenuState) => void) {
  const press = useRef<{ timer: number | null; fired: boolean }>({ timer: null, fired: false });
  const cancel = () => { if (press.current.timer) window.clearTimeout(press.current.timer); press.current.timer = null; };
  return {
    rowProps: (id: string) => ({
      onTouchStart: (e: React.TouchEvent) => {
        const x = e.touches[0]?.clientX ?? 0, y = e.touches[0]?.clientY ?? 0;
        press.current.fired = false;
        press.current.timer = window.setTimeout(() => { press.current.fired = true; navigator.vibrate?.(12); open({ id, x, y }); }, 550);
      },
      onTouchMove: cancel,
      onTouchEnd: cancel,
      onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); cancel(); open({ id, x: e.clientX, y: e.clientY }); },
      onClick: (e: React.MouseEvent) => { if (press.current.fired) { e.preventDefault(); press.current.fired = false; } },
    }),
  };
}

/** Actions for one team chat. Only rendered for the writer or the team owner (the backend checks it again). */
export default function TeamChatMenu({ team, conv, menu, onClose, onDeleted }: {
  team: Team; conv: Conversation; menu: ChatMenuState; onClose: () => void; onDeleted: (id: string) => void;
}) {
  const t = useTranslations('teams');
  const tc = useTranslations('conversations');
  const { updateConversation, removeConversation } = useChatStore();
  const [view, setView] = useState<'main' | 'channel' | 'rename'>('main');
  const [name, setName] = useState(conv.title);
  const [avatar, setAvatar] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [onClose]);

  async function rename() {
    const title = name.trim();
    if (!title || title === conv.title) { onClose(); return; }
    try { await convApi.update(conv.id, { title }); updateConversation(conv.id, { title }); onClose(); }
    catch (e) { setErr((e as Error).message); }
  }
  async function moveTo(tp: string | null) {
    try { await teamsApi.setProject(conv.id, tp); updateConversation(conv.id, { team_project_id: tp }); onClose(); }
    catch (e) { setErr((e as Error).message); }
  }
  async function exportChat() {
    onClose();
    try {
      const r = await convApi.export(conv.id);
      if (!r.ok) return;
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement('a'); a.href = url; a.download = `${conv.title.replace(/[^\w-]+/g, '_').slice(0, 60) || 'chat'}.json`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch { /* ignore */ }
  }
  async function del() {
    onClose();
    if (!confirm(tc('confirmDelete', { title: conv.title }))) return;
    try { await convApi.delete(conv.id); removeConversation(conv.id); onDeleted(conv.id); } catch { /* ignore */ }
  }

  if (avatar) return <AvatarDialog conv={conv} onClose={onClose} onSaved={(a) => updateConversation(conv.id, { avatar: a })} />;
  const w = typeof window !== 'undefined' ? window.innerWidth : 1200, h = typeof window !== 'undefined' ? window.innerHeight : 800;
  return createPortal(
    <div className="cm-root">
      <div className="cm-backdrop" onMouseDown={onClose} />
      <div data-chat-menu role="menu" className="cm" style={{ '--x': `${Math.min(menu.x, w - 248)}px`, '--y': `${Math.min(menu.y, h - 300)}px` } as React.CSSProperties}>
        <p className="cm-title truncate">{conv.title}</p>
        {view === 'main' && (
          <>
            <button role="menuitem" className="pm-item" onClick={() => setView('rename')}>{NavIcons.pencil('w-[18px] h-[18px]')}<span>{t('chatRename')}</span></button>
            <button role="menuitem" className="pm-item" onClick={() => setAvatar(true)}>{NavIcons.chat('w-[18px] h-[18px]')}<span>{tc('changeAvatar')}</span></button>
            {team.projects.length > 0 && (
              <button role="menuitem" className="pm-item" onClick={() => setView('channel')}>
                {NavIcons.folder('w-[18px] h-[18px]')}<span className="flex-1 text-left">{t('chatMoveProject')}</span>
                <span className="rotate-180 text-(--muted)">{NavIcons.back('w-4 h-4')}</span>
              </button>
            )}
            <button role="menuitem" className="pm-item" onClick={() => void exportChat()}>{NavIcons.download('w-[18px] h-[18px]')}<span>{t('chatExport')}</span></button>
            <button role="menuitem" className="pm-item pm-item-danger" onClick={() => void del()}>{NavIcons.trash('w-[18px] h-[18px]')}<span>{tc('delete')}</span></button>
          </>
        )}
        {view === 'rename' && (
          <form className="flex gap-2 px-2 pb-1 pt-1" onSubmit={(e) => { e.preventDefault(); void rename(); }}>
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={200} aria-label={t('chatRename')}
              className="min-w-0 flex-1 h-10 px-3 rounded-lg border border-(--border) bg-(--input) text-sm text-(--text) focus:outline-none focus:border-(--accent)" />
            <button type="submit" className="pd-btn pd-btn-primary">{t('chatSave')}</button>
          </form>
        )}
        {view === 'channel' && (
          <>
            <button role="menuitem" className="pm-item" onClick={() => setView('main')}>{NavIcons.back('w-[18px] h-[18px]')}<span>{t('chatMoveProject')}</span></button>
            <div className="cm-scroll">
              {[{ id: null as string | null, name: team.name, restricted: false }, ...team.projects].map((c) => {
                const cur = (conv.team_project_id ?? null) === c.id;
                return (
                  <button key={c.id ?? 'team'} role="menuitemradio" aria-checked={cur} disabled={cur} className="pm-item" onClick={() => void moveTo(c.id)}>
                    {c.restricted ? NavIcons.lock('w-[18px] h-[18px]') : NavIcons.folder('w-[18px] h-[18px]')}
                    <span className="flex-1 text-left truncate">{c.name}</span>
                    {cur && <span className="text-(--accent)">{NavIcons.check('w-4 h-4')}</span>}
                  </button>
                );
              })}
            </div>
          </>
        )}
        {err && <p role="alert" className="px-3 py-2 text-[12.5px] text-(--danger,#e5484d)">{err}</p>}
      </div>
    </div>,
    document.body,
  );
}
