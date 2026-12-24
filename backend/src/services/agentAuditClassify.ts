/**
 * Pure classification for the audit log (no database, no Redis): what a tool call of an agent or a call to a local
 * proxy route means (system_type, action, target). Used by the stream hook (laag 1) and the proxy middleware (laag 2).
 * Purely local work (ls, cat, edits inside the own workspace) is NOT an external action and gives null.
 */
import { riskOf } from './agentAuditRisk';
import { detectPush } from './gitPushDetect';

export interface ActionClass {
  systemType: string; action: string; target?: string | null; systemName?: string | null;
  input?: unknown; command?: string | null; method?: string | null; path?: string | null; outsideWorkspace?: boolean;
}

// ── shell words ──
/** Split a command in words (quotes and backslashes; no expansion). Bounded: it is only used for classification. */
export function shellWords(cmd: string, max = 60): string[] {
  const out: string[] = []; let cur = ''; let q: string | null = null; let has = false;
  const s = cmd.slice(0, 4000);
  for (let i = 0; i < s.length && out.length < max; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; else if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]; else cur += c; continue; }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === '\\' && i + 1 < s.length) { cur += s[++i]; has = true; continue; }
    if (/\s/.test(c)) { if (has || cur) { out.push(cur); cur = ''; has = false; } continue; }
    cur += c; has = true;
  }
  if ((has || cur) && out.length < max) out.push(cur);
  return out;
}

/** Split on && || ; | and newlines outside quotes (rough, good enough to find the command words). */
export function commandSegments(cmd: string): string[] {
  const segs: string[] = []; let cur = ''; let q: string | null = null;
  const s = cmd.slice(0, 20_000);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q) q = null; else if (c === '\\' && q === '"') cur += s[++i] ?? ''; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '\\') { cur += c + (s[++i] ?? ''); continue; }
    if (c === '\n' || c === ';' || c === '|' || (c === '&' && s[i + 1] === '&')) { if (c === '&' || (c === '|' && s[i + 1] === '|')) i++; if (cur.trim()) segs.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

const SSH_OPTS_WITH_ARG = new Set(['-p', '-i', '-o', '-l', '-F', '-J', '-L', '-R', '-D', '-c', '-m', '-E', '-b', '-S', '-B', '-P', '-W', '-w', '-I', '-O', '-Q', '-e']);
const SSHPASS_OPTS_WITH_ARG = new Set(['-f', '-d', '-p', '-P']);
const WRAPPERS = new Set(['sudo', 'time', 'nohup', 'env', 'timeout', 'nice', 'exec', 'stdbuf', 'command']);

/** The words of one segment from the command word on: skips VAR=x prefixes and wrappers (sudo, timeout 10, env). */
export function commandWords(seg: string): string[] {
  let w = shellWords(seg);
  for (let guard = 0; guard < 6 && w.length; guard++) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) { w = w.slice(1); continue; }
    if (WRAPPERS.has(w[0])) { const wrapper = w[0]; w = w.slice(1); while (w.length && (w[0].startsWith('-') || (wrapper === 'timeout' && /^\d+[smhd]?$/.test(w[0])))) w = w.slice(1); continue; }
    break;
  }
  return w;
}

/** host and remote command of `ssh [opts] [user@]host [command...]` (words from `ssh` on). */
export function parseSsh(w: string[]): { host: string; remote: string } {
  let i = 1;
  while (i < w.length && w[i].startsWith('-')) { i += SSH_OPTS_WITH_ARG.has(w[i]) ? 2 : 1; }
  const host = (w[i] ?? '').replace(/^.*@/, '');
  return { host, remote: w.slice(i + 1).join(' ') };
}

/** scp/sftp/rsync: the first word that looks like [user@]host:path or host (sftp). */
function parseCopyHost(w: string[]): string {
  for (let i = 1; i < w.length; i++) {
    if (w[i].startsWith('-')) { if (SSH_OPTS_WITH_ARG.has(w[i])) i++; continue; }
    const m = /^(?:[^@:/\s]+@)?([^:/\s]+):/.exec(w[i]);
    if (m) return m[1];
    if (w[0] === 'sftp') return w[i].replace(/^.*@/, '');
  }
  return '';
}

const LOCAL_PROXY_RE = /(?:127\.0\.0\.1|localhost|\[::1\]):4000\b/;
const URL_RE = /\bhttps?:\/\/[^\s'"<>)]+/i;
const NET_TOOLS = new Set(['nc', 'ncat', 'telnet', 'nmap', 'ping', 'dig', 'nslookup', 'traceroute', 'mtr', 'whois', 'host']);
const GIT_REMOTE_SUB = new Set(['push', 'pull', 'clone', 'fetch', 'ls-remote', 'remote', 'submodule']);

/** The most significant external action in a shell command, or null when it is local work. 'skip' = a call to a local proxy (laag 2 logs it). */
export function classifyBash(command: string): ActionClass | 'skip' | null {
  const cmd = String(command ?? '');
  const segs = commandSegments(cmd);
  let best: ActionClass | null = null; let sawProxy = false;
  const rank = (c: ActionClass): number => (c.systemType === 'ssh' ? 4 : c.systemType === 'github' ? 3 : c.systemType === 'web' ? 2 : 1);
  const take = (c: ActionClass) => { if (!best || rank(c) > rank(best)) best = c; };
  for (const seg of segs) {
    const w = commandWords(seg);
    if (!w.length) continue;
    let name = w[0].replace(/^.*\//, '');
    let words = w;
    if (name === 'sshpass') { // sshpass [-f file|-p x|-e] ssh ...
      let i = 1; while (i < w.length && w[i].startsWith('-')) i += SSHPASS_OPTS_WITH_ARG.has(w[i]) ? 2 : 1;
      words = w.slice(i); name = (words[0] ?? '').replace(/^.*\//, '');
    }
    if (name === 'ssh') { const p = parseSsh(words); take({ systemType: 'ssh', action: p.remote ? 'ssh.exec' : 'ssh.login', target: p.host || null, systemName: p.host || null, input: { command: p.remote || undefined }, command: p.remote || cmd }); }
    else if (name === 'scp' || name === 'sftp' || name === 'rsync') { const h = parseCopyHost(words); if (h || name !== 'rsync') take({ systemType: 'ssh', action: name === 'sftp' ? 'ssh.sftp' : 'ssh.copy', target: h || null, systemName: h || null, input: { command: seg }, command: seg }); }
    else if (name === 'lftp' || name === 'ftp' || name === 'smbclient' || name === 'mount.cifs' || name === 'sshfs') take({ systemType: 'ssh', action: name === 'lftp' || name === 'ftp' ? 'ftp.exec' : 'smb.exec', target: (seg.match(/(?:ftps?|sftp):\/\/([^/\s'"]+)|\/\/([^/\s'"]+)\//) ?? []).slice(1).find(Boolean)?.replace(/^.*@/, '') ?? null, input: { command: seg }, command: seg });
    else if (name === 'gh' || (name === 'git' && (detectPush(seg) || GIT_REMOTE_SUB.has(words.find((x, i) => i > 0 && !x.startsWith('-')) ?? '')))) {
      // `git -C dir push` / `git -c k=v push`: the first non-option word is not the subcommand, so a detected push wins
      const sub = name === 'git' && detectPush(seg) ? 'push' : words.filter((x, i) => i > 0 && !x.startsWith('-')).slice(0, name === 'gh' ? 2 : 1).join('.');
      take({ systemType: 'github', action: `${name}.${sub || 'exec'}`, target: (seg.match(/github\.com[/:]([\w.-]+\/[\w.-]+)/) ?? [])[1] ?? null, input: { command: seg }, command: seg });
    } else if (name === 'curl' || name === 'wget' || name === 'http' || name === 'xh') {
      const url = (seg.match(URL_RE) ?? [])[0] ?? '';
      if (LOCAL_PROXY_RE.test(seg)) { sawProxy = true; continue; }
      if (url && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])\b/i.test(url)) continue; // other local ports: not external
      const x = /(?:^|\s)(?:-X|--request)\s*([A-Z]+)/.exec(seg); const post = /(\s-d\b|\s--data|\s-F\b|\s--form|\s-T\b|--upload-file)/.test(seg);
      take({ systemType: 'web', action: `${name}.${(x?.[1] ?? (post ? 'POST' : 'GET')).toLowerCase()}`, target: url || null, method: x?.[1] ?? (post ? 'POST' : 'GET'), input: { command: seg }, command: seg });
    } else if (NET_TOOLS.has(name)) take({ systemType: 'overig', action: `net.${name}`, target: words.slice(1).find((x) => !x.startsWith('-')) ?? null, input: { command: seg }, command: seg });
  }
  if (best) { const b = best as ActionClass; b.command = b.command ?? cmd; return b; }
  // EVERY Bash call gets a row (also unknown or purely local commands, and calls to the local proxy: the proxy layer adds its own row).
  // Recognising dangerous patterns only sets the risk (riskOf at write time), it never decides whether a row is written.
  return { systemType: 'overig', action: 'bash.exec', target: null, input: sawProxy ? { command: cmd, viaProxy: true } : { command: cmd }, command: cmd };
}

// ── tool calls ──
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'NotebookRead']);

export interface ToolCtx { workspace: string; cwd?: string }

/** Inside the own workspace / scratch / the agent's own config: not an outside action. */
export function insideOwnArea(p: string, ctx: ToolCtx): boolean {
  if (!p) return true;
  const s = String(p);
  if (!s.startsWith('/')) return true; // relative to the cwd (= workspace)
  if (s.includes('/../') || s.endsWith('/..')) return false;
  const roots = [ctx.workspace, ctx.cwd, '/tmp/', '/var/tmp/'].filter((x): x is string => !!x).map((x) => (x.endsWith('/') ? x : x + '/'));
  if (roots.some((r) => s === r.slice(0, -1) || s.startsWith(r))) return true;
  if (/^\/claude-homes\/[^/]+\/\.claude(\/|$)/.test(s)) return true;
  return false;
}

const str = (v: unknown, n = 500): string => (typeof v === 'string' ? v.slice(0, n) : '');

/** One tool call (name + input) → what to log, or null when it is local work or not an external action. */
export function classifyTool(name: string, input: unknown, ctx: ToolCtx): ActionClass | 'skip' | null {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (name === 'Bash' || name === 'BashOutput' || name === 'PowerShell') return name === 'BashOutput' ? null : classifyBash(str(i.command, 20_000));
  if (WRITE_TOOLS.has(name)) {
    const p = str(i.file_path ?? i.notebook_path ?? i.path);
    if (insideOwnArea(p, ctx)) return null;
    const bytes = typeof i.content === 'string' ? i.content.length : typeof i.new_string === 'string' ? i.new_string.length : undefined;
    return { systemType: 'bestand', action: `file.${name === 'Write' ? 'write' : 'edit'}`, target: p, input: { file_path: p, ...(bytes !== undefined ? { bytes } : {}) }, path: p, outsideWorkspace: true };
  }
  if (READ_TOOLS.has(name)) {
    const p = str(i.file_path ?? i.path ?? i.notebook_path);
    if (insideOwnArea(p, ctx)) return null;
    return { systemType: 'bestand', action: `file.${name === 'Read' ? 'read' : name.toLowerCase()}`, target: p || null, input: { path: p, ...(typeof i.pattern === 'string' ? { pattern: i.pattern.slice(0, 200) } : {}) }, path: p };
  }
  if (name === 'WebFetch') return { systemType: 'web', action: 'web.fetch', target: str(i.url, 1000) || null, input: { url: str(i.url, 1000), prompt: str(i.prompt, 300) }, method: 'GET' };
  if (name === 'WebSearch') return { systemType: 'web', action: 'web.search', target: str(i.query, 300) || null, input: { query: str(i.query, 300) }, method: 'GET' };
  if (name === 'Agent' || name === 'Task') return { systemType: 'overig', action: 'agent.delegate', target: str(i.subagent_type, 100) || null, input: { agent: str(i.subagent_type, 100), description: str(i.description, 300) } };
  if (name === 'SendMessage') return { systemType: 'overig', action: 'agent.message', target: str(i.to, 100) || null, input: { to: str(i.to, 100) } };
  if (name.startsWith('mcp__')) { const [, server = 'mcp', ...tool] = name.split('__'); return { systemType: 'overig', action: `mcp.${server}.${tool.join('__') || 'call'}`, systemName: server, target: null, input: i }; }
  // Any other tool (Monitor, Workflow, Cron*, RemoteTrigger, PushNotification, DesignSync, new tools, ...) is logged too; only a short list of
  // purely local bookkeeping tools is skipped. Unknown = logged.
  if (LOCAL_ONLY_TOOLS.has(name)) return null;
  return { systemType: 'overig', action: `tool.${name.slice(0, 60)}`, target: str(i.description ?? i.command ?? i.url ?? i.name, 300) || null, input: i };
}
const LOCAL_ONLY_TOOLS = new Set(['TodoWrite', 'TodoRead', 'ToolSearch', 'Skill', 'ExitPlanMode', 'EnterPlanMode', 'AskUserQuestion', 'BashOutput', 'KillShell', 'KillBash', 'TaskOutput', 'TaskStop', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'EnterWorktree', 'ExitWorktree', 'CronList', 'SlashCommand']);

// ── proxy routes (laag 2) ──
const INTERNAL = new Set(['lessons', 'memory', 'history', 'projects', 'tasks', 'insights', 'app-errors', 'requests', 'render', 'connectors', 'agents']);

/** Does this URL path belong to a local agent route (`/<x>/claude/…` or `/messenger/agent/…`)? */
export function isAgentRoute(path: string): boolean {
  if (/^\/devices\/agent(\/|$)/.test(path)) return false; // the device software itself, not an agent
  return /^\/[a-z0-9-]+\/(?:claude|agent)(?:\/|$)/.test(path);
}

const hostOf = (u: unknown): string | null => { try { return typeof u === 'string' && u ? new URL(u).host : null; } catch { return null; } };
const txt = (v: unknown): string => `[tekst niet gelogd, ${typeof v === 'string' ? v.length : 0} tekens]`;

/**
 * Browser actions (extension or NAS browser): action kind, target and host. Typed text (fill/type) is NEVER logged:
 * only its length, because the request does not say whether a field is a password or otherwise sensitive.
 */
export function browserInput(op: string, body: unknown, query?: unknown): { input: unknown; target: string | null } {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const q = query && typeof query === 'object' ? (query as Record<string, unknown>) : {};
  if (op === 'act' && Array.isArray(b.actions)) {
    const actions = (b.actions as Array<Record<string, unknown>>).slice(0, 50).map((a) => {
      const f = a.fill && typeof a.fill === 'object' ? (a.fill as Record<string, unknown>) : null;
      if (f) return { actie: 'typen', veld: f.selector ?? (f.ref !== undefined ? `ref ${String(f.ref)}` : null), tekst: txt(f.text) };
      if (a.type !== undefined) return { actie: 'typen', tekst: txt(a.type) };
      if (a.key !== undefined) return { actie: 'toets', toets: String(a.key).slice(0, 60) };
      if (a.click_selector !== undefined || a.click_ref !== undefined || a.click) return { actie: 'klikken', doel: a.click_selector ?? (a.click_ref !== undefined ? `ref ${String(a.click_ref)}` : a.click) };
      if (a.scroll) return { actie: 'scrollen' };
      if (a.drag) return { actie: 'slepen' };
      if (a.move) return { actie: 'muis' };
      return { actie: 'wachten' };
    });
    return { input: { tab: b.tab ?? null, acties: actions }, target: actions.map((x) => x.actie).join(',').slice(0, 120) || null };
  }
  if (op === 'browser') {
    const url = typeof b.url === 'string' ? b.url : null;
    return { input: { cmd: b.cmd ?? null, tab: b.tab ?? null, url, host: hostOf(url), dir: b.dir ?? null }, target: hostOf(url) ?? (typeof b.cmd === 'string' ? b.cmd : null) };
  }
  return { input: { tab: b.tab ?? q.tab ?? null }, target: null };
}

const DEVICE_BROWSER_OPS = new Set(['tabs', 'read', 'browser', 'screen', 'act', 'refresh', 'passwords']);

/**
 * `/<system>/claude/<rest>` + method (+ parsed body) → class. null = not worth a row (reads of internal routes such as memory).
 * No secrets are read here; the caller redacts input/output.
 */
export function classifyProxy(method: string, path: string, body?: unknown): ActionClass | null {
  const m = method.toUpperCase();
  const parts = path.split('?')[0].split('/').filter(Boolean);
  const sys = parts[0] ?? '';
  const idx = parts.findIndex((p, k) => k > 0 && (p === 'claude' || p === 'agent'));
  const rest = idx >= 0 ? parts.slice(idx + 1) : parts.slice(1);
  const restPath = '/' + rest.join('/');
  const base: ActionClass = { systemType: 'overig', action: `${sys}.${m.toLowerCase()}`, target: restPath, method: m, path: restPath, input: undefined };
  const isWrite = m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS';
  const bodyObj = body && typeof body === 'object' && !Buffer.isBuffer(body) ? (body as Record<string, unknown>) : null;
  switch (sys) {
    case 'api-proxy': {
      const naam = rest[0] ?? '';
      const tail = '/' + rest.slice(1).join('/');
      return { ...base, systemType: /unifi/i.test(naam) ? 'unifi' : 'overig', systemName: naam || null, action: tail.startsWith('/_notes') ? 'api.notes' : `api.${m.toLowerCase()}`, target: tail, path: tail };
    }
    case 'gripp': {
      const one = (Array.isArray(body) ? body[0] : bodyObj) as Record<string, unknown> | undefined;
      const meth = typeof one?.method === 'string' ? one.method : '';
      const n = Array.isArray(body) ? body.length : 1;
      return { ...base, systemType: 'gripp', action: meth ? `gripp.${meth}${n > 1 ? `+${n - 1}` : ''}` : 'gripp.call', target: meth || restPath, method: /\.(get|getone|count)$/i.test(meth) ? 'GET' : 'POST', input: body };
    }
    case 'ninjaone': return { ...base, systemType: 'ninjaone', action: `ninjaone.${m.toLowerCase()}` };
    case 'agenthub': return { ...base, systemType: 'agenthub', action: `agenthub.${m.toLowerCase()}` };
    case 'm365app': case 'm365': case 'm365session': case 'gdap': case 'outlook':
      return { ...base, systemType: 'm365', systemName: sys, action: `${sys}.${m.toLowerCase()}` };
    case 'icloud': case 'gmail': case 'imap':
      return { ...base, systemType: 'overig', systemName: sys, action: `${sys}.${m.toLowerCase()}` };
    case 'teamfiles': return { ...base, systemType: 'bestand', action: `teamfiles.${m.toLowerCase()}` };
    case 'devices': {
      const dev = rest[0] ?? ''; const op = rest[1] ?? dev;
      const special = dev === 'copy' || dev === 'transfers';
      if (DEVICE_BROWSER_OPS.has(op) && !special && op !== 'screen' && op !== 'refresh') {
        const bi = browserInput(op, body);
        return { ...base, systemType: 'browser', action: `browser.${op}`, systemName: dev || null, target: bi.target ?? dev ?? null, input: bi.input, command: null };
      }
      return { ...base, systemType: DEVICE_BROWSER_OPS.has(op) ? 'browser' : 'device', action: special ? `device.${dev}` : `device.${op || 'call'}`, target: special ? restPath : dev || null,
        input: body, command: typeof bodyObj?.command === 'string' ? bodyObj.command : typeof bodyObj?.script === 'string' ? bodyObj.script : null };
    }
    case 'messenger': {
      const send = /^send/.test(rest[0] ?? '') || (m === 'POST' && (rest[0] === 'link'));
      return { ...base, systemType: 'messenger', action: send ? 'messenger.send' : `messenger.${rest.slice(0, 2).join('.') || 'call'}`, target: rest[1] && rest[0] === 'send' ? rest[1] : restPath, method: send ? 'POST' : m, input: bodyObj ? { channel: bodyObj.channel, bot: bodyObj.bot, text: bodyObj.text } : body };
    }
    case 'federation': return isWrite ? { ...base, action: `federation.${m.toLowerCase()}` } : null;
    default:
      if (INTERNAL.has(sys)) return isWrite ? { ...base, action: `${sys}.${m.toLowerCase()}` } : null;
      return isWrite || m === 'GET' ? base : null;
  }
}

/** Status of an HTTP answer for the log. */
export function statusOfHttp(code: number): 'ok' | 'fout' | 'geweigerd' {
  if (code === 401 || code === 403 || code === 429) return 'geweigerd';
  return code >= 200 && code < 400 ? 'ok' : 'fout';
}

// ── user actions through JWT routes (not via an agent) ──
/** Actions of a logged-in user in an external system. Only what reaches outside: no reads of own settings, no frames/input stream. */
export function classifyUserRoute(method: string, path: string): ActionClass | null {
  const m = method.toUpperCase();
  const p = path.split('?')[0];
  let x: RegExpExecArray | null;
  const base = { method: m, path: p } as const;
  if ((x = /^\/devices\/remote\/([^/]+)\/start$/.exec(p)) && m === 'POST') return { ...base, systemType: 'device', action: 'remote.start', target: x[1] };
  if ((x = /^\/devices\/remote\/([^/]+)\/s\/[^/]+\/(browser|pw|sas)$/.exec(p)) && m === 'POST') return { ...base, systemType: x[2] === 'browser' ? 'browser' : 'device', action: `remote.${x[2]}`, target: x[1] };
  if ((x = /^\/devices\/remote\/([^/]+)\/s\/[^/]+$/.exec(p)) && m === 'DELETE') return { ...base, systemType: 'device', action: 'remote.end', target: x[1] };
  if (/^\/devices\/nas-passwords\/[^/]+\/reveal$/.test(p) && m === 'POST') return { ...base, systemType: 'browser', action: 'nas-password.reveal', target: null };
  if (/^\/devices\/nas-passwords\/[^/]+$/.test(p) && m === 'DELETE') return { ...base, systemType: 'browser', action: 'nas-password.delete', target: null };
  if (/^\/devices\/scripts(\/|$)/.test(p) && m !== 'GET') return { ...base, systemType: 'device', action: `device.script.${m.toLowerCase()}`, target: null };
  if ((x = /^\/connectors\/([0-9a-f-]{36})\/test$/.exec(p)) && m === 'POST') return { ...base, systemType: 'overig', action: 'connector.test', target: x[1] };
  if (/^\/teams\/[^/]+\/files\//.test(p) && (m !== 'GET' || /\/(download)$/.test(p))) return { ...base, systemType: 'bestand', action: `teamfiles.${p.split('/').slice(4).join('.') || 'call'}.${m.toLowerCase()}`, target: p.split('/')[2] ?? null };
  return null;
}
