/**
 * Noodherstel via de federatiekoppeling.
 *
 * Bij het koppelen wisselen beide installaties via het (met de federatiesleutel) geauthenticeerde kanaal een eigen noodsleutel
 * (32 bytes, los van de sync-sleutel) plus hun watchdog-URL en HOST_LABEL uit. Beide kanten schrijven dat naar
 * <PROJECT_DIR>/.peerlink/peers.json; de watchdog leest dat bestand zonder backend of postgres (ops/peers.js).
 *
 * Sleutelrollen (per koppeling, per kant):
 *   in_key  = onze eigen sleutel: de andere kant ondertekent er zijn verzoeken aan onze watchdog mee
 *   out_key = de sleutel van de andere kant: wij ondertekenen er onze verzoeken aan zijn watchdog mee
 * Initiatiefnemer = de kant met een federatiepeer (heeft de federatiesleutel van de ander); de andere kant hoort bij de sleutel (key_id).
 * Alleen een sleutel met schrijfrechten (readwrite) opent het kanaal: het geeft herstelrechten.
 * Alleen vaste watchdog-acties; geen vrije exec en geen database terugzetten.
 */
import { createHmac, randomBytes } from 'crypto';
import { mkdirSync, writeFileSync, renameSync, chmodSync } from 'fs';
import { join } from 'path';
import { query } from '../db';
import { config } from '../config';
import { encrypt, decrypt } from './crypto';
import { AppError } from '../middleware/errorHandler';
import { getPeer, peerJson, type Peer } from './federation';

export const EMERGENCY_ACTIONS = ['status', 'diagnose', 'logs', 'restart', 'rollback', 'doctor-fix', 'cleanup'] as const;
const KEY_RE = /^[0-9a-f]{64}$/;
const LINK_DIR = join(config.projectDir, '.peerlink');
const LINK_FILE = join(LINK_DIR, 'peers.json');

interface Row {
  id: string; peer_id: string | null; key_id: string | null; install_id: string | null; label: string | null; url: string | null;
  in_key_enc: string | null; out_key_enc: string | null; enabled: boolean; status: string; status_message: string | null;
  checked_at: string | null; remote_state: string | null; created_at: string; linked_at: string | null;
}

export async function ensureEmergencySchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS federation_emergency (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      peer_id UUID UNIQUE REFERENCES federation_peers(id) ON DELETE CASCADE,
      key_id UUID UNIQUE REFERENCES federation_keys(id) ON DELETE CASCADE,
      install_id TEXT,
      label TEXT,
      url TEXT,
      in_key_enc TEXT,
      out_key_enc TEXT,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      status TEXT NOT NULL DEFAULT 'new',
      status_message TEXT,
      checked_at TIMESTAMPTZ,
      remote_state TEXT,
      linked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK (peer_id IS NOT NULL OR key_id IS NOT NULL))`);
  // standaard aan bij elke koppeling, ook bestaande
  await query(`INSERT INTO federation_emergency (peer_id) SELECT id FROM federation_peers ON CONFLICT DO NOTHING`);
  await writePeerlink();
}

// ── bestand voor de watchdog ──────────────────────────────────

export function selfLink(): { label: string; url: string } | null {
  const url = config.appUrl.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(url) || /localhost|127\.0\.0\.1/.test(url)) return null;
  return { label: config.hostLabel, url: `${url}/watchdog` };
}

export async function writePeerlink(): Promise<void> {
  const rows = (await query<Row>(`SELECT * FROM federation_emergency WHERE enabled AND in_key_enc IS NOT NULL AND out_key_enc IS NOT NULL AND label IS NOT NULL AND url IS NOT NULL ORDER BY created_at`)).rows;
  const peers = rows.map((r) => ({ name: r.label, url: r.url, inKey: decrypt(r.in_key_enc!), outKey: decrypt(r.out_key_enc!), since: r.linked_at }));
  try {
    mkdirSync(LINK_DIR, { recursive: true, mode: 0o700 });
    chmodSync(LINK_DIR, 0o700);
    const tmp = `${LINK_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, updated: new Date().toISOString(), self: selfLink(), peers }), { mode: 0o600 });
    renameSync(tmp, LINK_FILE);
  } catch (e) { console.error('[noodherstel] peers.json schrijven mislukt:', (e as Error).message); throw new AppError(500, 'Noodkanaal-bestand kon niet worden geschreven'); }
}

// ── handtekening naar een andere watchdog (zelfde formaat als ops/peers.js) ──

export function signPeer(key: string, from: string, ts: string, nonce: string, body: string): string {
  return createHmac('sha256', key).update([from, ts, nonce, 'POST /watchdog/peer', body].join('\n')).digest('hex');
}
async function callWatchdog(url: string, key: string, action: string, args: Record<string, unknown> = {}): Promise<{ code: number; body: Record<string, any> }> {
  const from = config.hostLabel, raw = JSON.stringify({ action, args }), ts = String(Date.now()), nonce = randomBytes(16).toString('hex');
  try {
    const r = await fetch(`${url.replace(/\/+$/, '')}/peer`, {
      method: 'POST', signal: AbortSignal.timeout(20_000), body: raw,
      headers: { 'Content-Type': 'application/json', 'X-WD-From': from, 'X-WD-Time': ts, 'X-WD-Nonce': nonce, 'X-WD-Sig': signPeer(key, from, ts, nonce, raw) },
    });
    const t = await r.text(); let b: Record<string, any>;
    try { b = JSON.parse(t); } catch { b = { error: `onverwacht antwoord (${r.status})` }; }
    return { code: r.status, body: b };
  } catch (e) { return { code: 504, body: { error: `niet bereikbaar: ${String((e as any)?.cause?.code ?? (e as Error).message).slice(0, 120)}` } }; }
}

// ── antwoordkant (aangeroepen met een federatiesleutel, routes/federation.ts) ──

export async function receiveLink(fedKeyId: string, installId: string | undefined, b: { label: string; url: string; key: string }): Promise<{ label: string; url: string; key: string }> {
  const me = selfLink();
  if (!me) throw new AppError(409, 'APP_URL van deze installatie is geen publiek adres; noodkanaal niet mogelijk');
  if (!KEY_RE.test(b.key)) throw new AppError(400, 'Noodsleutel moet 32 bytes (64 hex) zijn');
  if (!/^https?:\/\/[^\s]+$/.test(b.url) || b.label.length > 60 || !b.label.trim()) throw new AppError(400, 'Ongeldige watchdog-URL of label');
  if (b.label.trim().toLowerCase() === me.label.toLowerCase()) throw new AppError(409, `Beide installaties hebben HOST_LABEL "${me.label}"; geef ze een eigen label`);
  const cur = (await query<Row>('SELECT * FROM federation_emergency WHERE key_id = $1', [fedKeyId])).rows[0];
  if (cur && !cur.enabled) throw new AppError(403, 'Noodherstel staat aan deze kant uit');
  const mine = randomBytes(32).toString('hex');
  await query(
    `INSERT INTO federation_emergency (key_id, install_id, label, url, in_key_enc, out_key_enc, enabled, status, linked_at, status_message)
     VALUES ($1,$2,$3,$4,$5,$6,TRUE,'ok',now(),NULL)
     ON CONFLICT (key_id) DO UPDATE SET install_id = $2, label = $3, url = $4, in_key_enc = $5, out_key_enc = $6, status = 'ok', status_message = NULL, linked_at = now()`,
    [fedKeyId, installId ?? null, b.label.trim(), b.url.trim().replace(/\/+$/, ''), encrypt(mine), encrypt(b.key)]);
  await writePeerlink();
  return { ...me, key: mine };
}
export async function linkState(fedKeyId: string): Promise<{ enabled: boolean; linked: boolean }> {
  const r = (await query<Row>('SELECT * FROM federation_emergency WHERE key_id = $1', [fedKeyId])).rows[0];
  return { enabled: r ? r.enabled : true, linked: !!(r && r.enabled && r.in_key_enc) };
}
async function clearKeys(where: 'peer_id' | 'key_id', id: string): Promise<void> {
  await query(`UPDATE federation_emergency SET in_key_enc = NULL, out_key_enc = NULL, linked_at = NULL WHERE ${where} = $1`, [id]);
}
export async function dropByKey(fedKeyId: string): Promise<void> {
  await query('DELETE FROM federation_emergency WHERE key_id = $1', [fedKeyId]);
  await writePeerlink();
}
export async function releaseLink(fedKeyId: string): Promise<void> { await clearKeys('key_id', fedKeyId); await writePeerlink(); }

// ── initiatiefkant ────────────────────────────────────────────

async function rowForPeer(peerId: string): Promise<Row> {
  await query('INSERT INTO federation_emergency (peer_id) VALUES ($1) ON CONFLICT DO NOTHING', [peerId]);
  return (await query<Row>('SELECT * FROM federation_emergency WHERE peer_id = $1', [peerId])).rows[0];
}
async function setStatus(id: string, status: string, message: string | null, remote?: string | null): Promise<void> {
  await query('UPDATE federation_emergency SET status = $2, status_message = $3, checked_at = now(), remote_state = COALESCE($4, remote_state) WHERE id = $1', [id, status, message?.slice(0, 300) ?? null, remote ?? null]);
}

/** wisselt sleutels uit met de andere kant (via de federatiesleutel) en schrijft het bestand */
async function exchange(p: Peer, row: Row): Promise<void> {
  const me = selfLink();
  if (!me) throw new Error('APP_URL van deze installatie is geen publiek adres');
  const mine = randomBytes(32).toString('hex');
  const r = await peerJson<{ label: string; url: string; key: string }>(p, '/emergency/link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: me.label, url: me.url, key: mine }) });
  if (!KEY_RE.test(r.key) || !r.label || !/^https?:\/\//.test(r.url)) throw new Error('Ongeldig antwoord van de andere kant');
  if (r.label.toLowerCase() === me.label.toLowerCase()) throw new Error(`Beide installaties hebben HOST_LABEL "${me.label}"`);
  await query(`UPDATE federation_emergency SET label = $2, url = $3, in_key_enc = $4, out_key_enc = $5, install_id = $6, linked_at = now() WHERE id = $1`,
    [row.id, r.label.trim(), r.url.trim().replace(/\/+$/, ''), encrypt(mine), encrypt(r.key), p.remote_install_id]);
  await writePeerlink();
}

/** controleert en herstelt het kanaal van een federatiepeer: staat de andere kant uit of is de sleutel weg, dan trekken we de onze in */
export async function checkPeer(peerId: string): Promise<Row> {
  const p = await getPeer(peerId);
  const row = await rowForPeer(peerId);
  if (!row.enabled) {
    if (row.in_key_enc) { await releaseOther(p); await clearKeys('peer_id', peerId); await writePeerlink(); }
    await setStatus(row.id, 'off', null);
    return (await query<Row>('SELECT * FROM federation_emergency WHERE id = $1', [row.id])).rows[0];
  }
  try {
    const st = await peerJson<{ enabled: boolean; linked: boolean }>(p, '/emergency');
    if (!st.enabled) {
      if (row.in_key_enc) { await clearKeys('peer_id', peerId); await writePeerlink(); }
      await setStatus(row.id, 'remote-off', 'Noodherstel staat aan de andere kant uit');
    } else {
      let cur = (await query<Row>('SELECT * FROM federation_emergency WHERE id = $1', [row.id])).rows[0];
      if (!cur.in_key_enc || !st.linked) { await exchange(p, cur); cur = (await query<Row>('SELECT * FROM federation_emergency WHERE id = $1', [row.id])).rows[0]; }
      let res = await callWatchdog(cur.url!, decrypt(cur.out_key_enc!), 'status');
      if (res.code === 401 || res.code === 400) { // sleutel loopt niet synchroon (bv. antwoord verloren): opnieuw wisselen
        await exchange(p, cur); cur = (await query<Row>('SELECT * FROM federation_emergency WHERE id = $1', [row.id])).rows[0];
        res = await callWatchdog(cur.url!, decrypt(cur.out_key_enc!), 'status');
      }
      if (res.code === 200) await setStatus(row.id, 'ok', null, String(res.body.overall ?? 'unknown'));
      else await setStatus(row.id, 'error', `${res.code} ${res.body.error ?? ''}`.trim());
    }
  } catch (e) {
    const m = (e as Error).message;
    // 403/409 van de andere kant: geen kanaal mogelijk (alleen-lezen sleutel, label, APP_URL)
    if (/alleen lezen/.test(m)) await setStatus(row.id, 'readonly', 'De federatiesleutel is alleen-lezen; het noodkanaal vraagt een sleutel met schrijfrechten');
    else if (/^404 \(\/emergency/.test(m)) await setStatus(row.id, 'unsupported', 'De andere installatie ondersteunt noodherstel nog niet (werk die bij)');
    else await setStatus(row.id, 'error', m);
  }
  return (await query<Row>('SELECT * FROM federation_emergency WHERE id = $1', [row.id])).rows[0];
}
async function releaseOther(p: Peer): Promise<void> {
  try { await peerJson(p, '/emergency', { method: 'DELETE' }); } catch { /* andere kant onbereikbaar: onze sleutel is al weg, zijn acceptatie hangt aan zijn eigen sleutel */ }
}

/** koppeling verwijderen: eerst de andere kant laten intrekken, daarna lokaal (de rij verdwijnt via ON DELETE CASCADE) */
export async function beforeDeletePeer(peerId: string): Promise<void> {
  const p = await getPeer(peerId);
  await releaseOther(p);
}
export async function afterDeletePeer(): Promise<void> { await writePeerlink(); }

export async function setEnabled(id: string, enabled: boolean): Promise<Row> {
  const row = (await query<Row>('SELECT * FROM federation_emergency WHERE id = $1', [id])).rows[0];
  if (!row) throw new AppError(404, 'Koppeling niet gevonden');
  await query('UPDATE federation_emergency SET enabled = $2 WHERE id = $1', [id, enabled]);
  if (row.peer_id) return checkPeer(row.peer_id);
  // antwoordkant: uit = sleutels weg en geen nieuwe uitwisseling; aan = de initiatiefnemer wisselt bij zijn volgende controle opnieuw
  if (!enabled) await clearKeys('key_id', row.key_id!);
  await setStatus(id, enabled ? 'waiting' : 'off', enabled ? 'Wacht op de andere kant (controleert elke 10 minuten)' : null);
  await writePeerlink();
  return (await query<Row>('SELECT * FROM federation_emergency WHERE id = $1', [id])).rows[0];
}

/** antwoordkant: test = status-actie over het kanaal */
export async function testLink(id: string): Promise<Row> {
  const row = (await query<Row>('SELECT * FROM federation_emergency WHERE id = $1', [id])).rows[0];
  if (!row) throw new AppError(404, 'Koppeling niet gevonden');
  if (row.peer_id) return checkPeer(row.peer_id);
  if (!row.enabled) { await setStatus(id, 'off', null); }
  else if (!row.in_key_enc || !row.out_key_enc) await setStatus(id, 'waiting', 'Wacht op de andere kant (controleert elke 10 minuten)');
  else {
    const res = await callWatchdog(row.url!, decrypt(row.out_key_enc), 'status');
    if (res.code === 200) await setStatus(id, 'ok', null, String(res.body.overall ?? 'unknown'));
    else await setStatus(id, 'error', `${res.code} ${res.body.error ?? ''}`.trim());
  }
  return (await query<Row>('SELECT * FROM federation_emergency WHERE id = $1', [id])).rows[0];
}

export async function listLinks(): Promise<Array<Record<string, unknown>>> {
  const r = await query(`SELECT id, peer_id, key_id, label, url, enabled, status, status_message, checked_at, remote_state, linked_at,
                                (in_key_enc IS NOT NULL AND out_key_enc IS NOT NULL) AS linked
                         FROM federation_emergency ORDER BY created_at`);
  return r.rows;
}

export function startEmergencyScheduler(): void {
  const run = () => void (async () => {
    const peers = (await query<{ peer_id: string }>('SELECT peer_id FROM federation_emergency WHERE peer_id IS NOT NULL')).rows;
    for (const x of peers) await checkPeer(x.peer_id).catch((e) => console.error('[noodherstel] controle mislukt:', (e as Error).message));
  })().catch((e) => console.error('[noodherstel]', e));
  setTimeout(run, 45_000).unref();
  setInterval(run, 10 * 60_000).unref();
}
