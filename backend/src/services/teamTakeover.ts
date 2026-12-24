/**
 * Overname-modus (Teams, tab Bestanden): Claude operates the file browser of a team. No real browser: every call Claude makes
 * through the loopback proxy (routes/teamFilesClaude.ts) is a step, announced by SSE to the team members; the frontend moves
 * the cursor, shows the frame and the bar. The user pauses, resumes or takes back (stops the run). One takeover per team.
 */
import { randomBytes } from 'crypto';
import { query } from '../db';
import { redis } from '../redis';
import { broadcastSseTo } from './sseEvents';
import { projectMembers } from './sharedProjects';

export type TakeoverMode = 'operate' | 'watch';
export type TakeoverStatus = 'running' | 'paused' | 'done' | 'taken_back' | 'failed';
export interface StepInfo { kind: 'sites' | 'drives' | 'list' | 'search' | 'read' | 'edit' | 'open'; label: string; driveId?: string; itemId?: string | null; name?: string; n: number; at: number }
export interface Takeover {
  id: string; projectId: string; userId: string; userName: string; convId: string; teamProjectId: string | null; mode: TakeoverMode; status: TakeoverStatus;
  task: string; steps: number; startedAt: number; endedAt?: number; last?: StepInfo; message?: string;
}

const takeovers = new Map<string, Takeover>(); // by team
const byConv = new Map<string, string>(); // conversation -> team
const MAX_MINUTES = 20;
const STEP_CAP = 150;

const TOKEN_TTL_SEC = 24 * 3600;
const tokenKey = (t: string) => `teamfiles:tok:${t}`;
export async function issueTeamFilesToken(userId: string, projectId: string, convId: string): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await redis.set(tokenKey(token), JSON.stringify({ userId, projectId, convId }), 'EX', TOKEN_TTL_SEC);
  return token;
}
export async function teamFilesForToken(token: string): Promise<{ userId: string; projectId: string; convId: string } | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const v = await redis.getex(tokenKey(token), "EX", TOKEN_TTL_SEC);
  if (!v) return null;
  try { return JSON.parse(v) as { userId: string; projectId: string; convId: string }; } catch { return null; }
}

export const publicState = (t: Takeover) => ({ id: t.id, projectId: t.projectId, by: t.userId, byName: t.userName, convId: t.convId, teamProjectId: t.teamProjectId, mode: t.mode, status: t.status, task: t.task, steps: t.steps, startedAt: t.startedAt, endedAt: t.endedAt ?? null, last: t.last ?? null, message: t.message ?? null });
export const getTakeover = (projectId: string) => takeovers.get(projectId) ?? null;
export const isActive = (t: Takeover | null | undefined) => !!t && (t.status === 'running' || t.status === 'paused');

async function emit(t: Takeover, extra: Record<string, unknown> = {}): Promise<void> {
  try {
    const ids = (await projectMembers(t.projectId)).map((m) => m.id);
    broadcastSseTo(ids, 'team_takeover', { ...publicState(t), ...extra });
  } catch { /* best effort */ }
}

export async function startTakeover(o: { projectId: string; userId: string; userName: string; role: string; language: string; task: string; mode: TakeoverMode; teamProjectId?: string | null; where?: string }): Promise<Takeover> {
  const cur = takeovers.get(o.projectId);
  if (isActive(cur)) throw Object.assign(new Error('Claude bedient de Bestanden van dit team al'), { status: 409 });
  const teamProjectId = o.teamProjectId ?? null;
  const u = await query<{ default_model: string | null }>('SELECT default_model FROM users WHERE id = $1', [o.userId]);
  const title = `Overname Bestanden: ${o.task.replace(/\s+/g, ' ').slice(0, 50)}`;
  const c = await query<{ id: string; model: string; metadata: Record<string, unknown> }>(
    `INSERT INTO conversations (user_id, title, model, metadata, project_id, team_project_id, claude_mode) VALUES ($1,$2,$3,'{}'::jsonb,$4,$5,'always') RETURNING id, model, metadata`,
    [o.userId, title, u.rows[0]?.default_model ?? 'sonnet', o.projectId, teamProjectId]);
  const conv = c.rows[0];
  const t: Takeover = { id: randomBytes(6).toString('hex'), projectId: o.projectId, userId: o.userId, userName: o.userName, convId: conv.id, teamProjectId, mode: o.mode, status: 'running', task: o.task.slice(0, 500), steps: 0, startedAt: Date.now() };
  takeovers.set(o.projectId, t); byConv.set(conv.id, o.projectId);
  const rules = o.mode === 'watch'
    ? 'Je kijkt alleen mee: gebruik uitsluitend lezen en zoeken (geen wijzigingen, schrijven wordt geweigerd). '
    : 'Je mag lezen, zoeken en bestanden aanpassen, alles via de teamfiles-proxy. ';
  const { startConversationRun } = await import('../routes/stream');
  const started = await startConversationRun({
    userId: o.userId, role: o.role, language: o.language, conv, attachmentIds: [], push: false,
    userMessage: o.task,
    promptPrefix: `[Overname Bestanden] ${o.userName} laat je het tabblad Bestanden van dit team bedienen. ${rules}Elke aanroep is een stap die de gebruiker live ziet: geef bij elke aanroep een korte x-step-tekst mee (bijvoorbeeld "Zoekt de offerte"), werk in kleine stappen en doe niets buiten de opdracht. ${o.where ? `Beginlocatie: ${o.where}. ` : ''}Houd het kort; meld aan het eind wat je deed.`,
  });
  if (started.busy) { takeovers.delete(o.projectId); byConv.delete(conv.id); throw Object.assign(new Error('Er loopt al een antwoord in dit gesprek'), { status: 409 }); }
  await emit(t, { event: 'start' });
  return t;
}

export async function setPaused(projectId: string, userId: string, paused: boolean): Promise<Takeover> {
  const t = takeovers.get(projectId);
  if (!t || !isActive(t)) throw Object.assign(new Error('Er is geen overname bezig'), { status: 404 });
  if (t.userId !== userId) throw Object.assign(new Error('Alleen wie de overname startte kan pauzeren'), { status: 403 });
  t.status = paused ? 'paused' : 'running';
  await emit(t, { event: paused ? 'pause' : 'resume' });
  return t;
}

async function notice(t: Takeover, text: string): Promise<void> {
  await query(`INSERT INTO messages (conversation_id, role, content, metadata, user_id) VALUES ($1,'user',$2,'{"auto":"takeover"}'::jsonb,NULL)`, [t.convId, text]).catch(() => undefined);
}

/** The user takes the screen back (button, Esc): stop Claude and write the line in the chat. */
export async function takeBack(projectId: string, userId: string): Promise<Takeover> {
  const t = takeovers.get(projectId);
  if (!t || !isActive(t)) throw Object.assign(new Error('Er is geen overname bezig'), { status: 404 });
  if (t.userId !== userId) throw Object.assign(new Error('Alleen wie de overname startte kan terugnemen'), { status: 403 });
  t.status = 'taken_back'; t.endedAt = Date.now();
  const { stopConversation } = await import('../routes/stream');
  await stopConversation(t.convId).catch(() => false);
  const first = t.userName.split(' ')[0];
  await notice(t, `${first} nam het scherm terug (${t.steps} ${t.steps === 1 ? 'stap' : 'stappen'})`);
  await emit(t, { event: 'taken_back' });
  return t;
}

/** Run finished (hook in stream.ts): the takeover ends by itself. */
export async function onRunFinished(convId: string, failed: boolean, error: string): Promise<void> {
  const pid = byConv.get(convId);
  const t = pid ? takeovers.get(pid) : undefined;
  if (!t || !isActive(t)) { byConv.delete(convId); return; }
  t.status = failed ? 'failed' : 'done'; t.endedAt = Date.now(); t.message = failed ? error.slice(0, 200) : undefined;
  byConv.delete(convId);
  await emit(t, { event: failed ? 'failed' : 'done' });
}

/** Called by the proxy on every Claude call: checks that the takeover still runs, waits while paused, announces the step. */
export async function gate(convId: string, step: Omit<StepInfo, 'n' | 'at'>, write: boolean): Promise<void> {
  const pid = byConv.get(convId);
  const t = pid ? takeovers.get(pid) : undefined;
  if (!t) return; // normal team chat: no takeover, the proxy just works
  const gone = () => Object.assign(new Error('De gebruiker heeft het scherm teruggenomen of de overname is voorbij. Stop met werken en meld kort wat je deed.'), { status: 410 });
  const deadline = Date.now() + 10 * 60_000;
  while (t.status === 'paused' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 400));
  if (t.status !== 'running') throw gone();
  if (Date.now() - t.startedAt > MAX_MINUTES * 60_000 || t.steps >= STEP_CAP) throw Object.assign(new Error('Limiet van de overname bereikt (20 minuten of 150 stappen). Rond af en meld wat er nog moet.'), { status: 429 });
  if (write && t.mode === 'watch') throw Object.assign(new Error('Je kijkt alleen mee: schrijven is niet toegestaan in deze overname.'), { status: 403 });
  t.steps += 1;
  t.last = { ...step, n: t.steps, at: Date.now() };
  await emit(t, { event: 'step' });
}
