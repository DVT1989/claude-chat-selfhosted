/**
 * Team files (Teams fase 2): one Microsoft 365 tenant per team, linked by an owner or admin with "Inloggen met Microsoft"
 * (device code, same client as the m365 connector). The refresh token is stored encrypted in team_sources (kind 'm365');
 * it and every Graph token stay in the backend: the frontend only gets file lists, Claude only gets a per-run proxy token.
 * Graph: SharePoint sites, document libraries (drives) and their items.
 */
import { query } from '../db';
import { encrypt, decrypt } from './crypto';
import { startDeviceLogin, deviceLoginStatus, form, loginBase, graphBase, jwtClaims, type DeviceLogin } from './m365';

export interface TeamM365 { id: string; tenantId: string; tenantName: string; account: string; write: boolean; linkedBy: string | null; linkedAt: string }

export async function ensureTeamFilesSchema(): Promise<void> {
  await query('ALTER TABLE team_sources ADD COLUMN IF NOT EXISTS credentials_enc TEXT');
  await query("CREATE UNIQUE INDEX IF NOT EXISTS team_sources_m365_idx ON team_sources (project_id) WHERE kind = 'm365'");
  await query('ALTER TABLE team_channels ADD COLUMN IF NOT EXISTS folder JSONB');
}

// Read: only the rights a reader needs. Write: also upload. Both are subsets of what the login consented to (M365_SCOPES).
const SCOPE_READ = 'offline_access User.Read https://graph.microsoft.com/Files.Read.All https://graph.microsoft.com/Sites.Read.All';
const SCOPE_WRITE = 'offline_access User.Read https://graph.microsoft.com/Files.ReadWrite.All https://graph.microsoft.com/Sites.ReadWrite.All';

export async function getTeamM365(projectId: string): Promise<TeamM365 | null> {
  const r = await query<{ id: string; config: Record<string, unknown>; created_at: string; name: string | null }>(
    `SELECT s.id, s.config, s.created_at, u.name FROM team_sources s LEFT JOIN users u ON u.id = s.created_by WHERE s.project_id = $1 AND s.kind = 'm365'`, [projectId]);
  const x = r.rows[0];
  if (!x) return null;
  const c = x.config ?? {};
  return { id: x.id, tenantId: String(c.tenantId ?? ''), tenantName: String(c.tenantName ?? ''), account: String(c.account ?? ''), write: c.write !== false, linkedBy: x.name, linkedAt: x.created_at };
}

async function saveTeamTokens(projectId: string, userId: string, tokens: Record<string, unknown>): Promise<string> {
  const access = String(tokens.access_token ?? '');
  const claims = jwtClaims(access);
  const tenantId = String(claims.tid ?? '');
  if (!tenantId || !tokens.refresh_token) throw new Error('Microsoft gaf geen bruikbare aanmelding terug');
  let name = tenantId;
  try {
    const res = await fetch(`${graphBase()}/v1.0/organization?$select=displayName`, { headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(10_000) });
    const j = (await res.json()) as { value?: Array<{ displayName?: string }> };
    name = j.value?.[0]?.displayName ?? tenantId;
  } catch { /* name stays the tenant id */ }
  const account = String(claims.upn ?? claims.unique_name ?? claims.preferred_username ?? '');
  const config = JSON.stringify({ tenantId, tenantName: name, account, write: true });
  const creds = encrypt(JSON.stringify({ refresh_token: tokens.refresh_token }));
  await query(
    `INSERT INTO team_sources (project_id, kind, config, credentials_enc, created_by) VALUES ($1,'m365',$2::jsonb,$3,$4)
     ON CONFLICT (project_id) WHERE kind = 'm365' DO UPDATE SET config = EXCLUDED.config, credentials_enc = EXCLUDED.credentials_enc, created_by = EXCLUDED.created_by, created_at = now()`,
    [projectId, config, creds, userId]);
  cache.delete(`${projectId}:r`); cache.delete(`${projectId}:w`);
  return name;
}

export const teamLoginKey = (projectId: string) => `team:${projectId}`;
export function startTeamLogin(projectId: string, userId: string): Promise<DeviceLogin> {
  return startDeviceLogin(teamLoginKey(projectId), undefined, (t) => saveTeamTokens(projectId, userId, t));
}
export const teamLoginStatus = (projectId: string) => deviceLoginStatus(teamLoginKey(projectId));

export async function unlinkTeamM365(projectId: string): Promise<void> {
  await query("DELETE FROM team_sources WHERE project_id = $1 AND kind = 'm365'", [projectId]);
  await query('UPDATE team_channels SET folder = NULL WHERE project_id = $1', [projectId]);
  await query("UPDATE projects SET settings = settings - 'startFolder' WHERE id = $1", [projectId]);
  await query('UPDATE team_projects SET folder = NULL WHERE team_id = $1', [projectId]);
  cache.delete(`${projectId}:r`); cache.delete(`${projectId}:w`);
}

// ── tokens (in memory only, about 1 hour; never logged, never sent out) ──
const cache = new Map<string, { token: string; exp: number }>();
const inflight = new Map<string, Promise<string>>();

/** Graph key for a user's own Microsoft 365 connector; the browse functions below accept it in place of a team id. */
export const userKey = (userId: string, connectorId: string) => `u:${userId}:${connectorId}`;

export async function teamGraphToken(projectId: string, write: boolean): Promise<string> {
  const key = `${projectId}:${write ? 'w' : 'r'}`;
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now() + 120_000) return hit.token;
  const running = inflight.get(key);
  if (running) return running;
  const p = (async () => {
    // personal link ('u:<userId>:<connectorId>', see userKey): the user's own Microsoft 365 connector instead of a team link
    const uk = /^u:([0-9a-f-]{36}):([0-9a-f-]{36})$/i.exec(projectId);
    if (uk) {
      const c = await query<{ credentials_enc: string | null; config: Record<string, unknown> }>(
        "SELECT credentials_enc, config FROM connectors WHERE id = $2 AND user_id = $1 AND type = 'm365' AND is_active", [uk[1], uk[2]]);
      if (!c.rows[0]?.credentials_enc) throw new Error('Geen actieve Microsoft 365-koppeling');
      const tok = await (await import('./m365')).graphAccessToken(uk[1], String(c.rows[0].config.tenantId), c.rows[0].credentials_enc, write ? 'write' : 'read');
      cache.set(key, { token: tok, exp: Date.now() + 50 * 60_000 });
      return tok;
    }
    const r = await query<{ credentials_enc: string | null; config: Record<string, unknown> }>(
      "SELECT credentials_enc, config FROM team_sources WHERE project_id = $1 AND kind = 'm365'", [projectId]);
    const row = r.rows[0];
    if (!row?.credentials_enc) throw new Error('Dit team heeft geen Microsoft 365-koppeling');
    const { refresh_token } = JSON.parse(decrypt(row.credentials_enc)) as { refresh_token?: string };
    if (!refresh_token) throw new Error('Koppeling is beschadigd, koppel opnieuw');
    const t = await form(`${loginBase()}/${String(row.config.tenantId)}/oauth2/v2.0/token`, {
      grant_type: 'refresh_token', client_id: (await import('./m365')).M365_CLIENT_ID, refresh_token, scope: write ? SCOPE_WRITE : SCOPE_READ,
    });
    if (!t.access_token) {
      throw new Error('Microsoft 365-login van het team is verlopen: een beheerder moet opnieuw koppelen');
    }
    if (t.refresh_token && t.refresh_token !== refresh_token) {
      await query("UPDATE team_sources SET credentials_enc = $2 WHERE project_id = $1 AND kind = 'm365'", [projectId, encrypt(JSON.stringify({ refresh_token: t.refresh_token }))]);
    }
    const exp = Date.now() + Math.max(300, Number(t.expires_in ?? 3600)) * 1000;
    cache.set(key, { token: String(t.access_token), exp });
    return String(t.access_token);
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export interface GraphReply { status: number; body: Buffer; contentType: string }
export async function graphCall(projectId: string, method: string, pathOrUrl: string, o: { write?: boolean; body?: Buffer | string; headers?: Record<string, string> } = {}): Promise<GraphReply> {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${graphBase()}/v1.0${pathOrUrl}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await teamGraphToken(projectId, !!o.write);
    const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}`, ...(o.headers ?? {}) }, body: o.body as BodyInit | undefined, redirect: 'follow', signal: AbortSignal.timeout(120_000) });
    if (res.status === 401 && attempt === 0) { cache.delete(`${projectId}:${o.write ? 'w' : 'r'}`); continue; }
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'application/json' };
  }
  throw new Error('Microsoft 365 weigerde het token');
}

async function graphJson<T>(projectId: string, path: string): Promise<T> {
  const r = await graphCall(projectId, 'GET', path);
  if (r.status >= 400) throw new GraphError(r.status, graphMessage(r.body));
  return JSON.parse(r.body.toString('utf8')) as T;
}
export class GraphError extends Error { constructor(public status: number, msg: string) { super(msg); } }
function graphMessage(b: Buffer): string {
  try { const j = JSON.parse(b.toString('utf8')) as { error?: { message?: string } }; return String(j.error?.message ?? 'Microsoft 365 gaf een fout').slice(0, 300); } catch { return 'Microsoft 365 gaf een fout'; }
}

// ── ids: only what Graph itself produces ──
export const okId = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 300 && /^[A-Za-z0-9!_,.\-$]+$/.test(s);

export interface FileItem {
  id: string; driveId: string; name: string; folder: boolean; size: number; mime: string | null; modified: string | null; modifiedBy: string | null;
  webUrl: string | null; childCount: number | null; parentId: string | null; eTag: string | null;
}
interface RawItem {
  id: string; name: string; size?: number; webUrl?: string; lastModifiedDateTime?: string; eTag?: string;
  folder?: { childCount?: number }; file?: { mimeType?: string };
  lastModifiedBy?: { user?: { displayName?: string } }; parentReference?: { driveId?: string; id?: string; path?: string };
}
const toItem = (x: RawItem, driveId: string): FileItem => ({
  id: x.id, driveId: x.parentReference?.driveId ?? driveId, name: x.name, folder: !!x.folder, size: x.size ?? 0, mime: x.file?.mimeType ?? null,
  modified: x.lastModifiedDateTime ?? null, modifiedBy: x.lastModifiedBy?.user?.displayName ?? null, webUrl: x.webUrl ?? null,
  childCount: x.folder?.childCount ?? null, parentId: x.parentReference?.id ?? null, eTag: x.eTag ?? null,
});
const SELECT = '$select=id,name,size,folder,file,lastModifiedDateTime,lastModifiedBy,webUrl,parentReference,eTag';

async function pages(projectId: string, first: string, max = 5): Promise<RawItem[]> {
  const out: RawItem[] = [];
  let next: string | undefined = first;
  for (let i = 0; next && i < max; i++) {
    const r: { value?: RawItem[]; '@odata.nextLink'?: string } = await (async () => {
      const g = await graphCall(projectId, 'GET', next!);
      if (g.status >= 400) throw new GraphError(g.status, graphMessage(g.body));
      return JSON.parse(g.body.toString('utf8'));
    })();
    out.push(...(r.value ?? []));
    next = r['@odata.nextLink'];
  }
  return out;
}

export async function listSites(projectId: string, q: string) {
  const items = await pages(projectId, `/sites?search=${encodeURIComponent(q.trim() || '*')}&$top=50`, 1) as unknown as Array<{ id: string; displayName?: string; name?: string; webUrl?: string }>;
  return items.map((s) => ({ id: s.id, name: s.displayName || s.name || s.id, webUrl: s.webUrl ?? null }));
}
export async function listDrives(projectId: string, siteId: string) {
  const j = await graphJson<{ value: Array<{ id: string; name: string; driveType?: string; webUrl?: string }> }>(projectId, `/sites/${encodeURIComponent(siteId)}/drives?$select=id,name,driveType,webUrl`);
  return j.value.map((d) => ({ id: d.id, name: d.name, type: d.driveType ?? null, webUrl: d.webUrl ?? null }));
}
const sortItems = (a: FileItem, b: FileItem) => (a.folder === b.folder ? a.name.localeCompare(b.name, 'nl', { numeric: true }) : a.folder ? -1 : 1);

export async function listChildren(projectId: string, driveId: string, itemId: string | null) {
  const base = itemId ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}` : `/drives/${encodeURIComponent(driveId)}/root`;
  const raw = await pages(projectId, `${base}/children?$top=200&${SELECT}`);
  return raw.map((x) => toItem(x, driveId)).sort(sortItems);
}
export async function searchItems(projectId: string, driveId: string, itemId: string | null, q: string, keep?: (x: { name: string; parentPath: string }) => boolean) {
  const term = q.replace(/'/g, "''").slice(0, 120);
  const base = itemId ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}` : `/drives/${encodeURIComponent(driveId)}/root`;
  const raw = (await pages(projectId, `${base}/search(q='${encodeURIComponent(term)}')?$top=50&${SELECT}`, 1))
    .filter((x) => !keep || keep({ name: x.name, parentPath: String(x.parentReference?.path ?? '').replace(/^.*root:/, '') }));
  return raw.map((x) => toItem(x, driveId)).sort(sortItems);
}
export async function itemMeta(projectId: string, driveId: string, itemId: string): Promise<FileItem & { path: string }> {
  const x = await graphJson<RawItem & { parentReference?: { path?: string } }>(projectId, `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}?${SELECT},parentReference`);
  const p = String(x.parentReference?.path ?? '').replace(/^.*root:/, '');
  return { ...toItem(x, driveId), path: (p + '/' + x.name).replace(/^\/+/, '') };
}
/** Breadcrumb: the folders from the library root down to this item (itemId null = library root), with ids (walks up through the parents; at most 16 levels), plus the SharePoint site of the library when Graph tells it. */
export async function itemTrail(projectId: string, driveId: string, itemId: string | null, withSite = false): Promise<{ driveName: string; site: { id: string; name: string; webUrl: string | null } | null; trail: Array<{ id: string; name: string }>; parentId: string | null }> {
  type Up = { id: string; name: string; root?: unknown; parentReference?: { id?: string } };
  const sel = '$select=id,name,root,parentReference';
  const d = encodeURIComponent(driveId);
  const drive = await graphJson<{ name?: string }>(projectId, `/drives/${d}?$select=name`).catch(() => ({ name: '' }));
  let cur = await graphJson<Up>(projectId, itemId ? `/drives/${d}/items/${encodeURIComponent(itemId)}?${sel}` : `/drives/${d}/root?${sel}`);
  const first = cur;
  const trail: Array<{ id: string; name: string }> = [];
  for (let i = 0; i < 16 && cur && !cur.root; i++) {
    trail.unshift({ id: cur.id, name: cur.name });
    if (!cur.parentReference?.id) break;
    cur = await graphJson<Up>(projectId, `/drives/${d}/items/${encodeURIComponent(cur.parentReference.id)}?${sel}`);
  }
  // site of the library (personal OneDrive has none): composite id host,siteId,webId as /sites/{id} wants it
  let site: { id: string; name: string; webUrl: string | null } | null = null;
  if (withSite) try {
    const r = await graphJson<{ sharepointIds?: { siteId?: string; webId?: string; siteUrl?: string } }>(projectId, `/drives/${d}/root?$select=id,sharepointIds`);
    const sp = r.sharepointIds;
    if (sp?.siteId && sp.webId && sp.siteUrl) {
      const id = `${new URL(sp.siteUrl).hostname},${sp.siteId},${sp.webId}`;
      const s = await graphJson<{ displayName?: string; name?: string; webUrl?: string }>(projectId, `/sites/${encodeURIComponent(id)}?$select=displayName,name,webUrl`);
      site = { id, name: s.displayName || s.name || id, webUrl: s.webUrl ?? null };
    }
  } catch { /* the breadcrumb then starts at the library */ }
  return { driveName: drive.name ?? '', site, trail, parentId: first.parentReference?.id && !cur?.root ? first.parentReference.id : null };
}
export async function downloadItem(projectId: string, driveId: string, itemId: string): Promise<GraphReply> {
  return graphCall(projectId, 'GET', `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`);
}

/** Short-lived pre-authorised download URL of a file (Graph answers /content with a 302). Nothing passes through or stays on this server. */
export async function downloadLink(projectId: string, driveId: string, itemId: string): Promise<string | null> {
  const token = await teamGraphToken(projectId, false);
  const res = await fetch(`${graphBase()}/v1.0/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  const loc = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && loc && /^https:\/\//i.test(loc)) return loc;
  if (res.status >= 400) throw new GraphError(res.status, 'Downloaden uit Microsoft 365 mislukt');
  return null;
}
/** Stream of a file (no buffering in memory, nothing on disk): for WOPI and as fallback when there is no download URL. */
export async function streamItem(projectId: string, driveId: string, itemId: string): Promise<Response> {
  const token = await teamGraphToken(projectId, false);
  const res = await fetch(`${graphBase()}/v1.0/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'follow' });
  if (res.status >= 400 || !res.body) { await res.body?.cancel().catch(() => {}); throw new GraphError(res.status >= 400 ? res.status : 502, 'Downloaden uit Microsoft 365 mislukt'); }
  return res;
}

const SIMPLE_MAX = 4 * 1024 * 1024;
const CHUNK = 12 * 327680; // multiple of 320 KiB, as Graph demands
/** New version of an existing file (PUT content; larger than 4 MB through an upload session). */
export async function uploadItem(projectId: string, driveId: string, itemId: string, data: Buffer, ifMatch?: string): Promise<FileItem> {
  const cond: Record<string, string> = ifMatch ? { 'If-Match': ifMatch } : {};
  const base = `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}`;
  if (data.length <= SIMPLE_MAX) {
    const r = await graphCall(projectId, 'PUT', `${base}/content`, { write: true, body: data, headers: { 'Content-Type': 'application/octet-stream', ...cond } });
    if (r.status >= 400) throw new GraphError(r.status, graphMessage(r.body));
    return toItem(JSON.parse(r.body.toString('utf8')) as RawItem, driveId);
  }
  const s = await graphCall(projectId, 'POST', `${base}/createUploadSession`, { write: true, body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }), headers: { 'Content-Type': 'application/json', ...cond } });
  if (s.status >= 400) throw new GraphError(s.status, graphMessage(s.body));
  const url = (JSON.parse(s.body.toString('utf8')) as { uploadUrl: string }).uploadUrl;
  let last: Buffer = Buffer.alloc(0);
  for (let off = 0; off < data.length; off += CHUNK) {
    const part = data.subarray(off, Math.min(off + CHUNK, data.length));
    // the upload URL is pre-authorised: no bearer token
    const res = await fetch(url, { method: 'PUT', headers: { 'Content-Length': String(part.length), 'Content-Range': `bytes ${off}-${off + part.length - 1}/${data.length}` }, body: new Uint8Array(part), signal: AbortSignal.timeout(120_000) });
    if (res.status >= 400) throw new GraphError(res.status, 'Uploaden naar Microsoft 365 mislukt');
    last = Buffer.from(await res.arrayBuffer());
  }
  return toItem(JSON.parse(last.toString('utf8')) as RawItem, driveId);
}

/** Folder of a channel (a simple link to one folder in a library). */
export interface ChannelFolder { driveId: string; itemId: string | null; name: string; siteName?: string }


// ── Teams v3: which part of the team's Microsoft 365 a chat may see ──
// A team has a start folder (projects.settings.startFolder): only where chats and the Files tab open, NOT a boundary. A team chat sees everything the
// linked account may see minus all project folders; a project chat minus the folders of the OTHER projects. Checked on folder paths.
export interface TeamFolder { driveId: string; itemId: string | null; name?: string; siteName?: string }
export interface FileScope {
  /** itemId null with a start folder set means: start in that folder */
  start(driveId: string, itemId: string | null): { driveId: string; itemId: string | null };
  allowPath(driveId: string, path: string): boolean;
  checkItem(driveId: string, itemId: string): Promise<void>;
  filterChildren(driveId: string, parentItemId: string | null, items: FileItem[]): Promise<FileItem[]>;
  keepSearch(driveId: string): (x: { name: string; parentPath: string }) => boolean;
}
const pathCache = new Map<string, { at: number; path: string }>();
async function folderPath(projectId: string, f: TeamFolder): Promise<string> {
  if (!f.itemId) return '';
  const k = `${projectId}:${f.driveId}:${f.itemId}`;
  const hit = pathCache.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit.path;
  const m = await itemMeta(projectId, f.driveId, f.itemId);
  pathCache.set(k, { at: Date.now(), path: m.path });
  if (pathCache.size > 500) pathCache.clear();
  return m.path;
}
const inside = (p: string, base: string) => base === '' || p === base || p.startsWith(base + '/');

export async function getStartFolder(projectId: string): Promise<TeamFolder | null> {
  const r = await query<{ f: TeamFolder | null }>("SELECT settings->'startFolder' AS f FROM projects WHERE id = $1", [projectId]);
  return r.rows[0]?.f ?? null;
}
export async function fileScope(projectId: string, tpId: string | null): Promise<FileScope> {
  const root = await getStartFolder(projectId);
  const others = (await query<{ folder: TeamFolder }>(
    'SELECT folder FROM team_projects WHERE team_id = $1 AND folder IS NOT NULL AND ($2::uuid IS NULL OR id <> $2::uuid)', [projectId, tpId])).rows.map((x) => x.folder).filter((f) => f.itemId);
  const forbid: Array<{ driveId: string; path: string }> = [];
  for (const f of others) { const p = await folderPath(projectId, f).catch(() => ''); if (p) forbid.push({ driveId: f.driveId, path: p }); }
  const allowPath = (driveId: string, path: string) => {
    return !forbid.some((f) => f.driveId === driveId && inside(path, f.path));
  };
  const parentPath = async (driveId: string, itemId: string | null) => (itemId ? (await itemMeta(projectId, driveId, itemId)).path : '');
  return {
    start: (driveId, itemId) => (root && !itemId ? { driveId: root.driveId, itemId: root.itemId } : { driveId, itemId }),
    allowPath,
    async checkItem(driveId, itemId) {
      if (!forbid.length) return;
      const m = await itemMeta(projectId, driveId, itemId);
      if (!allowPath(driveId, m.path)) throw new GraphError(403, 'Deze map hoort niet bij dit gesprek (team of project)');
    },
    async filterChildren(driveId, parentItemId, items) {
      if (!forbid.length) return items;
      const pp = await parentPath(driveId, parentItemId);
      if (!allowPath(driveId, pp)) throw new GraphError(403, 'Deze map hoort niet bij dit gesprek (team of project)');
      return items.filter((i) => allowPath(driveId, pp ? pp + '/' + i.name : i.name));
    },
    keepSearch: (driveId) => (x) => allowPath(driveId, x.parentPath ? x.parentPath + '/' + x.name : x.name),
  };
}

export type Conflict = 'fail' | 'replace';
/** Upload a new file into a folder (parentId null = library root) by name. 'fail' answers nameAlreadyExists instead of overwriting. Over 4 MB: upload session in chunks. */
export async function uploadNew(key: string, driveId: string, parentId: string | null, name: string, data: Buffer, conflict: Conflict, onProgress?: (sent: number) => void): Promise<FileItem> {
  const d = encodeURIComponent(driveId);
  const at = `${parentId ? `/drives/${d}/items/${encodeURIComponent(parentId)}` : `/drives/${d}/root`}:/${encodeURIComponent(name)}:`;
  const fail = (r: GraphReply) => {
    let code = ''; try { code = String((JSON.parse(r.body.toString('utf8')) as { error?: { code?: string } }).error?.code ?? ''); } catch { /* no json */ }
    return code === 'nameAlreadyExists' || (r.status === 409 && conflict === 'fail') ? new GraphError(409, 'EXISTS') : new GraphError(r.status, graphMessage(r.body));
  };
  if (data.length <= SIMPLE_MAX) {
    const r = await graphCall(key, 'PUT', `${at}/content?@microsoft.graph.conflictBehavior=${conflict}`, { write: true, body: data, headers: { 'Content-Type': 'application/octet-stream' } });
    if (r.status >= 400) throw fail(r);
    onProgress?.(data.length);
    return toItem(JSON.parse(r.body.toString('utf8')) as RawItem, driveId);
  }
  const s = await graphCall(key, 'POST', `${at}/createUploadSession`, { write: true, body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': conflict } }), headers: { 'Content-Type': 'application/json' } });
  if (s.status >= 400) throw fail(s);
  const url = (JSON.parse(s.body.toString('utf8')) as { uploadUrl: string }).uploadUrl;
  let last: Buffer = Buffer.alloc(0);
  for (let off = 0; off < data.length; off += CHUNK) {
    const part = data.subarray(off, Math.min(off + CHUNK, data.length));
    // the upload URL is pre-authorised: no bearer token
    const res = await fetch(url, { method: 'PUT', headers: { 'Content-Length': String(part.length), 'Content-Range': `bytes ${off}-${off + part.length - 1}/${data.length}` }, body: new Uint8Array(part), signal: AbortSignal.timeout(120_000) });
    if (res.status >= 400) { await fetch(url, { method: 'DELETE' }).catch(() => {}); throw new GraphError(res.status, 'Uploaden naar Microsoft 365 mislukt'); }
    last = Buffer.from(await res.arrayBuffer());
    onProgress?.(off + part.length);
  }
  return toItem(JSON.parse(last.toString('utf8')) as RawItem, driveId);
}
