'use client';

// Building blocks shared by the Telegram-bot cards and the WhatsApp-number cards.
import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { AgentAvatar } from '@/components/chat/AgentBubble';

export interface PickAgent { id: string; name: string; avatar?: string | null; color?: string | null; shared_by?: string | null }

export interface SharedChatter {
  id: string; name: string; username?: string | null; isOwner?: boolean; kind?: 'private' | 'group';
  status: 'pending' | 'approved' | 'denied' | 'revoked'; conversationId?: string | null;
  requestedAt: string; decidedAt: string | null; lastActive?: string | null;
}
export type Decision = 'approve' | 'deny' | 'revoke';

export function when(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function initials(name: string): string {
  const w = name.trim().split(/\s+/).filter(Boolean);
  if (!w.length) return '?';
  return (w.length > 1 ? w[0][0] + w[w.length - 1][0] : w[0].slice(0, 2)).toUpperCase();
}

export const sec = (n: number) => ({ ['--s' as string]: n });

export function Chevron({ size = 16 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m6 9 6 6 6-6" /></svg>;
}

export function AgentPicker({ agents, value, onChange, single }: { agents: PickAgent[]; value: string[]; onChange: (v: string[]) => void; single?: boolean }) {
  if (!agents.length) return <p className="tg-hint">Je hebt nog geen agents. Maak er een op de agents-pagina.</p>;
  return (
    <div className="tg-agent-grid">
      {agents.map((a) => {
        const on = value.includes(a.id);
        return (
          <button key={a.id} type="button" aria-pressed={on} className="tg-agent-tile"
            onClick={() => onChange(single ? (on ? [] : [a.id]) : on ? value.filter((v) => v !== a.id) : [...value, a.id])}>
            <span className="tg-agent-av">
              <AgentAvatar name={a.name} avatar={a.avatar ?? undefined} color={a.color ?? undefined} className="w-11 h-11 text-sm" />
              <span className="tg-agent-check" aria-hidden>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
              </span>
            </span>
            <span className="tg-agent-name">{a.name}</span>
            {a.shared_by ? <small>van {a.shared_by}</small> : null}
          </button>
        );
      })}
    </div>
  );
}

export function Opt({ checked, disabled, onChange, label, hint }: { checked: boolean; disabled?: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <div className="tg-opt">
      <span><span className="tg-t block">{label}</span>{hint && <span className="tg-hint block">{hint}</span>}</span>
      <button type="button" role="switch" aria-checked={checked} aria-label={label} className="ll-switch" disabled={disabled} onClick={() => onChange(!checked)} />
    </div>
  );
}

export function ChatterRow({ c, busy, menu, setMenu, onDecide }: {
  c: SharedChatter; busy: boolean; menu: string | null; setMenu: (v: string | null) => void; onDecide: (a: Decision) => void;
}) {
  const active = c.status === 'approved';
  const isOpen = menu === c.id;
  const [menuMounted, setMenuMounted] = useState(false);
  useEffect(() => {
    if (isOpen) { setMenuMounted(true); return; }
    const id = setTimeout(() => setMenuMounted(false), 150);
    return () => clearTimeout(id);
  }, [isOpen]);
  const meta = active
    ? (c.lastActive ? `Laatst actief ${when(c.lastActive)}` : `Goedgekeurd ${when(c.decidedAt)}`)
    : (c.status === 'denied' ? 'Geweigerd' : 'Ingetrokken');
  const main = (
    <>
      <span className="tg-ava" aria-hidden>{initials(c.name)}</span>
      <span className="min-w-0 flex-1">
        <span className="tg-name">
          <span className="min-w-0 truncate">{c.name}</span>
          {c.username && <em>@{c.username}</em>}
          {c.isOwner && <span className="tg-pill">jij</span>}
          {c.kind === 'group' && <span className="tg-pill">groep</span>}
        </span>
        <span className="tg-meta block">{meta}</span>
      </span>
    </>
  );
  return (
    <div className="tg-row" data-tg-menu>
      {c.conversationId
        ? <Link href={`/chat/${c.conversationId}`} className="tg-row-main">{main}</Link>
        : <div className="tg-row-main">{main}</div>}
      <button type="button" id={`tgm-${c.id}`} className="tg-more" aria-label={`Acties voor ${c.name}`} aria-haspopup="menu" aria-expanded={isOpen}
        disabled={busy} onClick={() => setMenu(isOpen ? null : c.id)}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden><circle cx="12" cy="5" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="12" cy="19" r="1.7" /></svg>
      </button>
      {(isOpen || menuMounted) && (
        <div className="tg-menu" role="menu" data-state={isOpen ? 'open' : 'closed'}>
          {c.conversationId && (
            <Link href={`/chat/${c.conversationId}`} role="menuitem" className="tg-mi" onClick={() => setMenu(null)}>Gesprek openen</Link>
          )}
          {active ? (
            <button type="button" role="menuitem" className="tg-mi d"
              onClick={() => { setMenu(null); if (confirm(c.isOwner ? 'Jezelf ontkoppelen van deze bot?' : `Toegang van ${c.name} intrekken?`)) onDecide('revoke'); }}>
              {c.isOwner ? 'Ontkoppelen' : 'Toegang intrekken'}
            </button>
          ) : (
            <button type="button" role="menuitem" className="tg-mi" onClick={() => { setMenu(null); onDecide('approve'); }}>Alsnog goedkeuren</button>
          )}
        </div>
      )}
    </div>
  );
}

export function Request({ c, busy, onDecide, what }: { c: SharedChatter; busy: boolean; onDecide: (a: Decision) => void; what?: string }) {
  return (
    <div className="tg-req">
      <div className="flex items-center gap-3">
        <span className="tg-ava" aria-hidden style={{ width: 36, height: 36, fontSize: 12 }}>{initials(c.name)}</span>
        <span className="min-w-0 flex-1">
          <span className="tg-name">
            <span className="min-w-0 truncate">{c.name}</span>
            <em className="shrink-0">{c.username ? `@${c.username} · ` : ''}{what ?? (c.kind === 'group' ? 'groep wil de bot gebruiken' : 'nieuwe aanvraag')}</em>
          </span>
          <span className="tg-meta block">Aangevraagd {when(c.requestedAt)}</span>
        </span>
      </div>
      <div className="tg-btns">
        <button type="button" className="tg-btn p sm" disabled={busy} onClick={() => onDecide('approve')}>Goedkeuren</button>
        <button type="button" className="tg-btn s sm" disabled={busy} onClick={() => onDecide('deny')}>Weigeren</button>
      </div>
    </div>
  );
}

// ── Choice sheet: one row per option (56 px), used to link a Telegram bot and a WhatsApp number ──

export interface PickItem { id: string; label: string; sub?: string; icon?: ReactNode }

export function LinkRow({ label, value, onClick, disabled }: { label: string; value: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" className="pick-link" onClick={onClick} disabled={disabled}>
      <span className="min-w-0 flex-1 text-left">
        <span className="tg-t block">{label}</span>
        <span className="tg-hint block truncate">{value}</span>
      </span>
      <span className="text-(--muted) -rotate-90"><Chevron /></span>
    </button>
  );
}

export function ChoiceSheet({ open, title, hint, items, selected, noneLabel, onPick, onClose }: {
  open: boolean; title: string; hint?: string; items: PickItem[]; selected: string | null; noneLabel: string;
  onPick: (id: string | null) => void; onClose: () => void;
}) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) { setMounted(true); return; }
    const t = setTimeout(() => setMounted(false), 220);
    return () => clearTimeout(t);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [open, onClose]);
  if (!mounted) return null;
  return (
    <div className="pick-wrap" data-state={open ? 'open' : 'closed'} onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="pick-sheet" role="dialog" aria-modal="true" aria-label={title}>
        <div className="pick-grab" aria-hidden />
        <h2 className="pick-title">{title}</h2>
        {hint && <p className="tg-hint" style={{ marginBottom: 8 }}>{hint}</p>}
        <div className="pick-rijen" role="radiogroup" aria-label={title}>
          {items.map((it) => (
            <button key={it.id} type="button" role="radio" aria-checked={selected === it.id} className="pick-rij" onClick={() => onPick(it.id)}>
              {it.icon ?? <span className="tg-ava" aria-hidden style={{ width: 36, height: 36, fontSize: 12 }}>{initials(it.label)}</span>}
              <span className="min-w-0 flex-1 text-left"><span className="tg-name">{it.label}</span>{it.sub && <span className="tg-meta block">{it.sub}</span>}</span>
              <span className="pick-radio" aria-hidden />
            </button>
          ))}
          <button type="button" role="radio" aria-checked={selected === null} className="pick-rij" onClick={() => onPick(null)}>
            <span className="min-w-0 flex-1 text-left"><span className="tg-name">{noneLabel}</span></span>
            <span className="pick-radio" aria-hidden />
          </button>
        </div>
        <button type="button" className="tg-btn s" style={{ width: '100%', marginTop: 12 }} onClick={onClose}>Sluiten</button>
      </div>
    </div>
  );
}
