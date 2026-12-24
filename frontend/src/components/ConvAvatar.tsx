'use client';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ConvAvatarSetting } from '@/types';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import type { BusyWho } from '@/lib/api';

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

const MAX_RING = 4;
/** Ring colours: one per person who is busy (max 4, first starter first); null = the viewer's accent. */
function ringColors(who?: BusyWho[], base = 'var(--accent)'): string[] {
  const l = who && who.length ? who.slice(0, MAX_RING) : [{ color: null }];
  return l.map(w => w.color ?? base);
}

/** "Sam + Builder bezig": dots and names in the ring colours, so colour is never the only signal. */
export function BusyNames({ who, className = '', baseColor }: { who: BusyWho[]; className?: string; baseColor?: string }) {
  const t = useTranslations('conversations');
  const col = (w: BusyWho) => w.color ?? baseColor ?? 'var(--accent)';
  return (
    <span className={`conv-who ${className}`}>
      <span className="conv-dots" aria-hidden>{who.map(w => <i key={w.key} style={{ background: col(w) }} />)}</span>
      {who.map((w, i) => (
        <span key={w.key}>{i > 0 && ' + '}<b style={{ '--wc': col(w) } as React.CSSProperties}>{w.name}</b></span>
      ))}
      {' '}{t('busyWord')}
    </span>
  );
}

/** The busy ring shared by every avatar kind: state machine plus the ring element.
 * baseColor = colour of whoever has no own colour (default: the viewer's accent; in a direct agent chat: the agent's). */
export function useBusyRing(busy: boolean | undefined, who?: BusyWho[], baseColor?: string) {
  // The ring draws itself in clockwise from 12 o'clock when work starts and wipes out the same way when it stops.
  // 'on' = fully drawn: no mask, so the conic seam at 12 o'clock does not show as a hairline.
  // Short run-off: busy blips to false between two runs (Claude hands over to an agent, poll lag), so the ring
  // only starts wiping out when nobody has been busy for 1.5 s, and then comes back without redrawing.
  const [active, setActive] = useState(!!busy);
  useEffect(() => {
    if (busy) { setActive(true); return; }
    const tm = setTimeout(() => setActive(false), 1500);
    return () => clearTimeout(tm);
  }, [busy]);
  const [ring, setRing] = useState<'in' | 'on' | 'back' | 'out' | null>(active ? 'in' : null);
  useEffect(() => {
    setRing(r => (active ? (r === 'on' || r === 'in' || r === 'back' ? r : r === 'out' ? 'back' : 'in') : r ? 'out' : null));
  }, [active]);
  // keep the last colours while the ring wipes out, so it does not flash to the accent
  const last = useRef<string[]>(ringColors(who, baseColor));
  if (busy) last.current = ringColors(who, baseColor);
  const cols = last.current;
  const ringStyle = Object.fromEntries([1, 2, 3, 4].map(n => [`--c${n}`, cols[n - 1] ?? 'transparent'])) as React.CSSProperties;
  const ringEl = ring ? (
    <span
      className={`conv-ring conv-ring-${ring} conv-ring-n${cols.length}`}
      style={ringStyle}
      onAnimationEnd={e => {
        if (e.animationName === 'conv-ring-out') setRing(r => (r === 'out' ? null : r));
        if (e.animationName === 'conv-ring-in') setRing(r => (r === 'in' ? 'on' : r));
        if (e.animationName === 'conv-fade-in') setRing(r => (r === 'back' ? 'on' : r));
      }}
    />
  ) : null;
  return { busyClass: ring ? 'conv-busy' : '', ringEl };
}

export default function ConvAvatar({ id, title, avatar, busy, who, icon, className = 'w-12 h-12 text-base' }: {
  id: string; title: string; avatar?: ConvAvatarSetting | null; busy?: boolean; who?: BusyWho[]; icon?: ReactNode; className?: string;
}) {
  const hue = hueOf(id);
  const tc = useTranslations('chat');
  const blank = !title.trim() || title.trim() === tc('newChat');
  const { busyClass, ringEl } = useBusyRing(busy, who);
  return (
    <span
      aria-hidden
      className={`conv-avatar relative shrink-0 rounded-full flex items-center justify-center font-semibold select-none ${busyClass} ${avatar ? 'conv-avatar-own' : ''} ${className}`}
      style={{ '--h': hue } as React.CSSProperties}
    >
      {ringEl}
      {avatar?.type === 'image'
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={`/api/conversations/${id}/avatar.img?v=${avatar.v}`} alt="" className="w-full h-full rounded-full object-cover" draggable={false} />
        : avatar?.type === 'emoji'
          ? <span className="conv-emoji">{avatar.value}</span>
          : icon ?? (blank ? NavIcons.chat('w-[55%] h-[55%]') : initials(title))}
    </span>
  );
}
