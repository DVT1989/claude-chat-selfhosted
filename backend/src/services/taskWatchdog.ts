/**
 * Failsafe for scheduled tasks: a run is "stuck" when no progress event (text, step, tool result,
 * agent activity) arrived for STALL_MS; then it is aborted. A long run that keeps making progress
 * is left alone. A hard cap (scheduled_tasks.max_minutes, default 120, NULL = off) is the last resort.
 */
export const STALL_MS = 11 * 60_000; // 1 min above the 10-min max of a single Claude Bash command

const last = new Map<string, { at: number; start: number; step: string }>();

function short(v: unknown, n = 120): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
  return s.replace(/\s+/g, ' ').slice(0, n);
}

/** Called for every stream event of a conversation run. Cheap: one Map write. */
export function markActivity(convId: string, ev: { type: string; [k: string]: unknown }): void {
  const cur = last.get(convId);
  let step = cur?.step ?? '';
  if (ev.type === 'tool_use') {
    const inp = ev.toolInput as Record<string, unknown> | undefined;
    step = `${String(ev.toolName ?? 'tool')}: ${short(inp?.description ?? inp?.command ?? inp?.prompt ?? inp)}`;
  } else if (ev.type === 'agent_activity' && ev.toolName !== 'text') {
    step = `agent ${String(ev.toolName ?? '')}: ${short(ev.detail ?? '')}`;
  }
  last.set(convId, { at: Date.now(), start: cur?.start ?? Date.now(), step });
}

/** Start of a run: fresh clock, so time spent waiting in the queue does not count. */
export function resetActivity(convId: string): void { const t = Date.now(); last.set(convId, { at: t, start: t, step: '' }); }
export function clearActivity(convId: string): void { last.delete(convId); }
export function activityOf(convId: string): { at: number; start: number; step: string } | null { return last.get(convId) ?? null; }
