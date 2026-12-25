// All API calls go to /api/* — nginx proxies to backend
const BASE = '/api';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Session gone (revoked, expired, TOTP changed): go to the login page instead of a half-working app.
// Watches every fetch to /api, also from components with their own helper.
const SESSION_ERRORS = new Set(['Session expired', 'Invalid token', 'Authentication required']);
let leaving = false;
export function toLogin(reason = 'verlopen'): void {
  if (typeof window === 'undefined' || leaving || window.location.pathname.startsWith('/login')) return;
  leaving = true;
  const from = window.location.pathname + window.location.search;
  window.location.href = `/login?reden=${reason}&from=${encodeURIComponent(from)}`;
}
if (typeof window !== 'undefined' && !(window as unknown as { __ccAuthWatch?: boolean }).__ccAuthWatch) {
  (window as unknown as { __ccAuthWatch?: boolean }).__ccAuthWatch = true;
  const orig = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await orig(input, init);
    if (res.status === 401) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/') && !url.includes('/auth/login')) {
        res.clone().json().then((j: { error?: string }) => { if (j?.error && SESSION_ERRORS.has(j.error)) toLogin(); }).catch(() => {});
      }
    }
    return res;
  };
}

async function request<T>(
  path: string,
  init?: RequestInit,
  attempt = 0,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  } catch (e) {
    // network gone for a moment (backend restart): retry reads a few times
    if (isRead(init) && attempt < 8) { await sleep(2500); return request<T>(path, init, attempt + 1); }
    throw e;
  }

  // backend restarting (nginx 502/503/504): reads wait and retry for ~20 s instead of failing
  if ((res.status === 502 || res.status === 503 || res.status === 504) && isRead(init) && attempt < 8) {
    await sleep(2500);
    return request<T>(path, init, attempt + 1);
  }

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let bodyData: Record<string, unknown> = {};
    try {
      bodyData = await res.json() as Record<string, unknown>;
      if (typeof bodyData.error === 'string') msg = bodyData.error;
      else if (res.status === 502 || res.status === 503 || res.status === 504) msg = 'De server start even opnieuw. Probeer het zo nog eens.';
    } catch { /* ignore */ }
    const err = new Error(msg) as Error & { data?: Record<string, unknown>; status?: number };
    err.data = bodyData;
    err.status = res.status;
    throw err;
  }

  if (res.status === 204) return null as T;
  try {
    return await res.json() as T;
  } catch {
    // not JSON (e.g. an HTML error page during a restart): reads wait and retry silently first
    if (isRead(init) && attempt < 8) { await sleep(2500); return request<T>(path, init, attempt + 1); }
    // then a readable error instead of a parse error
    const err = new Error('De server start even opnieuw. Probeer het zo nog eens.') as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
}

function isRead(init?: RequestInit): boolean {
  const m = (init?.method ?? 'GET').toUpperCase();
  return m === 'GET' || m === 'HEAD';
}

// ── Auth ──────────────────────────────────────────────────────
export interface BusyWho { key: string; name: string; color: string | null; agent: boolean }

export const i18nApi = {
  languages: () => request<{ languages: { code: string; name: string }[] }>('/i18n/languages', { cache: 'no-store' }),
  generate: (language: string) => request<{ jobId: string }>('/i18n/generate', { method: 'POST', body: JSON.stringify({ language }) }),
  job: (id: string) => request<{ status: 'running' | 'done' | 'error'; done: number; total: number; code?: string; name?: string; error?: string; fallbackKeys: number }>(`/i18n/jobs/${id}`, { cache: 'no-store' }),
};

export const auth = {
  login: (email: string, password: string, totp_code?: string, remember = true) =>
    request('/auth/login', { method: 'POST', body: JSON.stringify({ email, password, remember, ...(totp_code ? { totp_code } : {}) }) }),

  register: (email: string, password: string, name?: string) =>
    request('/auth/register', { method: 'POST', body: JSON.stringify({ email, password, name }) }),

  logout: () =>
    request('/auth/logout', { method: 'POST' }),

  me: () =>
    request<{ user: import('@/types').User }>('/auth/me', { cache: 'no-store' }),

  updateProfile: (data: { name?: string; password?: string; currentPassword?: string; language?: string; avatar?: string | null; theme?: string; default_model?: string | null; theme_mode?: 'light' | 'dark' | 'system'; accent_color?: string; preferences?: { spellcheck?: boolean; spell_lang?: 'nl' | 'en' | 'auto'; bg_motion?: boolean; archive_after_days?: 0 | 7 | 14 | 30 | 60 | 90; remote_notice?: boolean; own_tools_in_teams?: boolean; prompt_suggestions?: boolean; token_meter?: boolean; render_hosts?: string; cl_col_w?: number | null; tm_col_w?: number | null; tm_side_pin?: boolean | null; cp_w?: number | null } }) =>
    request<{ ok: boolean; user?: import('@/types').User }>('/auth/me', { method: 'PUT', body: JSON.stringify(data) }),
};

// ── Projects ──────────────────────────────────────────────────
export const projectsApi = {
  list: () => request<{ projects: import('@/types').Project[] }>('/projects'),
  create: (data: { name: string; color?: string; icon?: string; instructions?: string }) =>
    request<{ project: import('@/types').Project }>('/projects', { method: 'POST', body: JSON.stringify(data) }),
  addMemberRole: (id: string, userId: string, role: 'admin' | 'member') => request(`/projects/${id}/members`, { method: 'POST', body: JSON.stringify({ userId, role }) }),
  update: (id: string, data: Partial<{ name: string; color: string; icon: string; instructions: string }>) =>
    request<{ project: import('@/types').Project }>(`/projects/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  delete: (id: string) => request(`/projects/${id}`, { method: 'DELETE' }),
  members: (id: string) => request<{ members: import('@/types').ProjectMember[] }>(`/projects/${id}/members`),
  candidates: (id: string, q: string) =>
    request<{ users: Array<{ id: string; name: string; avatar: string | null; email?: string }> }>(`/projects/${id}/candidates?q=${encodeURIComponent(q)}`),
  addMember: (id: string, userId: string) => request(`/projects/${id}/members`, { method: 'POST', body: JSON.stringify({ userId }) }),
  removeMember: (id: string, userId: string) => request(`/projects/${id}/members/${userId}`, { method: 'DELETE' }),
  connectors: (id: string) => request<{ connectors: Array<{ id: string; name: string; type: string; shared: boolean; mine?: boolean; by?: string | null }> }>(`/projects/${id}/connectors`),
  setConnectors: (id: string, connectorIds: string[]) => request(`/projects/${id}/connectors`, { method: 'PUT', body: JSON.stringify({ connectorIds }) }),
  setColor: (id: string, userId: string, color: string) =>
    request<{ members: import('@/types').ProjectMember[]; palette: string[] }>(`/projects/${id}/members/${userId}/color`, { method: 'PUT', body: JSON.stringify({ color }) }),
  agents: (id: string) => request<{ agents: import('@/types').ProjectAgent[]; can_edit: boolean; me: string }>(`/projects/${id}/agents`),
  setAgent: (id: string, agentId: string, b: { inProject: boolean; userIds: string[]; accountMode?: 'user' | 'owner'; fallback?: boolean }) =>
    request<{ agents: import('@/types').ProjectAgent[] }>(`/projects/${id}/agents/${agentId}`, { method: 'PUT', body: JSON.stringify(b) }),
  setAgentAccount: (id: string, agentId: string, b: { accountMode: 'user' | 'owner'; fallback: boolean }) =>
    request<{ agents: import('@/types').ProjectAgent[] }>(`/projects/${id}/agents/${agentId}/account`, { method: 'PUT', body: JSON.stringify(b) }),
  memory: (id: string, tp?: string | null) => request<{ memories: import('@/types').ProjectMemoryItem[] }>(`/projects/${id}/memory${tp ? `?tp=${tp}` : ''}`),
  addMemory: (id: string, b: { content: string; topic?: string; pinned?: boolean; kind?: string }, tp?: string | null) =>
    request<{ memories: import('@/types').ProjectMemoryItem[] }>(`/projects/${id}/memory${tp ? `?tp=${tp}` : ''}`, { method: 'POST', body: JSON.stringify(b) }),
  updateMemory: (id: string, mid: string, b: Partial<{ content: string; topic: string; pinned: boolean; kind: string }>, tp?: string | null) =>
    request<{ memories: import('@/types').ProjectMemoryItem[] }>(`/projects/${id}/memory/${mid}${tp ? `?tp=${tp}` : ''}`, { method: 'PATCH', body: JSON.stringify(b) }),
  deleteMemory: (id: string, mid: string, tp?: string | null) =>
    request<{ memories: import('@/types').ProjectMemoryItem[] }>(`/projects/${id}/memory/${mid}${tp ? `?tp=${tp}` : ''}`, { method: 'DELETE' }),
  learn: {
    status: (id: string) => request<{ enabled: boolean; log: Array<{ id: string; source: string; added: number; created_at: string }> }>(`/projects/${id}/learn`),
    setEnabled: (id: string, enabled: boolean) => request<{ enabled: boolean; log: Array<{ id: string; source: string; added: number; created_at: string }> }>(`/projects/${id}/learn`, { method: 'PUT', body: JSON.stringify({ enabled }) }),
    mine: (id: string, tp?: string | null) => request<{ added: number; chats: number; waiting?: string }>(`/projects/${id}/learn/mine${tp ? `?tp=${tp}` : ''}`, { method: 'POST', body: '{}' }),
    undo: (id: string) => request<{ removed: number; enabled: boolean; log: Array<{ id: string; source: string; added: number; created_at: string }> }>(`/projects/${id}/learn/undo`, { method: 'POST', body: '{}' }),
  },
  events: (id: string, before?: string) =>
    request<{ events: import('@/types').ProjectEvent[]; next: string | null }>(`/projects/${id}/events?limit=30${before ? `&before=${before}` : ''}`),
  unread: () => request<{ unread: Record<string, number> }>('/projects/unread'),
  markRead: (convId: string) => request(`/projects/read/${convId}`, { method: 'POST' }),
  typing: (convId: string) => request(`/conversations/${convId}/typing`, { method: 'POST' }),
};

// ── Teams ─────────────────────────────────────────────────────
export const teamsApi = {
  list: () => request<{ teams: import('@/types').Team[]; mentions: number }>('/teams'),
  members: (id: string) => request<{ my_role: import('@/types').TeamRole; members: import('@/types').TeamMember[] }>(`/teams/${id}/members`),
  setRole: (id: string, userId: string, role: 'admin' | 'member') =>
    request(`/teams/${id}/members/${userId}/role`, { method: 'PUT', body: JSON.stringify({ role }) }),
  projects: {
    create: (id: string, b: { name: string; restricted?: boolean; memberIds?: string[] }) => request<{ id: string }>(`/teams/${id}/projects`, { method: 'POST', body: JSON.stringify(b) }),
    get: (id: string, tp: string) => request<import('@/types').TeamProjectDetail>(`/teams/${id}/projects/${tp}`),
    patch: (id: string, tp: string, b: { name?: string; restricted?: boolean; memberIds?: string[] }) => request(`/teams/${id}/projects/${tp}`, { method: 'PATCH', body: JSON.stringify(b) }),
    remove: (id: string, tp: string) => request<{ ok: boolean; chats: number }>(`/teams/${id}/projects/${tp}`, { method: 'DELETE' }),
    links: (id: string, tp: string) => request<import('@/types').TeamProjectLinks>(`/teams/${id}/projects/${tp}/links`),
    setLink: (id: string, tp: string, b: { kind: 'connector' | 'agent'; refId: string; enabled?: boolean; add?: boolean }) =>
      request(`/teams/${id}/projects/${tp}/links`, { method: 'PUT', body: JSON.stringify(b) }),
  },
  usage: (id: string, range: '7d' | 'month' | 'prev') => request<{ range: string; usage: import('@/types').TeamUsageRow[] }>(`/teams/${id}/usage?range=${range}`),
  postMessage: (convId: string, content: string) =>
    request<{ id: string; mentions: string[] }>(`/teams/conversations/${convId}/messages`, { method: 'POST', body: JSON.stringify({ content }) }),
  setClaudeMode: (convId: string, mode: 'mention' | 'always') =>
    request<{ mode: 'mention' | 'always' }>(`/teams/conversations/${convId}/claude-mode`, { method: 'PUT', body: JSON.stringify({ mode }) }),
  setProject: (convId: string, teamProjectId: string | null) =>
    request(`/teams/conversations/${convId}/project`, { method: 'PUT', body: JSON.stringify({ teamProjectId }) }),
  knowledge: {
    get: (id: string, tp?: string | null) => request<import('@/types').TeamKnowledge>(`/teams/${id}/knowledge${tp ? `?tp=${tp}` : ''}`),
    setProfile: (id: string, userId: string, profile: string) =>
      request<{ profiles: import('@/types').TeamProfile[] }>(`/teams/${id}/profiles/${userId}`, { method: 'PUT', body: JSON.stringify({ profile }) }),
    removeDoc: (id: string, docId: string, tp?: string | null) => request(`/teams/${id}/docs/${docId}${tp ? `?tp=${tp}` : ''}`, { method: 'DELETE' }),
    addDoc: (id: string, file: File, tp?: string | null) =>
      request<{ doc: import('@/types').TeamDoc }>(`/teams/${id}/docs?name=${encodeURIComponent(file.name)}${tp ? `&tp=${tp}` : ''}`, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream', 'x-file-type': file.type || '' } }),
  },
  links: {
    get: (id: string) => request<{ can_manage: boolean; shared: import('@/types').TeamLink[]; available: import('@/types').TeamLink[] }>(`/teams/${id}/links`),
    link: (id: string, cid: string) => request<{ can_manage: boolean; shared: import('@/types').TeamLink[]; available: import('@/types').TeamLink[] }>(`/teams/${id}/links/${cid}`, { method: 'PUT' }),
    unlink: (id: string, cid: string) => request<{ can_manage: boolean; shared: import('@/types').TeamLink[]; available: import('@/types').TeamLink[] }>(`/teams/${id}/links/${cid}`, { method: 'DELETE' }),
  },
  files: {
    status: (id: string) => request<import('@/types').TeamFilesStatus>(`/teams/${id}/files/status`),
    login: (id: string) => request(`/teams/${id}/files/login`, { method: 'POST' }),
    unlink: (id: string) => request(`/teams/${id}/files/link`, { method: 'DELETE' }),
    sites: (id: string, q = '') => request<{ sites: import('@/types').TeamSite[] }>(`/teams/${id}/files/sites?q=${encodeURIComponent(q)}`),
    drives: (id: string, siteId: string) => request<{ drives: import('@/types').TeamDrive[] }>(`/teams/${id}/files/drives?siteId=${encodeURIComponent(siteId)}`),
    children: (id: string, driveId: string, itemId?: string | null) =>
      request<{ items: import('@/types').TeamFileItem[] }>(`/teams/${id}/files/children?driveId=${encodeURIComponent(driveId)}${itemId ? `&itemId=${encodeURIComponent(itemId)}` : ''}`),
    search: (id: string, driveId: string, itemId: string | null, q: string) =>
      request<{ items: import('@/types').TeamFileItem[] }>(`/teams/${id}/files/search?driveId=${encodeURIComponent(driveId)}${itemId ? `&itemId=${encodeURIComponent(itemId)}` : ''}&q=${encodeURIComponent(q)}`),
    item: (id: string, driveId: string, itemId: string) =>
      request<{ item: import('@/types').TeamFileItem; trail: { driveName: string; trail: Array<{ id: string; name: string }> } }>(`/teams/${id}/files/item?driveId=${encodeURIComponent(driveId)}&itemId=${encodeURIComponent(itemId)}`),
    where: (id: string, driveId: string, itemId: string | null) =>
      request<{ trail: { driveName: string; site: import('@/types').TeamSite | null; trail: Array<{ id: string; name: string }> } }>(`/teams/${id}/files/where?driveId=${encodeURIComponent(driveId)}${itemId ? `&itemId=${encodeURIComponent(itemId)}` : ''}`),
    /** tp = null: the team folder (root); otherwise the folder of that project (inside the team folder) */
    setFolder: (id: string, tp: string | null, f: { driveId: string; itemId: string | null; name: string; siteName?: string } | null) => {
      const url = tp ? `/teams/${id}/projects/${tp}/folder` : `/teams/${id}/files/root`;
      return f ? request(url, { method: 'PUT', body: JSON.stringify(f) }) : request(url, { method: 'DELETE' });
    },
    takeover: (id: string, b: { task: string; mode: 'operate' | 'watch'; teamProjectId?: string; where?: string }) =>
      request<import('@/types').TeamTakeover>(`/teams/${id}/files/takeover`, { method: 'POST', body: JSON.stringify(b) }),
    takeoverAct: (id: string, act: 'pause' | 'resume' | 'back') => request<import('@/types').TeamTakeover>(`/teams/${id}/files/takeover/${act}`, { method: 'POST' }),
  },
};

// ── Conversations ─────────────────────────────────────────────
export const conversations = {
  busy: () => request<{ ids: string[]; who?: Record<string, BusyWho[]> }>('/conversations/busy'),
  read: (id: string) => request<{ ok: boolean }>(`/conversations/${id}/read`, { method: 'POST' }),
  setAvatar: (id: string, body: { type: 'initials' } | { type: 'emoji' | 'image'; value: string }) =>
    request<{ avatar: import('@/types').ConvAvatarSetting | null }>(`/conversations/${id}/avatar`, { method: 'PUT', body: JSON.stringify(body) }),
  list: (limit = 50, offset = 0, view: 'main' | 'auto' | 'archive' = 'main') =>
    request<{ conversations: import('@/types').Conversation[]; unread_total?: number; unread_teams?: number; unread_admin?: number; unread_auto?: number; unread_projects?: Record<string, number> }>(`/conversations?limit=${limit}&offset=${offset}${view === 'main' ? '' : `&view=${view}`}`),
  searchContent: (q: string, signal?: AbortSignal) =>
    request<{ hits: Array<{ id: string; title: string; status: string; list_kind: string; project_id: string | null; updated_at: string; snippet: string; hit: string }> }>(`/conversations/search?q=${encodeURIComponent(q)}`, { signal }),
  archive: (id: string) => request<{ ok: boolean }>(`/conversations/${id}/archive`, { method: 'POST' }),
  restore: (id: string) => request<{ ok: boolean }>(`/conversations/${id}/restore`, { method: 'POST' }),

  /** default: the last 15 messages + has_more; before = id of the oldest loaded message (older page); all = everything */
  get: (id: string, opts?: { before?: string; limit?: number; all?: boolean }) => {
    const q = new URLSearchParams();
    if (opts?.before) q.set('before', opts.before);
    if (opts?.limit) q.set('limit', String(opts.limit));
    if (opts?.all) q.set('all', '1');
    const qs = q.toString();
    return request<import('@/types').ConversationDetail & { conversation: import('@/types').Conversation; has_more?: boolean }>(`/conversations/${id}${qs ? `?${qs}` : ''}`);
  },

  create: (data: { title?: string; model?: string; connectorIds?: string[]; deviceId?: string; projectId?: string; agentId?: string; teamProjectId?: string; claudeMode?: 'mention' | 'always' }) =>
    request<{ conversation: import('@/types').Conversation }>('/conversations', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  update: (id: string, data: Partial<{ title: string; model: string; status: string; connectorIds: string[]; projectId: string | null }>) =>
    request(`/conversations/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  delete: (id: string) =>
    request(`/conversations/${id}`, { method: 'DELETE' }),

  /** definitief wissen van een gesprek waar nooit iets in is gekomen; de server geeft 409 als het toch niet leeg is */
  deleteIfEmpty: (id: string) =>
    request(`/conversations/${id}/empty`, { method: 'DELETE' }),

  export: (id: string) =>
    fetch(`${BASE}/conversations/${id}/export`, { credentials: 'include' }),

  import: (data: unknown) =>
    request<{ conversationId: string }>('/conversations/import', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getScheduledResume: (id: string) =>
    request<{ scheduledFor: string | null; agents?: string[]; agentsOnly?: boolean }>(`/conversations/${id}/schedule-resume`),

  scheduleResume: (id: string, message: string, scheduledFor: string) =>
    request<{ ok: boolean; scheduledFor: string }>(`/conversations/${id}/schedule-resume`, {
      method: 'POST',
      body: JSON.stringify({ message, scheduledFor }),
    }),

  cancelScheduledResume: (id: string) =>
    request<{ ok: boolean }>(`/conversations/${id}/schedule-resume`, { method: 'DELETE' }),

  getPush: (id: string) => request<{ on: boolean }>(`/conversations/${id}/push`),
  setPush: (id: string, on: boolean) =>
    request<{ on: boolean }>(`/conversations/${id}/push`, { method: 'PUT', body: JSON.stringify({ on }) }),

  // Stop the running answer on the server (not just this window's connection)
  stop: (id: string) => request<{ stopped: boolean }>(`/conversations/${id}/stream/stop`, { method: 'POST' }),
  queue: (id: string) => request<{ items: QueuedMessage[] }>(`/conversations/${id}/queue`),
  enqueue: (id: string, message: string, attachments: string[] = []) =>
    request<{ items: QueuedMessage[] }>(`/conversations/${id}/queue`, { method: 'POST', body: JSON.stringify({ message, attachments }) }),
  dequeue: (id: string, qid: string) =>
    request<{ items: QueuedMessage[] }>(`/conversations/${id}/queue/${qid}`, { method: 'DELETE' }),
  sendNow: (id: string, qid: string) =>
    request<{ items: QueuedMessage[] }>(`/conversations/${id}/queue/${qid}/now`, { method: 'POST' }),
};

export interface QueuedMessage { id: string; content: string; created_at: string; attachment_ids?: string[] }

// ── Claude Code OAuth ─────────────────────────────────────────
/** Chat account choice: order of the linked slots (position 1 goes first) and automatic switching. */
export interface AccountSwitch { auto: boolean; order: number[]; /** linked slots that do not take part in switching */ excluded: number[] }

export interface ClaudeAccountInfo {
  slot: number; email: string | null; plan: string | null;
  usage: { session: UsageWindow | null; weekly: UsageWindow | null } | null;
  limited: boolean; active: boolean; inUse?: boolean;
  /** the login expired (refresh token refused): the account has to be linked again */
  needsReauth?: boolean;
  /** when this account can take a message again; null when it has room now */
  usableAt: string | null;
}

export const claudeAuth = {
  /** newAccount: link an extra Claude subscription instead of (re)linking account 1 */
  start: (newAccount: boolean | { slot: number } = false) =>
    request<{ url: string; slot: number }>('/claude-auth/start', { method: 'POST', body: JSON.stringify(typeof newAccount === 'object' ? { slot: newAccount.slot } : { newAccount }) }),

  accounts: () =>
    request<{ accounts: ClaudeAccountInfo[] }>('/claude-auth/accounts'),

  switching: () =>
    request<AccountSwitch>('/claude-auth/switching'),

  setSwitching: (v: AccountSwitch) =>
    request<AccountSwitch>('/claude-auth/switching', { method: 'PUT', body: JSON.stringify(v) }),

  removeAccount: (slot: number) =>
    request<{ ok: true }>(`/claude-auth/accounts/${slot}`, { method: 'DELETE' }),

  status: () =>
    request<{ status: 'authenticated' | 'not_configured' | 'error' }>('/claude-auth/status'),

  submitCode: (code: string) =>
    request('/claude-auth/submit-code', { method: 'POST', body: JSON.stringify({ code }) }),

  logout: () =>
    request('/claude-auth', { method: 'DELETE' }),
};

// ── Admin ─────────────────────────────────────────────────────
export interface UpdateCommit { sha: string; subject: string; date: string }
export interface AppUpdateStatus {
  available: boolean; reason: string | null; repo: string | null; branch: string | null;
  current: UpdateCommit | null; latest: UpdateCommit | null; behind: number; ahead: number; dirty: number;
  incoming: UpdateCommit[]; services: string[]; updating: boolean; checkedAt: string;
  phase?: string | null; lastError?: string | null;
}

export const admin = {
  updateStatus: () => request<AppUpdateStatus>('/admin/update'),
  runUpdate: () => request<{ message: string; services: string[] }>('/admin/update', { method: 'POST' }),
  getStats: () =>
    request<{ users: number; conversations: number; messages: number; totalTokens: number }>('/admin/stats'),

  listUsers: () =>
    request<{ users: { id: string; email: string; name: string | null; role: string; is_active: boolean; conversation_count: string }[] }>('/admin/users'),

  updateUser: (id: string, data: { role?: 'user' | 'admin'; isActive?: boolean; password?: string }) =>
    request(`/admin/users/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  createUser: (data: { username: string; name: string; password: string; role: 'user' | 'admin' }) =>
    request<{ user: { id: string; email: string; name: string; role: string } }>('/admin/users', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  deleteUser: (id: string) =>
    request(`/admin/users/${id}`, { method: 'DELETE' }),

  getSystemConversation: () =>
    request<{
      conversationId: string;
      isNew: boolean;
      claudeAuthStatus: 'authenticated' | 'not_configured' | 'error';
      messages: import('@/types').Message[];
    }>('/admin/system/conversation'),

  getLogs: (limit = 100, offset = 0) =>
    request<{ logs: import('@/types').AuditLog[] }>(`/admin/logs?limit=${limit}&offset=${offset}`),

  listSessions: (userId: string) =>
    request<{ sessions: import('@/types').AdminSession[] }>(`/admin/users/${userId}/sessions`),

  revokeSessions: (userId: string) =>
    request<{ revoked: number }>(`/admin/users/${userId}/sessions`, { method: 'DELETE' }),
};

export const backups = {
  list: () =>
    request<{ backups: { name: string; createdAt: string; status: string; sizeBytes?: number }[] }>('/admin/backups'),
  create: () =>
    request<{ name: string; createdAt: string; status: string }>('/admin/backups/now', { method: 'POST' }),
  delete: (name: string) =>
    request<{ ok: boolean }>(`/admin/backups/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  restore: (name: string) =>
    request<{ ok: boolean }>(`/admin/backups/${encodeURIComponent(name)}/restore`, { method: 'POST' }),
  downloadUrl: (name: string) =>
    `/api/admin/backups/${encodeURIComponent(name)}/download`,
};

export interface UsageWindow { pct: number; resetAt: string | null }
/** stale: the latest fetch failed or is old; this is the last good reading, taken at fetchedAt */
export interface AnthropicUsage { session: UsageWindow | null; weekly: UsageWindow | null; stale?: boolean; fetchedAt?: string }

// ── Usage ─────────────────────────────────────────────────────
export const usage = {
  /** fresh: right after an answer, ask the backend to fetch the subscription usage now */
  get: (fresh = false) =>
    request<{
      weekTokens: number;
      todayTokens: number;
      weekMessages: number;
      todayMessages: number;
      weekCostUsd: number;
      todayCostUsd: number;
      rateLimitTier: string | null;
      anthropic: AnthropicUsage | null;
      accounts?: ClaudeAccountInfo[];
    }>(fresh ? '/usage?fresh=1' : '/usage'),
};

// ── Connectors ────────────────────────────────────────────────
export const connectors = {
  list: () =>
    request<{ connectors: import('@/types').Connector[] }>('/connectors'),

  create: (data: { name: string; type: string; config?: Record<string, unknown>; credentials?: Record<string, unknown> }) =>
    request('/connectors', { method: 'POST', body: JSON.stringify(data) }),

  update: (id: string, data: { name?: string; config?: Record<string, unknown>; credentials?: Record<string, unknown>; isActive?: boolean }) =>
    request(`/connectors/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  delete: (id: string) =>
    request(`/connectors/${id}`, { method: 'DELETE' }),

  test: (id: string) =>
    request<{ ok: boolean; message: string }>(`/connectors/${id}/test`, { method: 'POST' }),
};

// ── Google Search Console (OAuth) ─────────────────────────────
export const googleSc = {
  status: () => request<{ configured: boolean; clientId: string | null; isAdmin: boolean; redirectUri: string; scope: string }>('/connectors/google/status'),
  login: () => request<{ url: string }>('/connectors/google/login', { method: 'POST' }),
  saveConfig: (clientId: string, clientSecret: string) =>
    request<{ ok: boolean }>('/connectors/google/config', { method: 'PUT', body: JSON.stringify({ clientId, clientSecret }) }),
  clearConfig: () => request<{ ok: boolean }>('/connectors/google/config', { method: 'DELETE' }),
  setupPrompt: () => request<{ prompt: string; browsers: number }>('/connectors/google/setup-prompt'),
};

// ── Attachments ───────────────────────────────────────────────
export const attachments = {
  list: (conversationId: string) =>
    request<import('@/types').Attachment[]>(`/conversations/${conversationId}/attachments`),

  /** Small plain files: one JSON request (max 20 MB). */
  uploadSmall: (conversationId: string, file: File): Promise<import('@/types').Attachment> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const base64 = (reader.result as string).split(',')[1];
          const result = await request<import('@/types').Attachment>(
            `/conversations/${conversationId}/attachments`,
            { method: 'POST', body: JSON.stringify({ fileName: file.name, mimeType: file.type || 'application/octet-stream', data: base64 }) }
          );
          resolve(result);
        } catch (e) { reject(e); }
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    }),

  delete: (conversationId: string, attachmentId: string) =>
    request(`/conversations/${conversationId}/attachments/${attachmentId}`, { method: 'DELETE' }),

  uploadInfo: (conversationId: string) =>
    request<{ available: boolean; smallLimit: number; maxBytes: number; quotaBytes: number; usedBytes: number; retentionDays: number }>(`/conversations/${conversationId}/uploads/info`),

  /**
   * Upload any file. Video and files over 20 MB go in chunks to the files service (resumable, with progress);
   * when that service is down: files up to 20 MB use the plain upload, bigger ones get a clear error.
   */
  upload: async (conversationId: string, file: File, opts: UploadOpts = {}): Promise<import('@/types').Attachment> => {
    const isVideo = file.type.startsWith('video/') || /\.(mp4|m4v|mov|mkv|avi|webm|wmv|mpe?g|3gp|mts|m2ts|flv)$/i.test(file.name);
    const small = file.size <= SMALL_UPLOAD;
    if (small && !isVideo) return attachments.uploadSmall(conversationId, file);
    const fallback = () => {
      if (small) return attachments.uploadSmall(conversationId, file);
      throw new Error('De bestandsdienst is nu niet bereikbaar. Bestanden groter dan 20 MB kunnen even niet; probeer het later nog eens.');
    };
    const key = `upl:${conversationId}:${file.name}:${file.size}:${file.lastModified}`;
    let sess = loadSession(key);
    if (!sess) {
      let r: { uploadId: string; token: string; chunkSize: number; endpoint: string };
      try {
        r = await request(`/conversations/${conversationId}/uploads`, { method: 'POST', body: JSON.stringify({ fileName: file.name, mimeType: file.type || 'application/octet-stream', size: file.size }) });
      } catch (e) {
        const er = e as Error & { status?: number };
        if (er.status === 503 || er.status === 502 || er.status === 504 || er.message === 'files_unavailable' || er instanceof TypeError) return fallback();
        if (er.message === 'file_too_large') throw new Error(`Dit bestand is te groot (maximaal ${Math.round(((er as { data?: { maxBytes?: number } }).data?.maxBytes ?? 0) / 1048576)} MB).`);
        if (er.message === 'quota_exceeded') throw new Error('Je opslagruimte voor grote bestanden is vol. Verwijder oudere video\'s of grote bijlagen.');
        if (er.message === 'disk_full') throw new Error('De server heeft te weinig schijfruimte voor dit bestand.');
        throw e;
      }
      sess = { ...r };
      try { localStorage.setItem(key, JSON.stringify(sess)); } catch { /* geen opslag */ }
    }
    const url = sess.endpoint; // /files/u/<id>: nginx sends it straight to the files service
    const auth = { Authorization: `Bearer ${sess.token}` };
    // where did we stop? (resume after a reload or a dropped connection)
    const head = async (): Promise<number | null> => {
      const h = await fetch(url, { method: 'HEAD', headers: auth });
      if (h.status === 401 || h.status === 404) return null;
      if (!h.ok) throw new Error(`HTTP ${h.status}`);
      return Number(h.headers.get('Upload-Offset') ?? 0);
    };
    let offset: number;
    try { const o = await head(); if (o === null) { try { localStorage.removeItem(key); } catch { /* */ } return attachments.upload(conversationId, file, opts); } offset = o; }
    catch { return fallback(); }
    const chunk = Math.max(1048576, sess.chunkSize);
    let fails = 0;
    opts.onProgress?.(offset / file.size, offset, file.size);
    while (offset < file.size) {
      if (opts.signal?.aborted) throw new DOMException('Geannuleerd', 'AbortError');
      const end = Math.min(file.size, offset + chunk);
      try {
        const body = file.slice(offset, end);
        const res = await new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
          const x = new XMLHttpRequest();
          x.open('PATCH', url);
          x.setRequestHeader('Authorization', `Bearer ${sess!.token}`);
          x.setRequestHeader('Upload-Offset', String(offset));
          x.upload.onprogress = (ev) => opts.onProgress?.((offset + ev.loaded) / file.size, offset + ev.loaded, file.size);
          x.onload = () => { let j: Record<string, unknown> = {}; try { j = JSON.parse(x.responseText); } catch { /* geen json */ } resolve({ status: x.status, json: j }); };
          x.onerror = () => reject(new Error('netwerk'));
          x.onabort = () => reject(new DOMException('Geannuleerd', 'AbortError'));
          opts.signal?.addEventListener('abort', () => x.abort(), { once: true });
          x.send(body);
        });
        if (res.status === 200) {
          fails = 0;
          offset = Number(res.json.offset ?? end);
          if (res.json.attachment) {
            try { localStorage.removeItem(key); } catch { /* */ }
            opts.onProgress?.(1, file.size, file.size);
            const a = res.json.attachment as import('@/types').Attachment;
            return { ...a, size_bytes: Number(a.size_bytes) };
          }
          continue;
        }
        if (res.status === 409 && typeof res.json.offset === 'number') { offset = res.json.offset; if (offset >= file.size) throw new Error('afronden mislukt'); continue; }
        if (res.status === 401) { try { localStorage.removeItem(key); } catch { /* */ } throw new Error('De uploadsessie is verlopen. Probeer het opnieuw.'); }
        if (res.status >= 400 && res.status < 500) throw new Error(typeof res.json.error === 'string' ? res.json.error : `HTTP ${res.status}`);
        throw new Error('server');
      } catch (e) {
        if ((e as Error).name === 'AbortError') throw e;
        const msg = (e as Error).message;
        if (msg !== 'netwerk' && msg !== 'server') throw e;
        if (++fails > 8) throw new Error('De upload is afgebroken. Kies het bestand opnieuw, dan gaat hij verder waar hij bleef.');
        await sleep(Math.min(15000, 1500 * fails));
        try { const o = await head(); if (o !== null) offset = o; } catch { /* volgende ronde */ }
      }
    }
    throw new Error('afronden mislukt');
  },
};

const SMALL_UPLOAD = 20 * 1024 * 1024;
export interface UploadOpts { onProgress?: (fraction: number, sent: number, total: number) => void; signal?: AbortSignal }
interface UploadSession { uploadId: string; token: string; chunkSize: number; endpoint: string }
function loadSession(key: string): UploadSession | null {
  try {
    const s = JSON.parse(localStorage.getItem(key) || 'null') as UploadSession | null;
    if (!s?.token) return null;
    const exp = (JSON.parse(atob(s.token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))) as { exp: number }).exp;
    return exp * 1000 > Date.now() + 3600_000 ? s : null;
  } catch { return null; }
}

export const models = {
  list: () =>
    request<{ models: import('@/types').ModelOption[]; default: string }>('/models'),
  refresh: () =>
    request<{ ok: boolean; count: number; models: import('@/types').ModelOption[] }>('/admin/models/refresh', { method: 'POST' }),
};

export const totp = {
  setup: () => request<{ secret: string; otpauthUrl: string; qrDataUrl: string }>('/auth/totp/setup', { method: 'POST' }),
  enable: (code: string) => request<{ ok: boolean }>('/auth/totp/enable', { method: 'POST', body: JSON.stringify({ code }) }),
  disable: (password: string) => request<{ ok: boolean }>('/auth/totp/disable', { method: 'POST', body: JSON.stringify({ password }) }),
  cancelSetup: () => request<{ ok: boolean }>('/auth/totp/cancel-setup', { method: 'POST' }),
};


export const push = {
  vapidKey: () => request<{ key: string }>('/push/vapid-public-key'),
  status: () => request<{ enabled: boolean }>('/push/status'),
  subscribe: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    request<{ ok: boolean }>('/push/subscribe', { method: 'POST', body: JSON.stringify(sub) }),
  unsubscribe: (endpoint: string) =>
    request<{ ok: boolean }>('/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint }) }),
  test: () => request<{ ok: boolean }>('/push/test', { method: 'POST' }),
  presence: (clientId: string, visible: boolean, endpoint: string | null = null) =>
    request<{ ok: boolean }>('/push/presence', { method: 'POST', keepalive: true, body: JSON.stringify({ clientId, visible, endpoint }) }),
};

export interface SkillEntry {
  name: string;
  folder: string;
  source: string;
  description: string;
  sizeKB: number;
}
export interface SkillsManifest {
  generatedAt: string | null;
  generatedOn: string | null;
  skills: SkillEntry[];
  hooks?: { plugin: string; event: string; what: string }[];
  /** The signed-in user's own skills (~/.claude/skills/<name>/SKILL.md) */
  own?: { name: string; description: string; sizeKB: number; updatedAt: string; source?: string; shared?: boolean; share?: { visibility: 'private' | 'selected' | 'all'; users: string[]; groups: string[] } }[];
  /** Skills admins share with everyone (read-only) */
  sharedByOthers?: { name: string; description: string; owner: string; sizeKB: number; updatedAt: string }[];
}
export type SkillImportResult = { imported: { name: string; source: string }[]; skipped: { path: string; reason: string }[] };
export type NewSkill = { name?: string; description?: string; instructions?: string; skillMd?: string };
export const skills = {
  list: () => request<SkillsManifest>('/skills'),
  add: (data: NewSkill) => request<{ ok: true; name: string }>('/skills', { method: 'POST', body: JSON.stringify(data) }),
  importGithub: (url: string) => request<SkillImportResult>('/skills/github', { method: 'POST', body: JSON.stringify({ url }) }),
  upload: async (file: File): Promise<SkillImportResult> => {
    const res = await fetch(`${BASE}/skills/upload?filename=${encodeURIComponent(file.name)}`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
    const j = await res.json().catch(() => ({})) as SkillImportResult & { error?: string };
    if (!res.ok) throw new Error(j.error || `Upload mislukt (HTTP ${res.status})`);
    return j;
  },
  remove: (name: string) => request<{ ok: true }>(`/skills/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  share: (name: string, visibility: 'private' | 'selected' | 'all', users: string[] = [], groups: string[] = []) => request<{ ok: true; shared: boolean }>(`/skills/${encodeURIComponent(name)}/share`, { method: 'PUT', body: JSON.stringify({ visibility, users, groups }) }),
};

// ── Telegram ─────────────────────────────────────────────────
export interface TelegramStatus {
  enabled: boolean;
  hasToken: boolean;
  botUsername: string | null;
  paired: boolean;
  chatName: string | null;
  status: string;
  statusMessage: string | null;
  pairCodeExpires: string | null;
  /** Own bot name/avatar (data URL or path); null for users who have not set any. */
  botName: string | null;
  botAvatar: string | null;
}


export const telegram = {
  status: () => request<TelegramStatus>('/telegram'),
  save: (body: { enabled?: boolean; botToken?: string; botName?: string; botAvatar?: string }) =>
    request<TelegramStatus>('/telegram', { method: 'PUT', body: JSON.stringify(body) }),
  unpair: () => request<TelegramStatus>('/telegram/pairing', { method: 'DELETE' }),
  pairCode: () => request<{ code: string; expiresAt: string; link: string | null }>('/telegram/pair-code', { method: 'POST' }),
};

// ── Telegram agent bots ──────────────────────────────────────
export interface AgentBotChatter {
  id: string; name: string; username: string | null; status: 'pending' | 'approved' | 'denied' | 'revoked'; isOwner: boolean;
  conversationId: string | null; requestedAt: string; decidedAt: string | null; lastActive: string | null;
  /** private chat or group (the bot was added to a group) */
  kind: 'private' | 'group';
}
export interface AgentBot {
  id: string; name: string; botUsername: string | null; enabled: boolean; ratePerHour: number;
  status: string; statusMessage: string | null; agentIds: string[]; chatters: AgentBotChatter[];
  avatar: string | null; optCommands: boolean; optFull: boolean; optMessenger: boolean; optPreMessage: boolean; leaderAgentId: string | null;
  optGroups: boolean; optGroupRead: boolean; groupRatePerHour: number;
  invite: { link: string; expiresAt: string | null; uses: number; maxUses: number | null; qr: string | null } | null;
}
export type InviteTtl = '1h' | '24h' | '7d' | 'none';
export type AgentBotUpdate = {
  name?: string; botToken?: string; enabled?: boolean; agentIds?: string[]; ratePerHour?: number;
  avatar?: string; optCommands?: boolean; optFull?: boolean; optMessenger?: boolean; optPreMessage?: boolean; leaderAgentId?: string | null;
  optGroups?: boolean; optGroupRead?: boolean; groupRatePerHour?: number;
};
export interface AgentBotOverview {
  agents: Array<{ id: string; name: string; color: string; avatar: string | null; shared_by: string | null; is_active: boolean }>;
  bots: AgentBot[];
}
export const telegramBots = {
  list: () => request<AgentBotOverview>('/telegram-bots'),
  create: (b: { name: string; botToken: string; agentIds: string[]; ratePerHour: number }) =>
    request<AgentBotOverview>('/telegram-bots', { method: 'POST', body: JSON.stringify(b) }),
  update: (id: string, b: AgentBotUpdate) =>
    request<AgentBotOverview>(`/telegram-bots/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
  code: (id: string, kind: 'owner' | 'invite', opts: { ttl?: InviteTtl; maxUses?: number | null } = {}) =>
    request<{ code: string; expiresAt: string | null; link: string | null }>(`/telegram-bots/${id}/code`, { method: 'POST', body: JSON.stringify({ kind, ...opts }) }),
  remove: (id: string) => request<AgentBotOverview>(`/telegram-bots/${id}`, { method: 'DELETE' }),
  decide: (id: string, chatterId: string, action: 'approve' | 'deny' | 'revoke') =>
    request<AgentBotOverview>(`/telegram-bots/${id}/chatters/${chatterId}`, { method: 'PUT', body: JSON.stringify({ action }) }),
};

// ── WhatsApp (several numbers) ───────────────────────────────
export interface WaNumber {
  id: string; name: string; primary: boolean; enabled: boolean; linked: boolean;
  phone: string | null; pushName: string | null; status: string; statusMessage: string | null; connected: boolean;
  /** data: URL of the current QR code while waiting for a scan */
  qr: string | null;
  contacts: { total: number; named: number };
  agentId: string | null; mode: 'self' | 'own'; ownEnabled: boolean; ownPrompt: string;
  contactMode: 'only' | 'except'; contactList: string[]; groupsEnabled: boolean; groupsAllowed: string[];
  dailyLimit: number; sentToday: number; queued: number;
  notifyMode: 'each' | 'hourly' | 'daily'; notifyChannel: string | null; approveNew: boolean;
  telegramBotId: string | null; canEnableOwn: string | null;
}
export interface WaOverview { numbers: WaNumber[]; anyOwn: boolean; max: number }
export interface WaLogRow { id: string; at: string; jid: string; name: string; outcome: 'sent' | 'blocked'; reason: string; text: string }
export interface WaChatter { id: string; jid: string; name: string | null; status: 'pending' | 'approved' | 'denied' | 'revoked'; requested_at: string; decided_at: string | null }
export type WaPatch = Partial<Pick<WaNumber, 'name' | 'mode' | 'ownPrompt' | 'contactMode' | 'contactList' | 'groupsEnabled' | 'groupsAllowed'
  | 'dailyLimit' | 'notifyMode' | 'notifyChannel' | 'approveNew' | 'agentId'>>;

const J = (b: unknown) => JSON.stringify(b);
export const whatsapp = {
  list: () => request<WaOverview>('/whatsapp/numbers'),
  add: (name: string) => request<WaOverview>('/whatsapp/numbers', { method: 'POST', body: J({ name }) }),
  update: (id: string, body: WaPatch) => request<WaOverview>(`/whatsapp/numbers/${id}`, { method: 'PATCH', body: J(body) }),
  setEnabled: (id: string, enabled: boolean) => request<WaOverview>(`/whatsapp/numbers/${id}/enabled`, { method: 'PUT', body: J({ enabled }) }),
  syncContacts: (id: string) => request<WaOverview>(`/whatsapp/numbers/${id}/contacts/sync`, { method: 'POST' }),
  unlink: (id: string) => request<WaOverview>(`/whatsapp/numbers/${id}/link`, { method: 'DELETE' }),
  remove: (id: string) => request<WaOverview>(`/whatsapp/numbers/${id}`, { method: 'DELETE' }),
  groups: (id: string) => request<{ groups: { jid: string; name: string }[] }>(`/whatsapp/numbers/${id}/groups`),
  ownEnable: (id: string) => request<WaOverview>(`/whatsapp/numbers/${id}/own/enable`, { method: 'POST', body: J({ confirm: true }) }),
  ownDisable: (id: string) => request<WaOverview>(`/whatsapp/numbers/${id}/own/disable`, { method: 'POST' }),
  ownOffAll: () => request<WaOverview>('/whatsapp/own/off-all', { method: 'POST' }),
  log: (id: string) => request<{ log: WaLogRow[] }>(`/whatsapp/numbers/${id}/log`),
  chatters: (id: string) => request<{ chatters: WaChatter[] }>(`/whatsapp/numbers/${id}/chatters`),
  decide: (id: string, cid: string, action: 'approve' | 'deny' | 'revoke') =>
    request<{ ok: boolean }>(`/whatsapp/numbers/${id}/chatters/${cid}`, { method: 'POST', body: J({ action }) }),
  linkTelegram: (id: string, botId: string | null) => request<WaOverview>(`/whatsapp/numbers/${id}/telegram-bot`, { method: 'PUT', body: J({ botId }) }),
};

// ── Telegram + WhatsApp together ─────────────────────────────
export interface MessengerSettings {
  claudeTelegram: boolean;
  claudeWhatsapp: boolean;
  relayTelegram: boolean;
  relayWhatsapp: boolean;
  mirrorTelegram: boolean;
  mirrorWhatsapp: boolean;
  syncActive: boolean;
  contactsWhatsapp: boolean;
  /** max. different recipients per hour for contactsWhatsapp; 0 = unlimited */
  recipientsPerHour: number;
}
export interface MessengerChannelState { channel: 'telegram' | 'whatsapp'; ready: boolean; reason: string | null }
export interface MessengerStatus { settings: MessengerSettings; channels: MessengerChannelState[] }

export const messenger = {
  status: () => request<MessengerStatus>('/messenger'),
  save: (body: Partial<MessengerSettings>) =>
    request<MessengerStatus>('/messenger', { method: 'PUT', body: JSON.stringify(body) }),
};

// ── Personal agents (per user) ────────────────────────────────
export interface AgentDef {
  id: string; name: string; slug: string; description: string; prompt: string;
  model: string; avatar: string | null; color: string; is_active: boolean; created_at: string;
  knowledge?: string | null; trained_at?: string | null; trained_conversations?: number;
  /** Personality (free text), tone and emotional style */
  soul?: string | null; character?: string | null; tone?: string | null; emotion?: string | null;
  /** Claude accounts (slots) for this agent's own runs; null = all accounts */
  account_slots?: number[] | null;
  /** Up to three example questions for the empty direct chat */
  starters?: string[] | null;
  /** Sharing by an admin; owner_id/shared_by tell whether this agent is shared with you (read-only) */
  visibility?: 'private' | 'selected' | 'all';
  share_users?: string[]; share_groups?: string[];
  owner_id?: string;
  /** Connectors this agent may use (own agents only) */
  connector_ids?: string[];
  shared_by?: string | null;
  /** Whose Claude account runs a shared agent: the user's own or the owner's subscription */
  share_account?: 'user' | 'owner';
  share_fallback?: boolean;
  /** Recipients only, with share_account owner: is the owner's account full (no usage figures) */
  owner_account_state?: { full: boolean; usableAt?: string };
}
export type AgentInput = Omit<AgentDef, 'share_account' | 'share_fallback' | 'owner_account_state' | 'id' | 'slug' | 'created_at' | 'knowledge' | 'trained_at' | 'trained_conversations' | 'visibility' | 'share_users' | 'share_groups' | 'owner_id' | 'shared_by' | 'connector_ids'>;
export interface UserGroup { id: string; name: string; members: string[] }
export interface ShareTargets { users: { id: string; name: string }[]; groups: { id: string; name: string }[] }
export const groupsApi = {
  list: () => request<{ groups: UserGroup[]; users: { id: string; name: string }[] }>('/groups'),
  create: (name: string, members: string[]) => request<{ groups: UserGroup[] }>('/groups', { method: 'POST', body: JSON.stringify({ name, members }) }),
  update: (id: string, name: string, members: string[]) => request<{ groups: UserGroup[] }>(`/groups/${id}`, { method: 'PUT', body: JSON.stringify({ name, members }) }),
  remove: (id: string) => request<{ groups: UserGroup[] }>(`/groups/${id}`, { method: 'DELETE' }),
};
export interface AgentTraining {
  state: 'geen' | 'wachten' | 'bezig' | 'klaar' | 'fout'; done: number; total: number; waiting: string | null; error: string | null; force?: boolean;
  knowledge: string | null; trained_at: string | null; trained_conversations: number; can_revert: boolean;
}
export const agentsApi = {
  list: () => request<{ agents: AgentDef[] }>('/agents'),
  create: (a: AgentInput) => request<{ agents: AgentDef[] }>('/agents', { method: 'POST', body: JSON.stringify(a) }),
  update: (id: string, a: AgentInput) => request<{ agents: AgentDef[] }>(`/agents/${id}`, { method: 'PUT', body: JSON.stringify(a) }),
  remove: (id: string) => request<{ agents: AgentDef[] }>(`/agents/${id}`, { method: 'DELETE' }),
  train: (id: string) => request<AgentTraining>(`/agents/${id}/train`, { method: 'POST' }),
  trainStatus: (id: string) => request<AgentTraining>(`/agents/${id}/train`),
  trainForce: (id: string) => request<AgentTraining>(`/agents/${id}/train/force`, { method: 'POST' }),
  setKnowledge: (id: string, knowledge: string) => request<AgentTraining>(`/agents/${id}/knowledge`, { method: 'PATCH', body: JSON.stringify({ knowledge }) }),
  shareTargets: () => request<ShareTargets>('/agents/share-targets'),
  share: (id: string, visibility: 'private' | 'selected' | 'all', users: string[], groups: string[], opts: { account_mode?: 'user' | 'owner'; fallback?: boolean } = {}) =>
    request<{ agents: AgentDef[] }>(`/agents/${id}/share`, { method: 'PUT', body: JSON.stringify({ visibility, users, groups, ...opts }) }),
  myConnectors: () => request<{ connectors: { id: string; name: string; type: string }[] }>('/agents/my-connectors'),
  setConnectors: (id: string, connector_ids: string[]) => request<{ agents: AgentDef[] }>(`/agents/${id}/connectors`, { method: 'PUT', body: JSON.stringify({ connector_ids }) }),
  setMine: (id: string, is_active: boolean) => request<{ agents: AgentDef[] }>(`/agents/${id}/mine`, { method: 'PUT', body: JSON.stringify({ is_active }) }),
  revertKnowledge: (id: string) => request<AgentTraining>(`/agents/${id}/knowledge/revert`, { method: 'POST' }),
};

// ── Delegations: an agent working in its own workplace (card in the parent conversation) ──
export type DelegationStatus = 'queued' | 'running' | 'done' | 'failed' | 'interrupted' | 'stopped';
export interface DelegationView {
  id: string; title: string; status: DelegationStatus; summary: string | null; error: string | null;
  /** latest agent report while the workplace still runs (absent on an older backend) */
  interim?: string;
  conversationId: string; parentConversationId: string | null;
  agent: { id: string | null; name: string; slug: string | null; color: string | null };
  createdAt: string; startedAt: string | null; finishedAt: string | null;
  live: { step: { tool: string; detail: string; at: number } | null; steps: number; runStartedAt: number;
    /** the agent at work right now (null while the main run works; absent on an older backend) */
    active?: DelegationCrewMember | null } | null;
  /** interrupted: reason and planned resume time (limit reset) */
  wait?: { reason: 'limit' | 'restart' | 'other'; resumeAt?: string };
  position?: number;
  /** agents that worked in the workplace, the delegated one first (absent on an older backend) */
  crew?: DelegationCrewMember[];
}
export interface DelegationCrewMember { id: string | null; name: string }
export const delegationsApi = {
  get: (id: string) => request<{ delegation: DelegationView }>(`/agents/delegations/${id}`),
  list: (parent: string) => request<{ delegations: DelegationView[] }>(`/agents/delegations?parent=${encodeURIComponent(parent)}`),
  stop: (id: string) => request<{ ok: true; status: DelegationStatus }>(`/agents/delegations/${id}/stop`, { method: 'POST' }),
};

// ── Character (soul, tone, emotion) of the main Claude and soul generation ──
export interface CharacterData { soul: string | null; tone: string | null; emotion: string | null }
export const character = {
  me: () => request<CharacterData>('/character/me'),
  saveMe: (c: CharacterData) => request<CharacterData>('/character/me', { method: 'PUT', body: JSON.stringify(c) }),
  generate: (b: { name: string; description: string; prompt: string; tone?: string | null; emotion?: string | null; current?: string; instruction?: string }) =>
    request<{ soul: string }>('/character/generate', { method: 'POST', body: JSON.stringify(b) }),
};

export interface AssistQuestion { id: string; question: string; why: string; multi: boolean; options: Array<{ label: string; detail: string }> }
export interface AssistDraft { name: string; color: string; description: string; prompt: string; model: 'haiku' | 'sonnet' | 'opus'; model_reason: string; summary: string; character?: string; tone?: string; emotion?: string }
export const agentAssist = (body: {
  idea: string; current?: { name: string; description: string; prompt: string; model: string } | null;
  answers: Array<{ question: string; answer: string }>; round: number;
}) => request<{ summary?: string; questions: AssistQuestion[]; draft?: AssistDraft }>('/agents/assist', { method: 'POST', body: JSON.stringify(body) });

// ── Scheduled tasks (Assistent > Taken) ──
export type TaskStatus = 'bezig' | 'wachtrij' | 'gelukt' | 'mislukt' | 'opgeschoven' | 'overgeslagen';
export interface TaskDef {
  id: string; name: string; prompt: string; agent_id: string | null;
  cron: string | null; schedule_text: string; run_at: string | null; timezone: string;
  enabled: boolean; autonomous: boolean; conversation_id: string | null;
  next_run_at: string | null; last_run_at: string | null; last_status: TaskStatus | null; last_summary: string | null;
  source_pattern: string | null; created_at: string; next_runs: string[];
  memory_mode: 'stack' | 'fresh'; prompt_prev: string | null; prompt_prev_at: string | null; wish: string | null;
  /** Telegram bot for this task's messages; null = default bot */
  telegram_bot_id: string | null;
  /** planned run and Uitvoeren run with admin rights (only an admin sets it, in the app) */
  run_as_admin?: boolean;
  /** push notification = the bell of the task conversation */
  push?: boolean;
  last_has_proposal?: boolean;
}
export interface TaskInput {
  name: string; prompt: string; agent_id?: string | null;
  cron?: string | null; schedule_text?: string; run_at?: string | null; timezone?: string;
  enabled?: boolean; autonomous?: boolean; source_pattern?: string | null;
  memory_mode?: 'stack' | 'fresh'; wish?: string | null; telegram_bot_id?: string | null; run_as_admin?: boolean; push?: boolean;
  new_agent?: { name: string; description: string; prompt: string; color: string };
}
export interface TaskSuggestion { key: string; summary: string; count: number; cron: string; schedule_text: string; reason: string }
export interface TaskAssist {
  name: string; prompt: string;
  has_schedule: boolean; cron: string; schedule_text: string; run_at: string;
  advice: 'bestaand' | 'nieuw' | 'los'; agent_slug: string; advice_reason: string; agent_id: string | null;
  new_agent: { name: string; description: string; prompt: string; color: string };
  next_runs: string[];
}
export interface TaskRunResult { status: TaskStatus; message: string; conversationId?: string }
export interface TaskRun {
  id: string; kind: string; status: TaskStatus; summary: string | null; has_proposal: boolean; error: string | null;
  conversation_id: string | null; started_at: string; finished_at: string | null;
}
type TaskList = { tasks: TaskDef[]; suggestions: TaskSuggestion[] };
export const tasksApi = {
  list: () => request<TaskList>('/tasks'),
  create: (t: TaskInput) => request<TaskList & { task: TaskDef }>('/tasks', { method: 'POST', body: JSON.stringify(t) }),
  update: (id: string, t: Partial<TaskInput>) => request<TaskList & { task: TaskDef }>(`/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(t) }),
  remove: (id: string) => request<TaskList>(`/tasks/${id}`, { method: 'DELETE' }),
  runs: (id: string, limit = 20, offset = 0) => request<{ runs: TaskRun[]; total: number }>(`/tasks/${id}/runs?limit=${limit}&offset=${offset}`),
  run: (id: string) => request<TaskList & { result: TaskRunResult }>(`/tasks/${id}/run`, { method: 'POST' }),
  execute: (id: string) => request<{ result: TaskRunResult }>(`/tasks/${id}/execute`, { method: 'POST' }),
  refine: (id: string, want: string, signal?: AbortSignal) => request<{ prompt: string }>(`/tasks/${id}/refine`, { method: 'POST', body: JSON.stringify({ want }), signal }),
  restorePrompt: (id: string) => request<TaskList & { task: TaskDef }>(`/tasks/${id}/restore-prompt`, { method: 'POST' }),
  assist: (text: string) => request<TaskAssist>('/tasks/assist', { method: 'POST', body: JSON.stringify({ text }) }),
  preview: (cron: string) => request<{ schedule_text: string; next_runs: string[] }>('/tasks/preview', { method: 'POST', body: JSON.stringify({ cron }) }),
  dismissSuggestion: (key: string) => request<TaskList>(`/tasks/suggestions/${encodeURIComponent(key)}/dismiss`, { method: 'POST' }),
};

export interface UserFileData { kind: 'user_md' | 'soul_md' | 'style_md'; content: string; version: number; updated_by: string | null; updated_at: string | null }
export interface UserFileVersion { version: number; updated_by: string | null; created_at: string; length: number }
export const userFiles = {
  list: () => request<{ files: UserFileData[]; max: Record<string, number> }>('/profile/files'),
  save: (kind: 'user' | 'soul' | 'style', content: string, expectedVersion: number) =>
    request<UserFileData>(`/profile/files/${kind}`, { method: 'PUT', body: JSON.stringify({ content, expectedVersion }) }),
  history: (kind: 'user' | 'soul' | 'style') => request<{ history: UserFileVersion[] }>(`/profile/files/${kind}/history`),
  revert: (kind: 'user' | 'soul' | 'style', version: number) =>
    request<UserFileData>(`/profile/files/${kind}/revert`, { method: 'POST', body: JSON.stringify({ version }) }),
};

export interface AdminFileUser { id: string; name: string; email: string; role: string; user_version: number; soul_version: number; style_version?: number }
export const adminUserFiles = {
  users: () => request<{ users: AdminFileUser[] }>('/profile/admin/users'),
  files: (uid: string) => request<{ files: UserFileData[] }>(`/profile/admin/${uid}/files`),
  history: (uid: string, kind: 'user' | 'soul' | 'style') => request<{ history: UserFileVersion[] }>(`/profile/admin/${uid}/files/${kind}/history`),
  version: (uid: string, kind: 'user' | 'soul' | 'style', v: number) => request<{ version: number; content: string; updated_by: string | null; created_at: string }>(`/profile/admin/${uid}/files/${kind}/history/${v}`),
  revert: (uid: string, kind: 'user' | 'soul' | 'style', version: number) => request<UserFileData>(`/profile/admin/${uid}/files/${kind}/revert`, { method: 'POST', body: JSON.stringify({ version }) }),
};

export interface AdminRequestData { id: string; user_id: string; user_name?: string; title: string; reason: string; command: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'done' | 'failed' | 'expired'; decided_by_name?: string | null; decided_at: string | null; result: string | null; created_at: string; expires_at: string }
export const adminRequests = {
  mine: () => request<{ requests: AdminRequestData[] }>('/requests/mine'),
  all: () => request<{ requests: AdminRequestData[] }>('/requests?open=1'),
  approve: (id: string) => request<AdminRequestData>(`/requests/${id}/approve`, { method: 'POST', body: '{}' }),
  reject: (id: string) => request<AdminRequestData>(`/requests/${id}/reject`, { method: 'POST', body: '{}' }),
  done: (id: string, ok: boolean, result: string) => request<AdminRequestData>(`/requests/${id}/done`, { method: 'POST', body: JSON.stringify({ ok, result }) }),
};

// ── Error collector (Beheer > Fouten) ──
export type AppErrorSource = 'backend' | 'connector' | 'frontend' | 'build' | 'agent' | 'test';
export type AppErrorStatus = 'new' | 'known' | 'fixed' | 'ignored';
export interface AppErrorData {
  id: string; source: AppErrorSource; fingerprint: string; message: string; stack?: string | null; location: string | null;
  context: Record<string, unknown>; count: number; first_seen: string; last_seen: string; status: AppErrorStatus;
  fixed_at: string | null; delegation_id: string | null;
}
export const appErrorsApi = {
  list: (p: { status?: string; source?: string; q?: string }) => {
    const qs = new URLSearchParams(Object.entries(p).filter(([, v]) => v) as [string, string][]).toString();
    return request<{ errors: AppErrorData[]; counts: Record<AppErrorStatus, number>; total: number }>(`/app-errors${qs ? `?${qs}` : ''}`);
  },
  get: (id: string) => request<{ error: AppErrorData }>(`/app-errors/${id}`),
  fix: (id: string) => request<{ error: AppErrorData; delegationId: string; conversationId: string }>(`/app-errors/${id}/fix`, { method: 'POST', body: '{}' }),
  resolve: (id: string) => request<{ error: AppErrorData }>(`/app-errors/${id}/resolve`, { method: 'POST', body: '{}' }),
  ignore: (id: string) => request<{ error: AppErrorData }>(`/app-errors/${id}/ignore`, { method: 'POST', body: '{}' }),
  reopen: (id: string) => request<{ error: AppErrorData }>(`/app-errors/${id}/reopen`, { method: 'POST', body: '{}' }),
};

// ── Proposals of Coach (Assistent > Taken): apply, reject, revert ──
export interface AgentProposal {
  id: string; agent_id: string | null; agent_name: string | null; agent_color: string | null;
  kind: 'prompt' | 'model' | 'description' | 'skill' | 'other'; title: string; reason: string; evidence: string;
  before: string | null; after: string | null; status: 'open' | 'applied' | 'rejected' | 'reverted'; created_at: string; applied_at: string | null;
}
type ProposalList = { proposals: AgentProposal[] };
export const agentProposalsApi = {
  list: () => request<ProposalList>('/assistant/agent-proposals'),
  act: (id: string, action: 'apply' | 'reject' | 'revert') => request<ProposalList>(`/assistant/agent-proposals/${id}/${action}`, { method: 'POST' }),
};

export interface GoogleMailStatus {
  clientConfigured: boolean; connected: boolean; invalid: boolean; invalidAt: string | null;
  watchdogReachable: boolean; transport: string; hasRecipient: boolean; redirectUri: string;
}
export const googleMailApi = {
  status: () => request<GoogleMailStatus>('/admin/google-mail/status'),
  login: () => request<{ url: string }>('/admin/google-mail/login', { method: 'POST', body: '{}' }),
  test: () => request<{ sent: boolean; message: string }>('/admin/google-mail/test', { method: 'POST', body: '{}' }),
};

/** Outcome of backend-polled device-code logins (m365, gdap, outlook); shown by DeviceLoginCard. */
/** Passwords of the wachtwoord card. The value only goes in; a GET returns label and status, never the value. */
export const secretsApi = {
  list: (convId: string) => request<{ secrets: { label: string; status: string; updated_at: string }[] }>(`/conversations/${convId}/secrets`, { cache: 'no-store' }),
  get: (convId: string, label: string) => request<{ label: string; status: 'opgeslagen' | 'leeg' }>(`/conversations/${convId}/secrets/${encodeURIComponent(label)}`, { cache: 'no-store' }),
  put: (convId: string, label: string, value: string) => request<{ label: string; status: string }>(`/conversations/${convId}/secrets/${encodeURIComponent(label)}`, { method: 'PUT', body: JSON.stringify({ value }) }),
  remove: (convId: string, label: string) => request<{ label: string; status: string }>(`/conversations/${convId}/secrets/${encodeURIComponent(label)}`, { method: 'DELETE' }),
  /** Owner only. The value comes back once and is not cached (no-store); do not keep it in long-lived state. */
  reveal: (convId: string, label: string) => request<{ label: string; value: string }>(`/conversations/${convId}/secrets/${encodeURIComponent(label)}/reveal`, { method: 'POST', cache: 'no-store' }),
};

export const m365SessionApi = {
  status: (convId: string) => request<{ connected: boolean; upn?: string; tenantId?: string; tenantName?: string | null; name?: string | null; pending?: { status: 'pending' | 'done' | 'error'; message: string | null; code: string; url: string; expiresAt: string } }>(`/m365session/${convId}`, { cache: 'no-store' }),
  start: (convId: string, tenant?: string | null) => request<{ code: string; url: string; expiresAt: string }>('/m365session/start', { method: 'POST', body: JSON.stringify({ conversationId: convId, ...(tenant ? { tenant } : {}) }) }),
  logout: (convId: string) => request<{ ok: boolean }>(`/m365session/${convId}`, { method: 'DELETE' }),
};

export const deviceLoginApi = {
  status: (code: string) => request<{ status: 'wacht' | 'ingelogd' | 'mislukt' | 'onbekend' }>(`/devicelogin/status?code=${encodeURIComponent(code)}`, { cache: 'no-store' }),
};

// ── Naar SharePoint (bijlage van de chat naar een SharePoint-map, eigen Microsoft 365-koppeling) ──
export interface SpTenant { id: string; name: string }
export const sharepointApi = {
  tenants: () => request<{ tenants: Array<{ id: string; name: string; is_active: boolean; test_status?: string | null }> }>('/m365/tenants', { cache: 'no-store' })
    .then((r) => r.tenants.filter((x) => x.is_active).map((x): SpTenant => ({ id: x.id, name: x.name }))),
  sites: (c: string, q = '') => request<{ sites: Array<{ id: string; name: string }> }>(`/sharepoint/${c}/sites?q=${encodeURIComponent(q)}`),
  drives: (c: string, siteId: string) => request<{ drives: Array<{ id: string; name: string }> }>(`/sharepoint/${c}/drives?siteId=${encodeURIComponent(siteId)}`),
  folders: (c: string, driveId: string, itemId: string | null) =>
    request<{ items: Array<{ id: string; name: string; childCount: number | null }> }>(`/sharepoint/${c}/folders?driveId=${encodeURIComponent(driveId)}${itemId ? `&itemId=${encodeURIComponent(itemId)}` : ''}`),
  upload: (b: { connectorId: string; conversationId: string; attachmentId: string; driveId: string; itemId: string | null; name: string; conflict: 'fail' | 'replace' }) =>
    request<{ jobId: string; total: number }>('/sharepoint/upload', { method: 'POST', body: JSON.stringify(b) }),
  job: (id: string) => request<{ status: 'running' | 'done' | 'conflict' | 'error'; sent: number; total: number; item: { name: string; webUrl: string | null } | null; error: string | null }>(`/sharepoint/jobs/${id}`, { cache: 'no-store' }),
};

// ── Backlog voor wijzigingswensen (Beheer > Backlog; gewone gebruikers: eigen items) ──
export type BacklogStatus = 'nieuw' | 'gepland' | 'bezig' | 'klaar' | 'afgewezen';
export type BacklogPriority = 'laag' | 'normaal' | 'hoog';
export interface BacklogItemData {
  id: string; user_id: string; user_name?: string; agent: string | null; conversation_id: string | null; title: string; description: string;
  status: BacklogStatus; priority: BacklogPriority; dev_note: string | null; changelog_ref: string | null; created_at: string; updated_at: string;
}
export const appBacklog = {
  mine: () => request<{ items: BacklogItemData[] }>('/backlog/mine'),
  all: (status = '', q = '') => request<{ items: BacklogItemData[] }>(`/backlog?status=${encodeURIComponent(status)}&q=${encodeURIComponent(q)}`),
  update: (id: string, patch: Partial<Pick<BacklogItemData, 'status' | 'priority' | 'dev_note' | 'changelog_ref'>>) =>
    request<BacklogItemData>(`/backlog/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  pickup: (id: string) => request<{ ok: boolean; delegationId: string; conversationId: string }>(`/backlog/${id}/pickup`, { method: 'POST' }),
};
