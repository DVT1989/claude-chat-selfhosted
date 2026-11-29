'use client';
import { useEffect, useState } from 'react';
import type { ConvAvatarSetting } from '@/types';

/** Round avatar with the conversation's initials on a colour derived from its id, like WhatsApp contacts.
 * An own avatar (emoji or image) replaces the initials. While Claude works in the chat a glowing ring
 * in the theme accent spins around it. */
export function initials(title: string): string {
  const words = title.replace(/[^0-9A-Za-zÀ-ÖØ-öø-ÿ\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  return (words[0][0] + (words[1]?.[0] ?? '')).toUpperCase();
}

export function hueOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 360;
}

export default function ConvAvatar({ id, title, avatar, busy, className = 'w-12 h-12 text-base' }: {
  id: string; title: string; avatar?: ConvAvatarSetting | null; busy?: boolean; className?: string;
}) {
  const hue = hueOf(id);
  // The ring draws itself in clockwise from 12 o'clock when work starts and wipes out the same way when it stops.
  const [ring, setRing] = useState<'in' | 'out' | null>(busy ? 'in' : null);
  useEffect(() => { setRing(r => (busy ? 'in' : r ? 'out' : null)); }, [busy]);
  return (
    <span
      aria-hidden
      className={`conv-avatar relative shrink-0 rounded-full flex items-center justify-center font-semibold select-none ${ring ? 'conv-busy' : ''} ${avatar ? 'conv-avatar-own' : ''} ${className}`}
      style={{ '--h': hue } as React.CSSProperties}
    >
      {ring && (
        <span
          className={`conv-ring conv-ring-${ring}`}
          onAnimationEnd={e => { if (e.animationName === 'conv-ring-out') setRing(r => (r === 'out' ? null : r)); }}
        />
      )}
      {avatar?.type === 'image'
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={`/api/conversations/${id}/avatar.img?v=${avatar.v}`} alt="" className="w-full h-full rounded-full object-cover" draggable={false} />
        : avatar?.type === 'emoji'
          ? <span className="conv-emoji">{avatar.value}</span>
          : initials(title)}
    </span>
  );
}
