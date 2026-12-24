'use client';

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import clsx from 'clsx';
import { useTranslations } from '@/lib/i18n';
import { useChatStore } from '@/lib/store';
import { conversations as convApi, type AgentDef } from '@/lib/api';
import ClaudeLogo from '@/components/ClaudeLogo';
import { AgentAvatar, useAgents } from './AgentBubble';
import { useBusyConversations, useBusyWho } from '@/lib/useBusyConversations';

/** Agents that can be chatted with directly (own and shared, active). */
export function useChatAgents(): AgentDef[] {
  return useAgents().filter((a) => a.is_active);
}

/**
 * Starts a direct chat with an agent (or a regular chat when null). A conversation that is still
 * empty and is being left (replaceId) is removed, so switching does not leave blank chats behind.
 */
export function useAgentChat() {
  const router = useRouter();
  const t = useTranslations('conversations');
  const { addConversation, removeConversation } = useChatStore();
  return useCallback(async (agent: AgentDef | null, replaceId?: string) => {
    try {
      const res = await convApi.create({ title: t('new'), ...(agent ? { agentId: agent.id } : {}) });
      addConversation({ ...res.conversation, agent_id: agent?.id ?? null });
      router.push(`/chat/${res.conversation.id}`);
      if (replaceId) {
        convApi.delete(replaceId).then(() => removeConversation(replaceId)).catch(() => {});
      }
    } catch { /* ignore */ }
  }, [addConversation, removeConversation, router, t]);
}

/** Description without the routing part ("Signaalwoorden: ...", "Niet voor ..."): what the user needs to read. */
export function agentAbout(description: string): string {
  return (description ?? '').split(/\s*(?:Signaalwoorden|Niet voor)\b/)[0].trim();
}
/** One short role line derived from the description, e.g. "Uren en tijdregistratie". */
export function agentRole(description: string, name: string): string {
  let s = agentAbout(description);
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  s = s.replace(new RegExp('^' + esc + '\\s*:\\s*'), '').replace(/^(Zet \S+ in (voor|wanneer)|Inzetten (voor|als|wanneer))\s+/i, '');
  const f = s.split(/:\s|\.\s/)[0].replace(/[.:]$/, '');
  return f.charAt(0).toUpperCase() + f.slice(1);
}

/** Strip at the top of the chat list: horizontal slider with every agent; one tap starts a direct chat. */
// recentAgentIds is no longer used for ordering (fixed alphabetical order), kept for the call site.
export function AgentStrip(_props: { recentAgentIds: string[] }) {
  const t = useTranslations('agentChat');
  const agents = useChatAgents();
  const start = useAgentChat();
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ l: false, r: false });
  const measure = useCallback(() => {
    const el = ref.current; if (!el) return;
    setEdge({ l: el.scrollLeft > 2, r: el.scrollLeft + el.clientWidth < el.scrollWidth - 2 });
  }, []);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    measure();
    const ro = new ResizeObserver(measure); ro.observe(el);
    // Mouse wheel (vertical) scrolls the strip sideways on desktop.
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || el.scrollWidth <= el.clientWidth) return;
      const max = el.scrollWidth - el.clientWidth;
      if ((e.deltaY < 0 && el.scrollLeft <= 0) || (e.deltaY > 0 && el.scrollLeft >= max)) return;
      e.preventDefault(); el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => { ro.disconnect(); el.removeEventListener('wheel', onWheel); };
  }, [measure, agents.length]);
  if (agents.length === 0) return null;
  // Own agents first, then the shared ones, each group alphabetical; a thin divider between the groups.
  const abc = (x: AgentDef, y: AgentDef) => x.name.localeCompare(y.name, 'nl', { sensitivity: 'base' });
  const own = agents.filter((a) => !a.shared_by).sort(abc);
  const shared = agents.filter((a) => !!a.shared_by).sort(abc);
  const sorted = [...own, ...shared];
  const nudge = (dir: 1 | -1) => ref.current?.scrollBy({ left: dir * 180, behavior: 'smooth' });
  return (
    <div className="ag-strip" aria-label={t('stripLabel')}>
      <p className="ag-strip-label">{t('stripLabel')}</p>
      <div className={clsx('ag-slide-wrap', edge.l && 'ag-fade-l', edge.r && 'ag-fade-r')}>
        <button type="button" tabIndex={edge.l ? 0 : -1} aria-hidden={!edge.l} aria-label={t('prev')} className={clsx('ag-nudge', edge.l && 'is-on')} onClick={() => nudge(-1)}>‹</button>
        <div ref={ref} onScroll={measure} className="ag-slide">
          {sorted.map((a, i) => (
            <Fragment key={a.id}>
            {i === own.length && own.length > 0 && <span aria-hidden className="ag-strip-sep" />}
            <button className="ag-chip" style={{ '--i': Math.min(i, 8), '--ag': a.color } as React.CSSProperties}
              onClick={() => void start(a)} title={t('chatWith', { name: a.name })} aria-label={t('chatWith', { name: a.name })}>
              <AgentAvatar name={a.name} avatar={a.avatar} color={a.color} className="w-10 h-10 text-[13px] max-md:w-[60px] max-md:h-[60px] max-md:text-[17px]" />
              <span className="ag-chip-name">{a.name}</span>
            </button>
            </Fragment>
          ))}
        </div>
        <button type="button" tabIndex={edge.r ? 0 : -1} aria-hidden={!edge.r} aria-label={t('next')} className={clsx('ag-nudge', edge.r && 'is-on')} onClick={() => nudge(1)}>›</button>
      </div>
    </div>
  );
}

/** Header of a direct chat: avatar, name, description and the "Gewone chat" pill. */
export function AgentHead({ agent, conversationId, empty, compact, streaming }: { agent: AgentDef; conversationId: string; empty: boolean; compact?: boolean; streaming?: boolean }) {
  const t = useTranslations('agentChat');
  const start = useAgentChat();
  const pick = (a: AgentDef | null) => void start(a, empty ? conversationId : undefined);
  const polled = useBusyConversations().has(conversationId);
  const busy = !!streaming || polled;
  const who = useBusyWho()[conversationId];
  return (
    <div className={clsx('ag-head flex items-center min-w-0 flex-1', compact ? 'gap-2.5' : 'ag-lg gap-3.5')} style={{ '--ag': agent.color } as React.CSSProperties}>
      <AgentAvatar name={agent.name} avatar={agent.avatar} color={agent.color} busy={busy} who={who} className={clsx('ag-ava', compact ? 'w-9 h-9 text-xs' : 'w-10 h-10 text-[14px]')} />
      <div className={clsx('min-w-0 flex-1', !compact && 'relative')}>
        <div className="ag-name-btn">
          <span className={clsx('truncate font-semibold text-(--text)', compact ? 'text-[15px]' : 'text-[16px] leading-[22px]')}>{agent.name}</span>
        </div>
        <p className="ag-role" title={agentRole(agent.description, agent.name)}>{agentRole(agent.description, agent.name)}</p>
      </div>
      <button className="ag-pill" onClick={() => pick(null)} title={t('plainChat')} aria-label={t('plainChat')}>
        <span className="ag-pill-text">{t('plainChat')}</span>
        <span aria-hidden className="ag-pill-x">✕</span>
      </button>
    </div>
  );
}

/** Empty state of a direct chat: big avatar with glow, description, tags and three starters. */
export function AgentEmpty({ agent, onStarter }: { agent: AgentDef; onStarter: (text: string) => void }) {
  const t = useTranslations('agentChat');
  const own = (agent.starters ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 3);
  const starters = own.length ? own : [t('starter1'), t('starter2'), t('starter3')];
  const tags = [agent.tone, agent.emotion].filter((x): x is string => !!x);
  return (
    <div className="ag-empty" style={{ '--ag': agent.color } as React.CSSProperties}>
      <span className="ag-empty-ava">
        <AgentAvatar name={agent.name} avatar={agent.avatar} color={agent.color} className="w-[72px] h-[72px] text-xl" />
      </span>
      <h2 className="ag-empty-title">{t('chatWith', { name: agent.name })}</h2>
      {agent.description && <p className="ag-empty-desc">{agent.description}</p>}
      {tags.length > 0 && <div className="flex flex-wrap justify-center gap-1.5">{tags.map((x) => <span key={x} className="ag-tag">{x}</span>)}</div>}
      <div className="ag-starters">
        {starters.map((s, i) => (
          <button key={i} className="ag-starter" style={{ '--i': i } as React.CSSProperties} onClick={() => onStarter(s)}>{s}</button>
        ))}
      </div>
    </div>
  );
}
