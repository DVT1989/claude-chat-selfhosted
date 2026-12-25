'use client';

import GdapProposal from './GdapProposal';
import UserAvatar from '@/components/UserAvatar';
import ClaudeLogo from '@/components/ClaudeLogo';
import { useTranslations } from '@/lib/i18n';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import rehypeHighlight from 'rehype-highlight';
import { useState, memo, useLayoutEffect, useRef } from 'react';
import type { Message } from '@/types';
import clsx from 'clsx';

const VIDEO_NAME = /\.(mp4|m4v|mov|mkv|avi|webm|wmv|mpe?g|3gp|mts|m2ts|flv)$/i;
const isVideoAtt = (a: { mime_type: string; original_name: string }) => a.mime_type.startsWith('video/') || VIDEO_NAME.test(a.original_name);

/** Video in the chat: native player with HTTP Range (seeking) and the poster made by the files service. */
function VideoAttachment({ conversationId, att }: { conversationId: string; att: NonNullable<Message['attachments']>[number] }) {
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const [meta, setMeta] = useState(false);
  const base = `/api/conversations/${conversationId}/attachments/${att.id}`;
  if (failed) {
    return (
      <div className="chat-video-gone flex flex-wrap items-center gap-x-3 gap-y-0 bg-[color-mix(in_srgb,var(--text)_8%,transparent)] rounded-lg px-2 py-1.5 text-sm text-(--text)">
        <svg className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 10l4.55-2.28A1 1 0 0121 8.62v6.76a1 1 0 01-1.45.9L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
        <span className="max-w-[160px] truncate">{att.original_name}</span>
        <a href={`${base}/content?download=1`} className="underline hover:text-(--text) inline-flex items-center min-h-[44px]">Downloaden</a>
        <button type="button" onClick={() => { setFailed(false); setMeta(false); setTries(n => n + 1); }} className="underline hover:text-(--text) inline-flex items-center min-h-[44px]">Opnieuw proberen</button>
      </div>
    );
  }
  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <video key={tries} className={clsx('chat-video', !meta && 'is-loading')} src={`${base}/content`} poster={`${base}/poster`} controls playsInline preload="metadata"
      aria-label={att.original_name} onLoadedMetadata={() => setMeta(true)} onError={() => setFailed(true)} />
  );
}
import { format } from 'date-fns';

import { AgentBubble, useAgents, findAgent, deriveChain, type AgentStep, type AgentWait } from './AgentBubble';
import { splitMentions } from './MentionMenu';
import { tasksApi, appErrorsApi } from '@/lib/api';
import { LimitEventLine, LimitLine, limitTime, type LimitEvent } from './LimitNotice';
import { LightboxThumb } from './ImageLightbox';
import { useCodePanel } from './CodePanel';
import { FileCard, LiveFileCard } from './FileCard';
import PlanningCard from './PlanningCard';
import WerkblokCard from './WerkblokCard';
import OverzichtCard from './OverzichtCard';
import UrenCard from './UrenCard';
import ChoiceList, { ChoiceMsgCtx, ChoiceLiveCtx } from './ChoiceList';
import TicketList from './TicketList';
import DeviceLoginCard from './DeviceLoginCard';
import M365LoginCard from './M365LoginCard';
import PasswordCard, { SecretChip, remarkSecret } from './PasswordCard';
import { DelegationCard, delegationEvents } from './DelegationCard';
import { ReplyRow, ReplyIcon, QuoteInBubble, makeQuote, type ReplyQuote } from './ReplySupport';

import 'highlight.js/styles/github-dark.css';

interface Props {
  /** shared project: members of this chat and the viewer, to place other people's questions on the left */
  members?: import('@/types').ProjectMember[];
  viewerId?: string;
  message: Message;
  /** the saved answer that just replaced the live bubble: a soft cross-fade instead of popping in again */
  still?: boolean;
  /** the message just sent: slides up out of the composer */
  sent?: boolean;
  /** on its way from the composer: hidden here until the flying copy lands */
  flying?: boolean;
  /** UI #27: resumes of interrupted agents across messages (linkResumes) */
  agentLinks?: AgentLinks;
  /** reply to this message (swipe, button); the composer shows the quote */
  onReply?: (q: ReplyQuote) => void;
  /** no live run is moving: a waiting clock in the history may pulse */
  calm?: boolean;
  /** live steps per agent turn (toolUseId), from agent_activity: the busy bubble shows its step and timer */
  agentLive?: Map<string, { steps: AgentStep[]; activity?: string }>;
}

type StoredEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; toolName: string; toolInput: unknown; toolUseId?: string }
  | { type: 'tool_result'; toolUseId?: string; content: string; isError: boolean }
  | { type: 'rate_limited'; resetAt: string | null; message: string; at?: string }
  | { type: 'limit_note'; kind: 'switched' | 'owner_full'; owner?: string; at?: string }
  | { type: 'agent_start'; toolUseId: string; agentId: string; agentName: string; task?: string; resumed?: boolean; at?: string; ccAgentId?: string }
  | { type: 'agent_result'; toolUseId: string; content: string; isError: boolean }
  | { type: 'agent_interrupted'; toolUseId?: string; agentId: string; agentName: string; ccAgentId?: string; reason: 'limit' | 'restart'; at?: string; resumeAt?: string }
  | { type: 'delegation'; delegationId: string; conversationId: string; title: string; agentId?: string | null; agentName?: string };

type Segment =
  | { kind: 'main'; events: StoredEvent[] }
  | { kind: 'agent'; toolUseId: string; agentId: string; agentName: string; task?: string; content?: string; isError?: boolean; at?: string;
      /** no main text between this and the previous agent bubble */
      adjacentPrev: boolean; wait?: AgentWait };

/** An answer with agent turns: main parts and agent bubbles in the order they happened. */
function splitAgents(events: StoredEvent[]): Segment[] {
  const results = new Map<string, StoredEvent & { type: 'agent_result' }>();
  const cuts = new Map<string, StoredEvent & { type: 'agent_interrupted' }>();
  for (const e of events) {
    if (e.type === 'agent_result') results.set(e.toolUseId, e);
    else if (e.type === 'agent_interrupted' && e.toolUseId) cuts.set(e.toolUseId, e);
  }
  const out: Segment[] = [];
  let cur: StoredEvent[] = [];
  const flush = () => {
    if (cur.some((e) => e.type === 'tool_use' || e.type === 'thinking' || (e.type === 'text' && e.text.trim()))) out.push({ kind: 'main', events: cur });
    cur = [];
  };
  for (const e of events) {
    if (e.type === 'agent_start') {
      flush();
      const r = results.get(e.toolUseId);
      const c = cuts.get(e.toolUseId);
      out.push({ kind: 'agent', toolUseId: e.toolUseId, agentId: e.agentId, agentName: e.agentName, task: e.task, at: e.at, content: r?.content ?? (r ? '' : undefined), isError: r?.isError,
        adjacentPrev: out[out.length - 1]?.kind === 'agent', wait: c ? { reason: c.reason, resumeAt: c.resumeAt, at: c.at } : undefined });
    } else if (e.type !== 'agent_result' && e.type !== 'agent_interrupted') cur.push(e);
  }
  flush();
  return out;
}

/** UI #27: per bubble, across messages: when an interrupted agent resumed (old bubble) / that it is a resume (new one). */
export type AgentLinks = Map<string, { resumedAt?: string; resumedFrom?: string }>;
export interface AgentLastState { toolUseId: string; cut: boolean }

/** Walks the stored answers in order. `last` (key ccAgentId or agentId) says whether an agent's latest bubble was cut off. */
export function linkResumes(messages: Message[]): { links: AgentLinks; last: Map<string, AgentLastState> } {
  const links: AgentLinks = new Map();
  const last = new Map<string, AgentLastState>();
  let autoSince = false;
  for (const m of messages) {
    if (m.role === 'user') { if (m.metadata?.auto) autoSince = true; continue; }
    const ev = parseStructured(m.content);
    if (!ev) continue;
    const results = new Map<string, StoredEvent & { type: 'agent_result' }>();
    const cut = new Set<string>();
    for (const e of ev) {
      if (e.type === 'agent_result') results.set(e.toolUseId, e);
      else if (e.type === 'agent_interrupted' && e.toolUseId) cut.add(e.toolUseId);
    }
    for (const e of ev) {
      if (e.type !== 'agent_start') continue;
      const keys = [e.ccAgentId, e.agentId].filter(Boolean) as string[];
      const prev = keys.map((k) => last.get(k)).find(Boolean);
      // resumed with SendMessage (or started again after an automatic follow-up) while its previous bubble was cut off
      if (prev?.cut && (e.resumed || autoSince)) {
        const at = e.at ?? m.created_at;
        links.set(prev.toolUseId, { ...links.get(prev.toolUseId), resumedAt: at });
        links.set(e.toolUseId, { ...links.get(e.toolUseId), resumedFrom: at });
      }
      const r = results.get(e.toolUseId);
      const isCut = cut.has(e.toolUseId) || (!r && !m.metadata?.streaming) || (!!r?.isError && /^onderbroken$/i.test(r.content.trim()));
      for (const k of keys) last.set(k, { toolUseId: e.toolUseId, cut: isCut });
    }
    autoSince = false;
  }
  return { links, last };
}

function parseStructured(content: string): StoredEvent[] | null {
  if (!content.startsWith('[')) return null;
  try {
    const arr = JSON.parse(content) as StoredEvent[];
    if (Array.isArray(arr) && arr.length > 0 && typeof arr[0]?.type === 'string') return arr;
  } catch { /* ignore */ }
  return null;
}

/** Action row under an answer, like the Claude app: shown on hover (always on touch screens). */
function MessageActions({ text, onReply }: { text: string; onReply?: () => void }) {
  const [copied, setCopied] = useState(false);
  if (!text.trim()) return null;
  return (
    <div className="flex gap-0.5 opacity-100 [@media(hover:hover)]:opacity-0 group-hover/msg:opacity-100 transition-opacity duration-150">
      {onReply && (
        <button type="button" title="Reageren" aria-label="Reageer op dit bericht" onClick={onReply}
          className="hit-44 w-6 h-6 flex items-center justify-center rounded-md text-(--muted) hover:text-(--text) hover:bg-(--input) transition-[color,background-color,transform] duration-150 active:scale-95">
          <ReplyIcon className="w-3.5 h-3.5" />
        </button>
      )}
      <button
        type="button"
        title={copied ? 'Gekopieerd' : 'Kopiëren'}
        onClick={() => {
          navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
        className="hit-44 w-6 h-6 flex items-center justify-center rounded-md text-(--muted) hover:text-(--text) hover:bg-(--input) transition-[color,background-color,transform] duration-150 active:scale-95"
      >
        {copied ? (
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" /></svg>
        ) : (
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2" strokeWidth={2} /><path strokeLinecap="round" strokeWidth={2} d="M5 15V6a2 2 0 012-2h9" /></svg>
        )}
      </button>
    </div>
  );
}

const mdComponents = {
  // [[secret:label]] from the clean-up (remarkSecret): a chip instead of the password
  span: ({ node: _n, ...props }: React.HTMLAttributes<HTMLSpanElement> & { node?: unknown; 'data-secret'?: string }) => (props['data-secret'] !== undefined ? <SecretChip label={props['data-secret'] as string} /> : <span {...props} />),
  pre: ({ children, ...props }: React.HTMLAttributes<HTMLPreElement>) => {
    const code = children as React.ReactElement<{ className?: string; children?: unknown }> | undefined;
    if (/\blanguage-keuze\b/.test(code?.props?.className ?? '')) {
      return <ChoiceList src={String(code?.props?.children ?? '')} />;
    }
    if (/\blanguage-gdap-voorstel\b/.test(code?.props?.className ?? '')) {
      return <GdapProposal src={String(code?.props?.children ?? '')} />;
    }
    if (/\blanguage-planning\b/.test(code?.props?.className ?? '')) return <PlanningCard src={String(code?.props?.children ?? '')} />;
    if (/\blanguage-werkblok\b/.test(code?.props?.className ?? '')) return <WerkblokCard src={String(code?.props?.children ?? '')} />;
    if (/\blanguage-uren\b/.test(code?.props?.className ?? '')) return <UrenCard src={String(code?.props?.children ?? '')} />;
    if (/\blanguage-overzicht\b/.test(code?.props?.className ?? '')) return <OverzichtCard src={String(code?.props?.children ?? '')} />;
    if (/\blanguage-tickets\b/.test(code?.props?.className ?? '')) {
      return <TicketList src={String(code?.props?.children ?? '')} />;
    }
    if (/\blanguage-m365login\b/.test(code?.props?.className ?? '')) {
      return <M365LoginCard src={String(code?.props?.children ?? '')} />;
    }
    if (/\blanguage-devicelogin-status\b/.test(code?.props?.className ?? '')) return null;
    if (/\blanguage-wachtwoord(?![-\w])/.test(code?.props?.className ?? '')) {
      return <PasswordCard src={String(code?.props?.children ?? '')} />;
    }
    if (/\blanguage-devicelogin(?![-\w])/.test(code?.props?.className ?? '')) {
      return <DeviceLoginCard src={String(code?.props?.children ?? '')} />;
    }
    return plainPre(children, props);
  },
  // files shared via /render/claude/file: a download button instead of a plain link
  a: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
    if (href && /^\/api\/conversations\/[\w-]+\/attachments\/[\w-]+\/content$/.test(href)) {
      return <FileCard href={href} name={typeof children === 'string' ? children : ''} />;
    }
    const live = href?.match(/^\/api\/teams\/([0-9a-f-]{36})\/files\/download\?driveId=([^&]+)&itemId=([^&]+)$/i);
    if (live) return <LiveFileCard teamId={live[1]} driveId={decodeURIComponent(live[2])} itemId={decodeURIComponent(live[3])} href={href!} name={typeof children === 'string' ? children : ''} />;
    return <a href={href} {...props} target="_blank" rel="noreferrer">{children}</a>;
  },
  // screenshots from /render/claude (and other images): open in the lightbox on click
  img: ({ src, alt }: React.ImgHTMLAttributes<HTMLImageElement>) => {
    if (!src || typeof src !== 'string') return null;
    return <LightboxThumb src={src} alt={alt ?? ''} />;
  },
};

/** Plain text of a (highlighted) code element: rehype-highlight splits it into spans. */
function textOf(n: React.ReactNode): string {
  if (n == null || typeof n === 'boolean') return '';
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(textOf).join('');
  return textOf((n as React.ReactElement<{ children?: React.ReactNode }>).props?.children);
}

const LANG_LABEL: Record<string, string> = {
  powershell: 'PowerShell', ps1: 'PowerShell', ps: 'PowerShell', pwsh: 'PowerShell', bash: 'Bash', sh: 'Shell', shell: 'Shell',
  zsh: 'Shell', console: 'Terminal', cmd: 'CMD', bat: 'CMD', batch: 'CMD', js: 'JavaScript', javascript: 'JavaScript',
  ts: 'TypeScript', typescript: 'TypeScript', tsx: 'TSX', jsx: 'JSX', json: 'JSON', yaml: 'YAML', yml: 'YAML', sql: 'SQL',
  python: 'Python', py: 'Python', go: 'Go', html: 'HTML', css: 'CSS', xml: 'XML', ini: 'INI', nginx: 'Nginx', dockerfile: 'Dockerfile',
  csharp: 'C#', cs: 'C#', php: 'PHP', diff: 'Diff', text: 'Tekst', txt: 'Tekst', plaintext: 'Tekst',
};

/** A code block as its own window: language on top, copy button always visible (also on touch). */
function plainPre(children: React.ReactNode, props: React.HTMLAttributes<HTMLPreElement>) {
  const code = children as React.ReactElement<{ className?: string }> | undefined;
  const lang = /\blanguage-([\w+#-]+)/.exec(code?.props?.className ?? '')?.[1]?.toLowerCase() ?? '';
  const label = LANG_LABEL[lang] ?? (lang ? lang.charAt(0).toUpperCase() + lang.slice(1) : 'Code');
  const text = textOf(children).replace(/\n$/, '');
  return (
    <div className="my-2 rounded-xl border border-(--border) overflow-hidden bg-[#0d1117]">
      <div className="flex items-center justify-between gap-2 pl-3 pr-1 h-8 border-b border-white/10 bg-white/[.04]">
        <span className="text-[11px] font-medium tracking-wide text-[#a7a1b8] select-none">{label}</span>
        <CodeCopyButton text={text} />
      </div>
      <pre {...props} className="!m-0 !rounded-none !border-0 !bg-transparent overflow-x-auto">
        {children}
      </pre>
    </div>
  );
}

function CodeCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title="Kopieer code"
      aria-label="Kopieer code"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }, () => undefined);
      }}
      className="hit-44 flex items-center gap-1.5 h-6 px-2 rounded-md text-[11px] text-[#a7a1b8] hover:text-white hover:bg-white/10 transition-[color,background-color,transform] duration-150 active:scale-95"
    >
      {copied ? (
        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" /></svg>
      ) : (
        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2" strokeWidth={2} /><path strokeLinecap="round" strokeWidth={2} d="M5 15V6a2 2 0 012-2h9" /></svg>
      )}
      <span>{copied ? 'Gekopieerd' : 'Kopieer'}</span>
    </button>
  );
}

export function MarkdownBlock({ text }: { text: string }) {
  return (
    <div className="prose prose-sm prose-invert max-w-none leading-relaxed">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkSecret]}
        rehypePlugins={[rehypeHighlight]}
        components={mdComponents}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

/** Mask passwords in shell commands before display */
export function maskPasswords(text: string): string {
  return text
    .replace(/sshpass\s+-p\s+(['"])([^'"]+)\1/g, "sshpass -p '***'")
    .replace(/(-U\s+['"][^%'"]+%)([^'"]+)(['"])/g, '$1***$3')
    .replace(/(lftp\s+-u\s+['"][^,'"]+,)([^'"]+)(['"])/g, '$1***$3')
    .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/g, '$1***')
    .replace(/(Authorization:\s+Bearer\s+)[A-Za-z0-9\-._~+/]+=*/g, '$1***')
    .replace(/echo\s+(['"])[^'"]+\1\s*\|\s*sudo\s+-S/g, "echo '***' | sudo -S")
    .replace(/(PGPASSWORD=)[^\s]+/g, '$1***')
    .replace(/(mysql\s+.*-p)[^\s]+/g, '$1***');
}

/** Extract a human-readable summary of what the tool did */
export function getToolSummary(toolName: string, toolInput: unknown): string | null {
  if (!toolInput || typeof toolInput !== 'object') return null;
  const input = toolInput as Record<string, unknown>;

  if (toolName === 'Bash' || toolName === 'bash') {
    const cmd = (input.command as string) ?? null;
    return cmd ? maskPasswords(cmd) : null;
  }
  if (toolName === 'Write' || toolName === 'Edit') {
    return (input.file_path as string) ?? (input.path as string) ?? null;
  }
  if (toolName === 'Read') {
    return (input.file_path as string) ?? (input.path as string) ?? null;
  }
  if (toolName === 'Glob') {
    return (input.pattern as string) ?? null;
  }
  if (toolName === 'Grep') {
    return (input.pattern as string) ?? null;
  }
  const first = Object.values(input).find(v => typeof v === 'string') as string | undefined;
  return first ? maskPasswords(first) : null;
}

function ThinkingBlock({ thinking }: { thinking: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="my-2 rounded-lg border border-(--border) overflow-hidden text-xs">
      <button
        onClick={() => setExpanded(e => !e)}
        className="w-full flex items-center gap-2 px-3 py-2 bg-(--input) hover:bg-(--border) transition-colors text-left"
      >
        <svg className="w-3 h-3 text-(--muted) shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z" />
        </svg>
        <span className="text-(--muted) italic">Denkproces</span>
        {/* Arrow: ► when collapsed, ▼ when expanded */}
        <svg className={clsx('w-3 h-3 text-(--muted) ml-auto shrink-0 transition-transform', !expanded && '-rotate-90')}
          fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      {expanded && (
        <div className="px-3 py-2 bg-(--bg) text-(--muted) text-xs whitespace-pre-wrap font-mono max-h-64 overflow-y-auto leading-relaxed">
          {thinking}
        </div>
      )}
    </div>
  );
}

export function ToolCallBlock({
  toolName,
  toolInput,
  result,
  isError,
  running,
  flat,
}: {
  toolName: string;
  toolInput: unknown;
  result?: string;
  isError?: boolean;
  running?: boolean;
  /** a row inside an activity pill: no box of its own */
  flat?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const summary = getToolSummary(toolName, toolInput);
  const maskedResult = result ? maskPasswords(result) : result;
  const hasResult = maskedResult !== undefined && maskedResult.trim() !== '';
  const resultLines = maskedResult?.split('\n') ?? [];
  const isLong = resultLines.length > 8 || (maskedResult?.length ?? 0) > 500;
  const displayResult = expanded ? maskedResult! : resultLines.slice(0, 8).join('\n') + (isLong ? '\n…' : '');

  return (
    <div className={clsx('min-w-0 max-w-full text-xs font-mono', !flat && 'my-1 rounded-lg border border-(--border) overflow-hidden')}>
      {/* Header */}
      <div
        className={clsx(
          'flex items-center gap-2.5 min-w-0',
          flat ? 'px-3 py-2' : 'px-3 py-2 bg-(--input)',
          hasResult && (flat ? 'cursor-pointer hover:bg-(--border) transition-colors' : 'cursor-pointer hover:bg-(--border) transition-colors'),
        )}
        onClick={() => hasResult && setExpanded(e => !e)}
      >
        {/* Status icon */}
        {running ? (
          <span className="w-3 h-3 shrink-0 rounded-full border-[1.5px] border-(--accent)/25 border-t-(--accent) animate-spin" />
        ) : (
          <svg
            className={clsx('w-3 h-3 shrink-0', isError ? 'text-red-400' : 'text-green-400')}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            {isError
              ? <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              : <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            }
          </svg>
        )}

        <span className="text-(--text) font-semibold font-sans">{toolName}</span>
        {summary && (
          <span className="text-(--muted) truncate flex-1 min-w-0">{summary}</span>
        )}
        {running && (
          <span className="text-(--muted) ml-auto shrink-0 font-sans">bezig</span>
        )}
        {/* Arrow: ► when collapsed, ▼ when expanded — only when there's a result */}
        {hasResult && (
          <svg
            className={clsx('w-3 h-3 text-(--muted) shrink-0 transition-transform', !expanded && '-rotate-90')}
            fill="none" stroke="currentColor" viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        )}
      </div>

      {/* Output — only when expanded */}
      {hasResult && expanded && (
        <div className={clsx('px-3 py-2 text-(--muted) whitespace-pre-wrap break-all max-h-96 overflow-y-auto', flat ? 'mx-3 mb-2 rounded-lg bg-(--well)' : 'bg-(--bg)')}>
          {displayResult}
          {isLong && (
            <button
              onClick={() => setExpanded(e => !e)}
              className="block mt-1 text-(--accent) hover:underline text-xs"
            >
              {expanded ? 'Minder tonen' : 'Meer tonen'}
            </button>
          )}
        </div>
      )}

      {/* Preview — first 3 lines when collapsed but result exists */}
      {hasResult && !expanded && (
        <div
          className={clsx('px-3 py-2 text-(--muted) whitespace-pre-wrap break-all cursor-pointer', flat ? 'mx-3 mb-2 rounded-lg bg-(--well)' : 'bg-(--bg)')}
          onClick={() => setExpanded(true)}
        >
          <span className="line-clamp-3 block">{resultLines.slice(0, 3).join('\n')}</span>
          {(resultLines.length > 3 || isLong) && (
            <span className="text-(--accent) hover:underline text-xs mt-1 block">
              {resultLines.length - 3 > 0 ? `+${resultLines.length - 3} regels meer…` : 'Meer tonen…'}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

interface CompletedTool {
  toolUseId: string;
  toolName: string;
  toolInput: unknown;
  result?: string;
  isError?: boolean;
}

function CompletedActivityPanel({ tools }: { tools: CompletedTool[] }) {
  const [open, setOpen] = useState(false);
  const errorCount = tools.filter(t => t.isError).length;

  return (
    <div className="my-2 rounded-xl border border-(--border) overflow-hidden text-xs">
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center gap-2 px-3 py-2.5 bg-(--input) hover:bg-(--border) transition-colors text-left"
      >
        <span className={clsx('w-2 h-2 rounded-full shrink-0', errorCount > 0 ? 'bg-red-400' : 'bg-green-400')} />
        <span className="text-(--text) font-medium">Activiteit</span>
        <span className="text-(--muted)">
          {tools.length} {tools.length === 1 ? 'tool' : 'tools'}
          {errorCount > 0 && ` · ${errorCount} fout`}
        </span>
        <svg
          className={clsx('w-3 h-3 text-(--muted) ml-auto shrink-0 transition-transform', !open && '-rotate-90')}
          fill="none" stroke="currentColor" viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      {open && (
        <div className="border-t border-(--border) max-h-96 overflow-y-auto">
          {tools.map((tool, i) => (
            <div key={tool.toolUseId} className={clsx(i > 0 && 'border-t border-(--border)/60')}>
              <ToolCallBlock
                toolName={tool.toolName}
                toolInput={tool.toolInput}
                result={tool.result}
                isError={tool.isError}
                flat
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function StructuredMessage({ events }: { events: StoredEvent[] }) {
  const resultMap = new Map<string, StoredEvent & { type: 'tool_result' }>();
  for (const ev of events) {
    if (ev.type === 'tool_result' && ev.toolUseId) {
      resultMap.set(ev.toolUseId, ev as StoredEvent & { type: 'tool_result' });
    }
  }

  const items: React.ReactNode[] = [];
  let textBuffer = '';
  let toolBuffer: CompletedTool[] = [];
  let key = 0;

  const flushText = () => {
    if (textBuffer.trim()) {
      items.push(<MarkdownBlock key={key++} text={textBuffer} />);
    }
    textBuffer = '';
  };

  const flushTools = () => {
    if (toolBuffer.length > 0) {
      items.push(<CompletedActivityPanel key={key++} tools={toolBuffer} />);
      toolBuffer = [];
    }
  };

  for (const ev of events) {
    if (ev.type === 'text') {
      flushTools();
      // Add paragraph break between consecutive text events so sentences don't merge
      textBuffer += (textBuffer && !textBuffer.endsWith('\n') ? '\n\n' : '') + ev.text;
    } else if (ev.type === 'thinking') {
      flushTools();
      flushText();
      items.push(<ThinkingBlock key={key++} thinking={ev.thinking} />);
    } else if (ev.type === 'tool_use') {
      flushText();
      const result = ev.toolUseId ? resultMap.get(ev.toolUseId) : undefined;
      toolBuffer.push({
        toolUseId: ev.toolUseId ?? String(key),
        toolName: ev.toolName,
        toolInput: ev.toolInput,
        result: result?.content,
        isError: result?.isError,
      });
    }
    // tool_result rendered within its tool_use — skip standalone
  }
  flushTools();
  flushText();

  return <>{items}</>;
}

/** The user's own text, with @agent mentions glowing like in the composer. */
function UserText({ text }: { text: string }) {
  const agents = useAgents();
  const parts = splitMentions(text, agents.map((a) => a.name));
  if (parts.length === 1) return <>{text}</>;
  // each @agent keeps its own colour, also inside the own user bubble
  return <>{parts.map((p, i) => p.mention
    ? <span key={i} className="mention-glow mention-glow-still"
        style={{ '--ag': findAgent(agents, undefined, p.mention)?.color ?? undefined } as React.CSSProperties}>{p.text}</span>
    : <span key={i}>{p.text}</span>)}</>;
}

/** Time at the bottom right of a bubble, like WhatsApp (plus the double tick on own messages). */
function BubbleTime({ iso, own }: { iso?: string; own?: boolean }) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return (
    <span className="wa-time">
      {format(d, 'HH:mm')}
      {own && (
        <svg className="w-4 h-3.5 text-(--accent)" viewBox="0 0 18 14" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M1 7.5 4.5 11 11 3.5M7.5 11 14.5 3" />
        </svg>
      )}
    </span>
  );
}

/** "Uitvoeren" under a scheduled task's proposal: approves the proposed actions in this conversation. */
function TaskAction({ taskId }: { taskId: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'sent'>('idle');
  const [msg, setMsg] = useState('');
  const run = async () => {
    setState('busy'); setMsg('');
    try { const r = await tasksApi.execute(taskId); setState('sent'); setMsg(r.result.message); }
    catch (e) { setState('idle'); setMsg((e as Error).message); }
  };
  return (
    <div className="task-action flex flex-wrap items-center gap-2 px-4 md:px-6 pb-1.5 pl-6 md:pl-8">
      {state === 'sent' ? (
        <span className="text-xs text-(--muted)">{msg || 'Wordt uitgevoerd'}</span>
      ) : (
        <>
          <button type="button" disabled={state === 'busy'} onClick={() => void run()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-(--accent-strong) text-white text-sm font-medium disabled:opacity-60 transition-transform active:scale-95">
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M7 4.5v15l12-7.5Z" /></svg>
            {state === 'busy' ? 'Bezig…' : 'Uitvoeren'}
          </button>
          <span className="text-xs text-(--muted)">{msg || 'Voert de voorgestelde acties uit'}</span>
        </>
      )}
    </div>
  );
}

/** "Laat Builder fixen" under an error announcement of the error collector (services/appErrors.ts): hands the error to Builder. */
function AppErrorAction({ errorId }: { errorId: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'sent'>('idle');
  const [msg, setMsg] = useState('');
  const run = async () => {
    setState('busy'); setMsg('');
    try { await appErrorsApi.fix(errorId); setState('sent'); setMsg('Builder is ermee aan de slag'); }
    catch (e) { setState('idle'); setMsg((e as Error).message); }
  };
  return (
    <div className="task-action flex flex-wrap items-center gap-2 px-4 md:px-6 pb-1.5 pl-6 md:pl-8">
      {state === 'sent' ? (
        <span className="text-xs text-(--muted)">{msg}</span>
      ) : (
        <>
          <button type="button" disabled={state === 'busy'} onClick={() => void run()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-(--accent-strong) text-white text-sm font-medium disabled:opacity-60 transition-transform active:scale-95">
            {state === 'busy' ? 'Bezig…' : 'Laat Builder fixen'}
          </button>
          {msg && <span className="text-xs text-(--muted)">{msg}</span>}
        </>
      )}
    </div>
  );
}

/** Claude's avatar in a group chat: the real Claude mark on a neutral disc, 30 px (28 on mobile) like everybody's. */
function ClaudeAv() {
  return <span className="shared-av shared-av-claude" aria-hidden="true"><ClaudeLogo className="w-[62%] h-[62%]" /></span>;
}

const MessageBubble = memo(function MessageBubble({ message, still, sent, flying, agentLinks, calm = true, agentLive, onReply, members, viewerId }: Props) {
  const tShared = useTranslations('chat');
  const tTeam = useTranslations('teams');
  const agentNames = useAgents().map((a) => a.name);
  const isUser = message.role === 'user';
  // shared project: a question of another member sits on the left in the "other" tint, with avatar and name
  const sender = isUser && members && members.length > 1 && message.user_id && message.user_id !== viewerId
    ? (members.find((m) => m.id === message.user_id) ?? { id: message.user_id, name: '?', avatar: null, is_owner: false }) : null;
  // group chat (shared project): everybody gets an avatar of 30 px; own bubble on the right, Claude with the real logo
  const shared = !!members && members.length > 1;
  const me = shared && isUser && !sender ? (members!.find((m) => m.id === viewerId) ?? null) : null;
  const senderColor = sender ? (sender as { color?: string | null }).color ?? undefined : undefined;
  const askedBy = !isUser ? (message.metadata?.asked_by as { id: string; name: string } | undefined) : undefined;
  // team chats: who asked Claude (the answer runs on that person's account)
  const askedLabel = members && members.length > 1 && askedBy ? (askedBy.id === viewerId ? tTeam('you') : askedBy.name) : null;
  // own agents/connectors of the asker used in this team answer: "via Bragi · Microsoft 365 van Wouter"
  const ownToolsMeta = !isUser && members && members.length > 1 ? (message.metadata?.own_tools as { agents?: string[]; connectors?: Array<{ name: string; type: string }> } | undefined) : undefined;
  const ownToolsLine = ownToolsMeta && askedBy ? (() => {
    const who = askedBy.id === viewerId ? 'jou' : askedBy.name;
    const agents = ownToolsMeta.agents ?? [];
    const conns = (ownToolsMeta.connectors ?? []).map((c) => (c.type === 'm365' ? 'Microsoft 365' : c.name));
    const connText = conns.length > 2 ? `${conns.length} koppelingen van ${who}` : conns.length ? `${conns.join(', ')} van ${who}` : '';
    const text = agents.length ? [`via ${agents.join(', ')}`, connText].filter(Boolean).join(' · ') : connText ? `via ${connText}` : '';
    return text ? { text, agent: agents.length > 0, title: [...agents, ...conns].join(', ') } : null;
  })() : null;
  // live messages carry attachments; from the database they come via metadata
  const panel = useCodePanel();
  const atts = (message.attachments ?? (message.metadata?.attachments as Message['attachments']) ?? []);
  const parsedAll = !isUser ? parseStructured(message.content) : null;
  // a delegation (agent in its own workplace) is no part of the bubble: its card comes under it
  const delegations = delegationEvents(parsedAll);
  const parsed = delegations.length ? parsedAll!.filter((e) => e.type !== 'delegation') : parsedAll;
  const delegationCards = delegations.length
    ? delegations.map((ev) => <DelegationCard key={ev.delegationId} ev={ev} />)
    : null;
  // UI #26: limit events are no part of the bubble; they become compact muted lines under it
  const limitEvs = (parsed ?? []).filter((e) => e.type === 'rate_limited' || e.type === 'limit_note') as LimitEvent[];
  const structured = parsed && limitEvs.length ? parsed.filter((e) => e.type !== 'rate_limited' && e.type !== 'limit_note') : parsed;
  const limitLines = limitEvs.length
    ? [...limitEvs].sort((a, b) => (a.type === 'limit_note' ? 0 : 1) - (b.type === 'limit_note' ? 0 : 1)).map((e, i) => <LimitEventLine key={`lim${i}`} ev={e} />)
    : null;

  // sent by the app itself (continue after a server restart): a small notice instead of the user's bubble
  const autoLimit = isUser && (message.metadata?.auto === 'limit' || message.content.startsWith('Je werd net onderbroken door een gebruikslimiet.'));
  // UI #26: after the limit the pill reads as the second line of a small timeline ("Limiet bereikt om" above it)
  if (autoLimit) {
    const t = limitTime(message.created_at);
    return <LimitLine icon="check">{t ? `Hervat om ${t}` : 'Automatisch verder na de gebruikslimiet'}</LimitLine>;
  }
  // UI #27: interrupted agents continue by themselves (after the limit or a restart)
  if (isUser && message.metadata?.auto === 'agent') {
    const names = [...message.content.matchAll(/^(.+?) werd onderbroken door/gm)].map((m) => m[1]);
    const t = limitTime(message.created_at);
    const who = names.length ? names.join(' en ') : 'De agent';
    return <LimitLine icon="check">{t ? `${who} hervat om ${t}` : `${who} gaat verder`}</LimitLine>;
  }
  // the app continued the chat by itself: a workplace finished or was sent back, or a login succeeded
  if (isUser && (message.metadata?.auto === 'report' || message.metadata?.auto === 'login' || message.metadata?.auto === 'nudge')) {
    const kind = message.metadata.auto;
    const m = kind === 'report' ? /De werkplek van (.+?) is (klaar|niet afgerond|mislukt)/.exec(message.content) : null;
    const w = kind === 'report' ? /De werkplek van (.+?) wacht al (\d+) min op een verslag/.exec(message.content) : null;
    const label = w ? `${w[1]} wacht al ${w[2]} min op een verslag`
      : kind === 'login' ? message.content.split('\n')[0]
      : kind === 'nudge' ? 'Taak nog niet af: automatisch verder'
      : m ? `${m[1]} is ${m[2]}: ik ga verder` : 'Werkplek afgerond: ik ga verder';
    return (
      <div className="flex justify-center px-3 py-1.5">
        <span className="text-xs text-(--muted) px-3 py-1 rounded-full border border-(--border)" style={{ background: 'color-mix(in srgb, var(--g-bg-base) 80%, transparent)' }}>
          {label}
        </span>
      </div>
    );
  }
  if (isUser && message.metadata?.auto === 'takeover') {
    return (
      <div className="flex justify-center px-3 py-1.5">
        <span className="text-xs text-(--muted) px-3 py-1 rounded-full border border-(--border)" style={{ background: 'color-mix(in srgb, var(--g-bg-base) 80%, transparent)' }}>
          {message.content}
        </span>
      </div>
    );
  }
  if (isUser && (message.metadata?.auto === 'resume' || message.content.startsWith('De backend is herstart tijdens je vorige antwoord.'))) {
    return (
      <div className="flex justify-center px-3 py-1.5">
        <span className="text-xs text-(--muted) px-3 py-1 rounded-full border border-(--border)" style={{ background: 'color-mix(in srgb, var(--g-bg-base) 80%, transparent)' }}>
          Automatisch verder na een herstart van de server
        </span>
      </div>
    );
  }

  // only cards (a delegation placed while no answer was running)
  if (delegationCards && parsed && !parsed.length) {
    return <div data-key={message.clientKey ?? message.id} className={clsx(still && 'msg-still')}>{delegationCards}</div>;
  }

  // an answer stopped before anything was written: no empty bubble with only a time
  if (!isUser && !message.content.trim() && !atts.length && !message.metadata?.streaming
    && !(Array.isArray(message.metadata?.tools) && (message.metadata!.tools as unknown[]).length)) {
    // auth_expired is covered by the reauth card/banner; any other error or abort gets a status line
    if (message.metadata?.error_code === 'auth_expired' || !(message.metadata?.error || message.metadata?.aborted)) return null;
    return (
      <div className="msg-abort" role="status" data-mid={message.id}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
        <span>{tShared('responseInterrupted')}</span>
      </div>
    );
  }

  const canReply = !!onReply && !message.id.startsWith('temp-') && !message.metadata?.streaming && !message.metadata?.auto && message.role !== 'system';
  const reply = canReply ? () => { const q = makeQuote(message); if (q) onReply!(q); } : undefined;
  const rt = isUser ? (message.metadata?.reply_to as ReplyQuote | undefined) : undefined;
  const replyTo = rt && typeof rt.id === 'string' && typeof rt.text === 'string' ? rt : undefined;
  // a scheduled task ended with a proposal: one tap approves it (gone once used)
  const taskAction = !isUser ? (message.metadata?.task_action as { task_id?: string; used?: boolean } | undefined) : undefined;
  const appError = !isUser ? (message.metadata?.app_error as { id?: string; used?: boolean } | undefined) : undefined;
  const actionEl = taskAction?.task_id && !taskAction.used ? <TaskAction taskId={taskAction.task_id} />
    : appError?.id && !appError.used ? <AppErrorAction errorId={appError.id} /> : null;

  // an answer in which the user's own agents took part: their turns as separate bubbles
  const segments = structured && structured.some((e) => e.type === 'agent_start') ? splitAgents(structured) : null;
  if (segments) {
    const lastMain = segments.map((s) => s.kind).lastIndexOf('main');
    const copyText = structured!.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('\n\n');
    const agentSegs = segments.filter((s): s is Extract<Segment, { kind: 'agent' }> => s.kind === 'agent');
    const lastWait = agentSegs.map((s) => !!s.wait && s.content === undefined && !agentLinks?.get(s.toolUseId)?.resumedAt).lastIndexOf(true);
    const chain = deriveChain(agentSegs.map((s) => ({ agentId: s.agentId, agentName: s.agentName, content: s.content, isError: s.isError, adjacentPrev: s.adjacentPrev })), agentNames);
    return (
      <div data-key={message.clientKey ?? message.id} data-mid={message.id} className={clsx('group/msg', still && 'msg-still')}>
        {segments.map((sg, i) => {
          if (sg.kind === 'agent') {
            const k = agentSegs.indexOf(sg);
            const link = agentLinks?.get(sg.toolUseId);
            const cutOff = sg.content === undefined || (!!sg.isError && /^onderbroken$/i.test((sg.content ?? '').trim()));
            const wait: AgentWait | undefined = !cutOff ? undefined
              : sg.wait ? { ...sg.wait, resumedAt: link?.resumedAt }
              : link?.resumedAt ? { reason: 'restart', resumedAt: link.resumedAt } : undefined;
            const live = message.metadata?.streaming ? agentLive?.get(sg.toolUseId) : undefined;
            const t0 = message.metadata?.streaming && sg.at ? Date.parse(sg.at) : NaN;
            return (
              <AgentBubble key={sg.toolUseId} agentId={sg.agentId} agentName={sg.agentName} task={sg.task}
                activity={live?.activity} steps={live?.steps} startedAt={Number.isFinite(t0) ? Math.min(t0, Date.now()) : undefined}
                content={sg.content ?? (message.metadata?.streaming ? undefined : '')} isError={sg.isError}
                interrupted={sg.content === undefined && !message.metadata?.streaming}
                chain={chain[k]} nextAgentId={agentSegs[k + 1]?.agentId} nextAgentName={agentSegs[k + 1]?.agentName} pulse={calm && !!wait && !wait.resumedAt && k === lastWait} wait={wait}
                settled={!message.metadata?.streaming}
                resumedFrom={link?.resumedFrom} />
            );
          }
          return (
            <ReplyRow key={i} onReply={i === lastMain ? reply : undefined} className={clsx('msg-in flex justify-start px-4 md:px-6 py-1.5', shared && 'shared-in')}>
              {shared && <ClaudeAv />}
              {/* only the bubble that carries the time reserves room for it; the others (thinking, activity) end flush */}
              <div className={clsx('wa-bubble wa-in min-w-0 max-w-[92%] md:max-w-[80%]', i === lastMain && 'wa-foot')}>
                <div className="wa-body">
                  {shared && i === segments.findIndex((x) => x.kind === 'main') && <p className="shared-name shared-name-claude">Claude</p>}
                  {/* keuze cards need the message id, also when agents split the answer into segments */}
                  <ChoiceMsgCtx.Provider value={message.id}><StructuredMessage events={sg.events} /></ChoiceMsgCtx.Provider>
                  {i === lastMain && (
                    <div className="wa-foot-row">
                      <MessageActions text={copyText} onReply={reply} />
                      <BubbleTime iso={message.created_at} />
                    </div>
                  )}
                </div>
              </div>
            </ReplyRow>
          );
        })}
        {limitLines}
        {delegationCards}
        {actionEl}
      </div>
    );
  }

  // only limit lines, no words (the limit hit before anything was written)
  if (structured && limitLines && !structured.some((e) => e.type === 'tool_use' || e.type === 'thinking' || (e.type === 'text' && e.text.trim()))) {
    return <div data-key={message.clientKey ?? message.id} className={clsx('msg-in', still && 'msg-still')}>{limitLines}{delegationCards}</div>;
  }

  return (<>
    <ReplyRow data-key={message.clientKey ?? message.id} data-mid={message.id} onReply={reply} own={isUser && !sender} style={senderColor ? ({ '--pc': senderColor } as React.CSSProperties) : undefined} className={clsx('msg-in group/msg flex px-4 md:px-6 py-1.5', isUser && !sender ? 'justify-end' : 'justify-start', shared && 'shared-in', still && 'msg-still', sent && 'msg-sent', flying && 'msg-flying')}>
      {sender && <span className="shared-av"><UserAvatar size="sm" user={{ avatar: sender.avatar, name: sender.name, email: sender.id }} /></span>}
      {shared && !isUser && <ClaudeAv />}
      <div className={clsx('wa-bubble wa-foot', isUser && !sender ? clsx('wa-out max-w-[85%] md:max-w-[65%]', shared && 'wa-own') : sender ? 'wa-in wa-other max-w-[85%] md:max-w-[65%]' : 'wa-in min-w-0 max-w-[92%] md:max-w-[80%]')}>
        {isUser ? (
          <div className="wa-body">
            {sender && <p className="shared-name">{sender.name}</p>}
            {replyTo && <QuoteInBubble quote={replyTo} own />}
            {message.metadata?.auto === 'delegation' && (
              <p className="flex items-center gap-1 text-[11px] font-medium text-(--muted) mb-0.5">
                <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M4 12h14m-5-5 5 5-5 5" /><path d="M4 5v14" /></svg>
                Gedelegeerde opdracht
              </p>
            )}
            {message.metadata?.auto === 'task' && (
              <p className="flex items-center gap-1 text-[11px] font-medium text-(--muted) mb-0.5">
                <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M20.5 12a8.5 8.5 0 1 1-2.5-6" /><path d="M20.5 3.5V8H16" /><path d="M12 7.5V12l3 2" /></svg>
                Automatische taak
              </p>
            )}
            <p className="text-(--text) text-[15px] whitespace-pre-wrap leading-relaxed break-words">
              <UserText text={message.content} />
            </p>
            {atts.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-2">
                {atts.map(att =>
                  isVideoAtt(att) ? (
                    <VideoAttachment key={att.id} conversationId={message.conversation_id} att={att} />
                  ) : att.mime_type.startsWith('image/') ? (
                    <a key={att.id} href={`/api/conversations/${message.conversation_id}/attachments/${att.id}/content`} target="_blank" rel="noreferrer"
                      onClick={e => {
                        if (!panel || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                        e.preventDefault(); panel.openImage(`/api/conversations/${message.conversation_id}/attachments/${att.id}/content`, att.original_name);
                      }}>
                      <img
                        src={`/api/conversations/${message.conversation_id}/attachments/${att.id}/content`}
                        alt={att.original_name}
                        loading="lazy"
                        className="max-h-44 max-w-[240px] rounded-xl object-cover border border-white/10 hover:brightness-110 transition"
                      />
                    </a>
                  ) : (
                    <div key={att.id} className="flex items-center gap-1.5 bg-(--border) rounded-lg px-2 py-1.5 text-xs text-(--muted)">
                      <svg className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                      </svg>
                      <span className="max-w-[120px] truncate">{att.original_name}</span>
                    </div>
                  )
                )}
              </div>
            )}
            {/* time sits on the last line, like WhatsApp (space reserved by CSS), not on a line of its own */}
            <div className="wa-foot-row"><BubbleTime iso={message.created_at} own /></div>
          </div>
        ) : (
          <div className="wa-body">
            {shared && <p className="shared-name shared-name-claude">Claude</p>}
            <ChoiceMsgCtx.Provider value={message.id}>
              {structured ? <StructuredMessage events={structured} /> : <MarkdownBlock text={message.content} />}
            </ChoiceMsgCtx.Provider>
            <div className="wa-foot-row">
              <MessageActions
                text={structured
                  ? structured.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('\n\n')
                  : message.content}
                onReply={reply}
              />
              <BubbleTime iso={message.created_at} />
            </div>
            {askedLabel && <p className="shared-acc">{tTeam('askedBy', { name: askedLabel })}</p>}
            {ownToolsLine && <p className="shared-acc own-tools" title={ownToolsLine.title}>{ownToolsLine.agent ? <AtIcon /> : <PlugIcon />}<span>{ownToolsLine.text}</span></p>}
          </div>
        )}
      </div>
      {me && <span className="shared-av"><UserAvatar size="sm" user={{ avatar: me.avatar, name: me.name, email: me.id }} /></span>}
    </ReplyRow>
    {limitLines}
    {delegationCards}
    {actionEl}
  </>);
});

export default MessageBubble;

/** The answer as it streams in. While waiting, LiveStatus (in ChatWindow) shows what Claude does. */
/** Grows and shrinks its height smoothly with the content (works in Safari too, unlike height: auto transitions). */
export function SmoothHeight({ children, className }: { children: React.ReactNode; className?: string }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const o = outer.current, i = inner.current;
    if (!o || !i) return;
    o.style.height = `${i.offsetHeight}px`;
    const ro = new ResizeObserver(() => { o.style.height = `${i.offsetHeight}px`; });
    ro.observe(i);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={outer} className={clsx('smooth-h', className)}>
      <div ref={inner}>{children}</div>
    </div>
  );
}

/** The live answer. Before any text it is a typing bubble (three dots, like iMessage) that grows into the answer. */
export function StreamingBubble({ text, typing }: { text: string; typing?: boolean }) {
  const has = !!text.trim();
  if (!has && !typing) return null;
  return (
    <div className="flex justify-start px-4 md:px-6 py-1.5 stream-in">
      <div className={clsx('wa-bubble wa-in min-w-0 max-w-[92%] md:max-w-[80%]', !has && 'typing-bubble')}>
        <SmoothHeight>
          {has ? (
            <div className="prose prose-sm prose-invert max-w-none stream-prose">
              <ChoiceLiveCtx.Provider value={text}>
                <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks, remarkSecret]} rehypePlugins={[rehypeHighlight]} components={mdComponents}>
                  {text}
                </ReactMarkdown>
              </ChoiceLiveCtx.Provider>
            </div>
          ) : (
            <span className="typing-dots" aria-label="Claude typt"><i /><i /><i /></span>
          )}
        </SmoothHeight>
      </div>
    </div>
  );
}

const ownIconProps = { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;
function PlugIcon() { return <svg {...ownIconProps}><path d="M12 22v-5" /><path d="M9 8V2" /><path d="M15 8V2" /><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" /></svg>; }
function AtIcon() { return <svg {...ownIconProps}><circle cx="12" cy="12" r="4" /><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" /></svg>; }
