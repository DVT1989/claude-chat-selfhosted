import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { query } from '../db';
import { requireAuth, auditLog } from '../middleware/auth';
import { encrypt, decrypt } from '../services/crypto';
import { AppError } from '../middleware/errorHandler';
import { testConnector } from '../services/connectors';
import { userForMemoryToken } from '../services/memory';

export const connectorsRouter = Router();

const CONNECTOR_TYPES = ['git', 'github', 'ssh', 'sftp', 'ftp', 'smb', 'python', 'sudo', 'focustrack', 'google-search-console', 'ninjaone', 'gripp', 'icloud', 'gmail', 'imap', 'outlook', 'agenthub', 'm365app', 'api', 'gdap'] as const;
type ConnectorType = (typeof CONNECTOR_TYPES)[number];

// ── Own connectors from a normal chat (loopback + memory token). Database work only: no secrets in or out ──
const claudeConn = Router();
claudeConn.use(async (req: Request, _res: Response, next) => {
  try {
    const addr = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new AppError(403, 'Alleen lokaal bereikbaar');
    const userId = await userForMemoryToken(String(req.headers['x-memory-token'] ?? ''));
    if (!userId) throw new AppError(401, 'Token ongeldig of verlopen');
    (req as Request & { claudeUser?: string }).claudeUser = userId;
    next();
  } catch (err) { next(err); }
});
const HOST = z.string().trim().regex(/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/, 'Ongeldige hostnaam of IP-adres');
const PORT = z.number().int().min(1).max(65535);
const RDIR = z.string().trim().max(200).regex(/^[A-Za-z0-9_./~-]*$/, 'Ongeldige map');
/** Per type the only config keys this route may set (host, port, remote folder, share). Everything else gives 400. */
const MINE_CONFIG: Partial<Record<ConnectorType, z.ZodType<Record<string, unknown>>>> = {
  ssh: z.object({ host: HOST, port: PORT }).partial().strict(),
  sftp: z.object({ host: HOST, port: PORT, dir: RDIR }).partial().strict(),
  ftp: z.object({ host: HOST, port: PORT, dir: RDIR }).partial().strict(),
  smb: z.object({ host: HOST, share: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9_.$-]+$/, 'Ongeldige share') }).partial().strict(),
};
const MINE_CONN_NAME = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f`]+$/, 'Geen regeleinden, stuurtekens of backticks');
const minePatch = z.object({ name: MINE_CONN_NAME, config: z.record(z.string(), z.unknown()), is_active: z.boolean() }).partial().strict()
  .refine((b) => Object.keys(b).length > 0, 'Geef minstens een veld mee');
interface MineConn { id: string; name: string; type: ConnectorType; config: Record<string, unknown>; is_active: boolean; test_status: string | null }
/** Only the allowlisted config keys leave the API (never credentials, credentials_enc or other config). */
const mineOut = (r: MineConn) => {
  const keys = Object.keys((MINE_CONFIG[r.type] as z.ZodObject<z.ZodRawShape> | undefined)?.shape ?? {});
  return { id: r.id, name: r.name, type: r.type, is_active: r.is_active, test_status: r.test_status, config: Object.fromEntries(keys.filter((k) => k in (r.config ?? {})).map((k) => [k, r.config[k]])) };
};
const MINE_SQL = 'SELECT id, name, type, config, is_active, test_status FROM connectors WHERE user_id = $1';
claudeConn.get('/mine', async (req, res, next) => {
  try {
    const r = await query<MineConn>(`${MINE_SQL} ORDER BY created_at`, [(req as Request & { claudeUser?: string }).claudeUser]);
    res.json({ connectors: r.rows.map(mineOut), editable_config: Object.fromEntries(Object.entries(MINE_CONFIG).map(([t, z2]) => [t, Object.keys((z2 as z.ZodObject<z.ZodRawShape>).shape)])) });
  } catch (err) { next(err); }
});
claudeConn.patch('/mine/:id', async (req, res, next) => {
  try {
    const userId = (req as Request & { claudeUser?: string }).claudeUser!, id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(404, 'Koppeling niet gevonden');
    const b = minePatch.parse(req.body);
    const cur = (await query<MineConn>(`${MINE_SQL} AND id = $2`, [userId, id])).rows[0];
    if (!cur) throw new AppError(404, 'Koppeling niet gevonden');
    let cfg: Record<string, unknown> | undefined;
    if (b.config !== undefined) {
      const schema = MINE_CONFIG[cur.type];
      if (!schema) throw new AppError(400, `Config van type ${cur.type} is hier niet aan te passen`);
      cfg = schema.parse(b.config);
    }
    const before = mineOut(cur);
    await query(
      `UPDATE connectors SET name = COALESCE($3, name), is_active = COALESCE($4, is_active), config = config || COALESCE($5::jsonb, '{}'::jsonb), updated_at = now()
       WHERE id = $1 AND user_id = $2`,
      [id, userId, b.name ?? null, b.is_active ?? null, cfg ? JSON.stringify(cfg) : null]);
    const after = mineOut((await query<MineConn>(`${MINE_SQL} AND id = $2`, [userId, id])).rows[0]);
    await auditLog(userId, 'connector.update', 'connector', id, '', { via: 'chat', type: cur.type, before, after });
    res.json({ connector: after, before });
  } catch (err) { next(err); }
});
connectorsRouter.use('/claude', claudeConn);

// ── All routes below require authentication ──────────────────────────────────
connectorsRouter.use(requireAuth);

// List connectors
connectorsRouter.get('/', async (req: Request, res: Response, next) => {
  try {
    const result = await query<{
      id: string; name: string; type: ConnectorType; config: Record<string, unknown>;
      is_active: boolean; test_status: string | null; test_message: string | null;
      last_tested_at: string | null; created_at: string;
    }>(
      `SELECT id, name, type, config, notes, is_active, test_status, test_message, last_tested_at, created_at
       FROM connectors WHERE user_id = $1 ORDER BY created_at ASC`,
      [req.user!.userId],
    );
    res.json({ connectors: result.rows });
  } catch (err) {
    next(err);
  }
});

/** config.agent_ids: only own agents of this user (empty = every agent, as before). */
async function cleanConfig(userId: string, config: Record<string, unknown> | undefined): Promise<Record<string, unknown> | undefined> {
  if (!config || !('agent_ids' in config)) return config;
  const ids = Array.isArray(config.agent_ids) ? [...new Set((config.agent_ids as unknown[]).map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)))] : [];
  const own = ids.length ? (await query<{ id: string }>('SELECT id::text AS id FROM agents WHERE user_id = $1 AND id::text = ANY($2::text[])', [userId, ids])).rows.map((r) => r.id) : [];
  return { ...config, agent_ids: own };
}

const connectorSchema = z.object({
  name: z.string().min(1).max(255),
  type: z.enum(CONNECTOR_TYPES),
  config: z.record(z.string(), z.unknown()).optional(),
  credentials: z.record(z.string(), z.unknown()).optional(),
  notes: z.string().max(4000).optional(),
});

// Create connector
connectorsRouter.post('/', async (req: Request, res: Response, next) => {
  try {
    const body = connectorSchema.parse(req.body);
    if (body.type === 'google-search-console') throw new AppError(400, 'Deze koppeling maak je met Inloggen met Google');
    if (body.type === 'gdap') throw new AppError(400, 'GDAP koppel je met Inloggen (Instellingen > Koppelingen)');
    if (body.type === 'outlook') throw new AppError(400, 'Outlook.com koppel je met Inloggen met Microsoft (Instellingen > E-mail)');

    body.config = await cleanConfig(req.user!.userId, body.config);
    if (body.type === 'api') {
      const { normalizeApiConfig, UNIFI_NOTES, SNIPEIT_NOTES } = await import('../services/apiConn');
      body.config = normalizeApiConfig(body.config ?? {});
      if (!body.notes?.trim() && body.config.preset === 'unifi') body.notes = UNIFI_NOTES;
      if (!body.notes?.trim() && body.config.preset === 'snipeit') body.notes = SNIPEIT_NOTES;
    }
    const credEnc = body.credentials
      ? encrypt(JSON.stringify(body.credentials))
      : null;

    const result = await query<{ id: string; name: string; type: string; created_at: string }>(
      `INSERT INTO connectors (user_id, name, type, credentials_enc, config, notes)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, name, type, created_at`,
      [req.user!.userId, body.name, body.type, credEnc, JSON.stringify(body.config ?? {}), body.notes?.trim() || null],
    );
    await auditLog(req.user!.userId, 'connector.create', 'connector', result.rows[0].id, req.ip ?? '', { type: body.type, name: body.name });
    res.status(201).json({ connector: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

// Get single connector
connectorsRouter.get('/:id', async (req: Request, res: Response, next) => {
  try {
    const result = await query(
      `SELECT id, name, type, config, notes, is_active, test_status, test_message, last_tested_at, created_at
       FROM connectors WHERE id = $1 AND user_id = $2`,
      [String(req.params.id), req.user!.userId],
    );
    if (!result.rows[0]) throw new AppError(404, 'Connector not found');
    res.json({ connector: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

// Update connector
connectorsRouter.put('/:id', async (req: Request, res: Response, next) => {
  try {
    const schema = z.object({
      name: z.string().min(1).max(255).optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      credentials: z.record(z.string(), z.unknown()).optional(),
      isActive: z.boolean().optional(),
      notes: z.string().max(4000).optional(),
    });
    const body = schema.parse(req.body);
    const { id } = req.params as Record<string, string>;

    const owned = await query<{ id: string; type: string; name: string }>('SELECT id, type, name FROM connectors WHERE id = $1 AND user_id = $2', [id, req.user!.userId]);
    if (!owned.rows[0]) throw new AppError(404, 'Connector not found');

    const updates: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (body.name !== undefined) { updates.push(`name = $${idx++}`); values.push(body.name); }
    body.config = await cleanConfig(req.user!.userId, body.config);
    if (owned.rows[0].type === 'api' && body.config !== undefined) body.config = (await import('../services/apiConn')).normalizeApiConfig(body.config);
    if (body.notes !== undefined && owned.rows[0].type === 'api') { updates.push(`notes = $${idx++}`); values.push(body.notes.trim() || null); }
    if (body.config !== undefined) { updates.push(`config = $${idx++}`); values.push(JSON.stringify(body.config)); }
    if (body.credentials !== undefined) {
      updates.push(`credentials_enc = $${idx++}`);
      values.push(encrypt(JSON.stringify(body.credentials)));
    }
    if (body.isActive !== undefined) { updates.push(`is_active = $${idx++}`); values.push(body.isActive); }

    if (updates.length > 0) {
      values.push(id);
      await query(`UPDATE connectors SET ${updates.join(', ')} WHERE id = $${idx}`, values);
    }
    await auditLog(req.user!.userId, 'connector.update', 'connector', id, req.ip ?? '', { id, type: owned.rows[0].type, name: body.name ?? owned.rows[0].name });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Delete connector
connectorsRouter.delete('/:id', async (req: Request, res: Response, next) => {
  try {
    const result = await query(
      'DELETE FROM connectors WHERE id = $1 AND user_id = $2',
      [String(req.params.id), req.user!.userId],
    );
    if (result.rowCount === 0) throw new AppError(404, 'Connector not found');
    await auditLog(req.user!.userId, 'connector.delete', 'connector', String(req.params.id), req.ip ?? '', { id: String(req.params.id) });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Test connector
connectorsRouter.post('/:id/test', async (req: Request, res: Response, next) => {
  try {
    const { id } = req.params as Record<string, string>;
    const result = await query<{
      type: ConnectorType; config: Record<string, unknown>; credentials_enc: string | null;
    }>(
      'SELECT type, config, credentials_enc FROM connectors WHERE id = $1 AND user_id = $2',
      [id, req.user!.userId],
    );

    if (!result.rows[0]) throw new AppError(404, 'Connector not found');
    const { type, config: connConfig, credentials_enc } = result.rows[0];
    let credentials: Record<string, unknown> = {};

    if (credentials_enc) {
      credentials = JSON.parse(decrypt(credentials_enc));
    }

    const testResult = (type as string) === 'm365' ? await testM365Tenant(req.user!.userId, connConfig, credentials_enc) : type === 'gdap' ? await (await import('../services/gdap')).testGdap(id) : await testConnector(type, connConfig, credentials);

    await query(
      `UPDATE connectors SET test_status = $1, test_message = $2, last_tested_at = NOW() WHERE id = $3`,
      [testResult.ok ? 'ok' : 'error', testResult.message, id],
    );

    await auditLog(req.user!.userId, 'connector.test', 'connector', id, req.ip ?? '', { id, type, ok: testResult.ok });
    res.json(testResult);
  } catch (err) {
    next(err);
  }
});


// m365: the tenant's refresh token must still yield a Graph token that can read /organization
async function testM365Tenant(userId: string, config: Record<string, unknown>, credentialsEnc: string | null): Promise<{ ok: boolean; message: string }> {
  try {
    const tenantId = String(config.tenantId ?? '');
    if (!tenantId || !credentialsEnc) return { ok: false, message: 'Tenant niet gekoppeld: koppel opnieuw onder Instellingen > Microsoft 365' };
    const m = await import('../services/m365');
    const token = await m.graphAccessToken(userId, tenantId, credentialsEnc, 'read');
    const r = await fetch(`${m.graphBase()}/v1.0/organization?$select=displayName`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return { ok: false, message: `Microsoft Graph gaf HTTP ${r.status}` };
    const j = (await r.json()) as { value?: { displayName?: string }[] };
    return { ok: true, message: `Verbonden met ${j.value?.[0]?.displayName ?? 'de tenant'}` };
  } catch (e) { return { ok: false, message: (e as Error).message }; }
}
