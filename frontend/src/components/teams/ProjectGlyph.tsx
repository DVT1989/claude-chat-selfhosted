import type { CSSProperties } from 'react';
import { projectColor } from '@/components/ProjectDialog';
import { NavIcons } from '@/components/navItems';

/** Project glyph: a square outline in the team colour with a small square inside; a restricted project shows a lock instead. */
export default function ProjectGlyph({ color, lock, big }: { color: string; lock?: boolean; big?: boolean }) {
  return (
    <span aria-hidden className={`tm-pg${big ? ' tm-pg-big' : ''}${lock ? ' tm-pg-lock' : ''}`} style={{ '--tc': projectColor(color) } as CSSProperties}>
      {lock ? NavIcons.lock(big ? 'w-5 h-5' : 'w-2.5 h-2.5') : <i />}
    </span>
  );
}

/** Info bar: the project inherits from the team. */
export function InheritBar({ text }: { text: string }) {
  return (
    <p className="tm-inh" role="note">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>
      <span>{text}</span>
    </p>
  );
}
