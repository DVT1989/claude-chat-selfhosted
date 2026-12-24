'use client';

import { useRef } from 'react';

/** Count pill on a rail/tab tile. Pops in on an increase (remount via key); a decrease changes without animation. */
export default function RailBadge({ n, label }: { n: number; label: string }) {
  const prev = useRef(0);
  const gen = useRef(0);
  if (n > prev.current) gen.current += 1;
  prev.current = n;
  if (n <= 0) return null;
  return <span key={gen.current} className="rail-badge" aria-label={label}>{n > 9 ? '9+' : n}</span>;
}
