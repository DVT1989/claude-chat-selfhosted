'use client';

import { useState } from 'react';
import clsx from 'clsx';

export const Svg = ({ children, className = 'w-4 h-4' }: { children: React.ReactNode; className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);

export const M365_ICON = <path fill="currentColor" stroke="none" d="M3 3h8.5v8.5H3zM12.5 3H21v8.5h-8.5zM3 12.5h8.5V21H3zM12.5 12.5H21V21h-8.5z" />;

export type MailTone = 'ok' | 'read' | 'err';

/** One line in the E-mail list: provider tile, name, status line with dot, edit button that folds open the options (ll-fold). */
export default function MailItem({ tint, icon, name, label, tone, status, fresh, children }: {
  tint: string; icon: React.ReactNode; name: string; label: string; tone: MailTone; status: string; fresh?: boolean; children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={clsx('em-item', fresh && 'em-new')}>
      <div className="em-row">
        <span className={clsx('em-tile', tint)}><Svg className="w-[18px] h-[18px]">{icon}</Svg></span>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-(--text) truncate">{name}</p>
          <p className={clsx('flex items-center gap-1.5 text-xs mt-px', tone === 'err' ? 'text-red-700 dark:text-red-400' : 'text-(--muted)')}>
            <i className={clsx('em-dot', tone === 'read' && 'is-read', tone === 'err' && 'is-err')} />
            <span className="truncate">{status}</span>
          </p>
        </div>
        <button type="button" className="em-edit" aria-expanded={open} aria-label={`Opties ${label} ${name}`} onClick={() => setOpen(!open)}>
          <Svg><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></Svg>
        </button>
      </div>
      <div className={clsx('ll-fold', !open && 'is-shut')}>
        <div><div className="em-panel">{children}</div></div>
      </div>
    </div>
  );
}
