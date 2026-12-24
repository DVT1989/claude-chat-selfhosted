/**
 * Laag 1 of the audit: follows the raw stream-json events of one Claude run and turns tool calls into audit events.
 * Pure (no database, no Redis): the sink is injected. Everything is wrapped so a malformed event can never throw.
 * A row is written when the result comes in (status, output, duration); calls without a result get status 'onbekend' at finish().
 */
import { classifyTool, type ActionClass, type ToolCtx } from './agentAuditClassify';
import type { AuditEvent } from './agentAudit';

export interface RunIdentity {
  userId: string | null; conversationId: string | null; runId: string;
  trigger: string | null; agentId: string | null; agentName: string | null; delegationId: string | null;
  actorType: string;
}
export interface SubAgent { id?: string | null; name?: string | null }
export type Sink = (e: AuditEvent) => void;

interface Pending { cls: ActionClass; start: number; agent: SubAgent | null; toolName: string }

const MAX_PENDING = 500;
const GIT_FAIL_RE = /^(?:fatal|error): |could not read (?:Username|Password)|Authentication failed|Permission denied|remote rejected|! \[(?:remote )?rejected\]|Repository not found|HTTP 40[13]/im;
const DENY_RE = /(permission|not allowed|geen toestemming|geweigerd|blocked|geblokkeerd|denied|requires approval|was blocked|403 forbidden)/i;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).filter(Boolean).join('\n');
  return '';
}

export class RunTracker {
  private pending = new Map<string, Pending>();
  private count = 0;
  private id: () => RunIdentity; private ctx: ToolCtx; private sink: Sink; private now: () => number;
  constructor(id: () => RunIdentity, ctx: ToolCtx, sink: Sink, now: () => number = Date.now) { this.id = id; this.ctx = ctx; this.sink = sink; this.now = now; }

  get recorded(): number { return this.count; }

  /** One raw event. `resolveAgent(parent_tool_use_id)` gives the subagent that made the call (null = the main agent). */
  onRaw(raw: unknown, resolveAgent?: (parentToolUseId: string) => SubAgent | null): void {
    try {
      if (!raw || typeof raw !== 'object') return;
      const r = raw as { type?: string; message?: { content?: unknown }; parent_tool_use_id?: string | null };
      const content = r.message?.content;
      if (!Array.isArray(content)) return;
      const agent = r.parent_tool_use_id && resolveAgent ? safe(() => resolveAgent(r.parent_tool_use_id as string)) : null;
      if (r.type === 'assistant') {
        for (const b of content) {
          if (!b || typeof b !== 'object' || (b as { type?: string }).type !== 'tool_use') continue;
          const tu = b as { id?: string; name?: string; input?: unknown };
          if (!tu.id || !tu.name) continue;
          const cls = classifyTool(tu.name, tu.input, this.ctx);
          if (!cls || cls === 'skip') continue;
          if (this.pending.size >= MAX_PENDING) { const first = this.pending.keys().next().value; if (first !== undefined) this.flushOne(first, 'onbekend', null, null); }
          this.pending.set(tu.id, { cls, start: this.now(), agent: agent ?? null, toolName: tu.name });
        }
      } else if (r.type === 'user') {
        for (const b of content) {
          if (!b || typeof b !== 'object' || (b as { type?: string }).type !== 'tool_result') continue;
          const tr = b as { tool_use_id?: string; content?: unknown; is_error?: boolean };
          if (!tr.tool_use_id || !this.pending.has(tr.tool_use_id)) continue;
          const out = textOf(tr.content);
          let status = tr.is_error ? (DENY_RE.test(out.slice(0, 600)) ? 'geweigerd' : 'fout') : 'ok';
          if (/push-bewaking/i.test(out.slice(0, 600))) status = 'geweigerd'; // push guard denial
          // git/gh output with a failure (e.g. `git push 2>&1` ends with exit 0 behind a pipe): not 'ok'
          else if (status === 'ok' && this.pending.get(tr.tool_use_id)?.cls.systemType === 'github' && GIT_FAIL_RE.test(out.slice(0, 4000))) status = 'fout';
          this.flushOne(tr.tool_use_id, status, out, status !== 'ok' ? out.slice(0, 500) : null);
        }
      }
    } catch { /* the audit never disturbs the run */ }
  }

  /** End of the run: calls that never got a result. */
  finish(): void {
    try { for (const k of [...this.pending.keys()]) this.flushOne(k, 'onbekend', null, null); } catch { /* ignore */ }
  }

  private flushOne(toolUseId: string, status: string, output: string | null, error: string | null): void {
    const p = this.pending.get(toolUseId);
    if (!p) return;
    this.pending.delete(toolUseId);
    const idn = this.id();
    const c = p.cls;
    this.count++;
    this.sink({
      actorType: idn.actorType, userId: idn.userId, conversationId: idn.conversationId, runId: idn.runId, trigger: idn.trigger,
      delegationId: idn.delegationId,
      agentId: p.agent?.id ?? idn.agentId, agentName: p.agent?.name ?? idn.agentName,
      source: 'tool', systemType: c.systemType, systemName: c.systemName ?? null, action: c.action, target: c.target ?? null,
      input: c.input, output, status, error, durationMs: Math.max(0, this.now() - p.start),
      command: c.command ?? null, method: c.method ?? null, path: c.path ?? null, outsideWorkspace: c.outsideWorkspace,
    });
  }
}

function safe<T>(f: () => T): T | null { try { return f(); } catch { return null; } }
