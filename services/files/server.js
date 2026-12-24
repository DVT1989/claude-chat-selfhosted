// Datum: 2026-12-23 | Gemaakt door: Builder (Claude Sonnet 5.5) | In opdracht van: Sam | Eigenaar: Sam
// Bestandsdienst voor grote bijlagen: hervatbare upload in stukken direct naar het workspace-volume.
// De backend geeft een ondertekend uploadtoken uit (zelfde sleutel FILES_KEY) en registreert het resultaat in de database.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { processVideo } = require('./process');

const KEY = process.env.FILES_KEY || '';
const BACKEND = process.env.BACKEND_URL || 'http://backend:4000';
const ROOT = process.env.WORKSPACE_ROOT || '/workspace';
const MAX_CHUNK = 32 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (KEY.length < 24) { console.error('FILES_KEY ontbreekt of is korter dan 24 tekens; dienst start niet.'); process.exit(1); }

const b64u = (b) => Buffer.from(b).toString('base64url');
function verify(token) {
  const [p, sig] = String(token || '').split('.');
  if (!p || !sig) return null;
  const want = crypto.createHmac('sha256', KEY).update(p).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const t = JSON.parse(Buffer.from(p, 'base64url').toString());
    if (!t || t.v !== 1 || t.exp < Date.now() / 1000) return null;
    if (!UUID.test(t.id) || !UUID.test(t.u) || !UUID.test(t.c) || !/^[\w.-]{1,160}$/.test(t.sn) || t.sn.startsWith('.')) return null;
    if (!Number.isInteger(t.s) || t.s <= 0 || !Number.isInteger(t.uid)) return null;
    return t;
  } catch { return null; }
}
const attachDir = (t) => path.join(ROOT, t.u, 'attachments', t.c);
const partPath = (t) => path.join(attachDir(t), `.upload-${t.id}.part`);

function send(res, code, body, headers = {}) {
  const s = body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(s), ...headers });
  res.end(s);
}

async function backend(pathname, method, body) {
  const r = await fetch(BACKEND + pathname, {
    method, headers: { 'x-files-key': KEY, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000),
  });
  const txt = await r.text();
  let json = null; try { json = JSON.parse(txt); } catch { /* geen json */ }
  if (!r.ok) throw Object.assign(new Error(`backend ${r.status}: ${txt.slice(0, 200)}`), { status: r.status });
  return json;
}
async function backendRetry(pathname, method, body) {
  let last;
  for (let i = 0; i < 8; i++) {
    try { return await backend(pathname, method, body); } catch (e) { last = e; if (e.status && e.status < 500) throw e; await new Promise((r) => setTimeout(r, 5000 * (i + 1))); }
  }
  throw last;
}

// ── verwerking van video, één tegelijk (kleine CPU) ──
const jobs = []; let busy = false;
function enqueue(job) { jobs.push(job); void next(); }
async function next() {
  if (busy || !jobs.length) return;
  busy = true;
  const j = jobs.shift();
  try {
    const out = await processVideo(j);
    await backendRetry('/internal/files/processed', 'POST', { attachmentId: j.attachmentId, ...out });
    console.log('[files] verwerkt', j.attachmentId, out.status);
  } catch (e) {
    console.error('[files] verwerking mislukt', j.attachmentId, e.message);
    try { await backendRetry('/internal/files/processed', 'POST', { attachmentId: j.attachmentId, status: 'failed', error: String(e.message).slice(0, 300) }); } catch { /* backend weg */ }
  } finally { busy = false; void next(); }
}

const locks = new Set();

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') return send(res, 200, { ok: true });
  // Intern (alleen via het docker-netwerk, niet via nginx): bijlagemap van een gewist gesprek of wees verwijderen / meten.
  if (url.pathname === '/internal/purge' && req.method === 'POST') {
    const k = Buffer.from(String(req.headers['x-files-key'] || '')); const kk = Buffer.from(KEY);
    if (!KEY || k.length !== kk.length || !crypto.timingSafeEqual(k, kk)) return send(res, 401, { error: 'key' });
    let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e5) break; }
    let b; try { b = JSON.parse(raw); } catch { return send(res, 400, { error: 'json' }); }
    if (!UUID.test(String(b.user)) || !UUID.test(String(b.conv))) return send(res, 400, { error: 'ids' });
    const dir = path.join(ROOT, b.user, 'attachments', b.conv);
    let bytes = 0;
    const size = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); try { if (e.isDirectory()) size(f); else bytes += fs.lstatSync(f).size; } catch { /* weg */ } } };
    try { if (!fs.existsSync(dir)) return send(res, 200, { ok: true, bytes: 0, existed: false }); size(dir); if (!b.dry) fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { return send(res, 500, { error: String(e.message).slice(0, 200) }); }
    return send(res, 200, { ok: true, bytes, existed: true, dry: !!b.dry });
  }
  const m = url.pathname.match(/^\/(?:files\/)?u\/([0-9a-f-]{36})$/i);
  if (!m) return send(res, 404, { error: 'not found' });
  const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const t = verify(auth);
  if (!t || t.id !== m[1]) return send(res, 401, { error: 'token ongeldig of verlopen' });
  const part = partPath(t);
  const offsetNow = () => { try { return fs.statSync(part).size; } catch { return 0; } };

  if (req.method === 'HEAD' || req.method === 'GET') {
    const off = offsetNow();
    return send(res, 200, req.method === 'HEAD' ? null : { offset: off, size: t.s }, { 'Upload-Offset': String(off), 'Upload-Length': String(t.s) });
  }
  if (req.method === 'DELETE') { try { fs.unlinkSync(part); } catch { /* weg */ } return send(res, 200, { ok: true }); }
  if (req.method !== 'PATCH') return send(res, 405, { error: 'method' });

  if (locks.has(t.id)) return send(res, 409, { error: 'upload bezig' });
  const offset = Number(req.headers['upload-offset']);
  const len = Number(req.headers['content-length']);
  const cur = offsetNow();
  if (!Number.isInteger(offset) || offset !== cur) return send(res, 409, { error: 'offset', offset: cur }, { 'Upload-Offset': String(cur) });
  if (!Number.isInteger(len) || len <= 0 || len > MAX_CHUNK || offset + len > t.s) return send(res, 400, { error: 'ongeldige stukgrootte' });

  locks.add(t.id);
  try {
    const dir = attachDir(t);
    if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true, mode: 0o2750 }); try { fs.chownSync(dir, t.uid, 0); } catch { /* eigenaar */ } }
    if (!fs.existsSync(part)) { fs.writeFileSync(part, '', { mode: 0o640 }); try { fs.chownSync(part, t.uid, 0); } catch { /* eigenaar */ } }
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(part, { flags: 'r+', start: offset });
      let got = 0;
      req.on('data', (c) => { got += c.length; });
      req.on('aborted', () => { ws.destroy(); reject(new Error('afgebroken')); });
      req.on('error', reject); ws.on('error', reject);
      ws.on('finish', () => (got === len ? resolve() : reject(new Error('stuk onvolledig'))));
      req.pipe(ws);
    });
  } catch (e) {
    // onvolledig stuk: terug naar de bevestigde grens, zodat de client vanaf daar hervat
    try { fs.truncateSync(part, offset); } catch { /* weg */ }
    locks.delete(t.id);
    return send(res, 500, { error: 'schrijven mislukt: ' + e.message, offset: offsetNow() });
  }
  const off = offsetNow();
  if (off < t.s) { locks.delete(t.id); return send(res, 200, { offset: off, size: t.s }, { 'Upload-Offset': String(off) }); }

  // laatste stuk: op naam zetten en laten registreren door de backend
  try {
    const dest = path.join(attachDir(t), t.sn);
    fs.renameSync(part, dest);
    try { fs.chownSync(dest, t.uid, 0); fs.chmodSync(dest, 0o640); } catch { /* eigenaar */ }
    let att;
    try {
      att = await backend('/internal/files/register', 'POST', { token: auth });
    } catch (e) { try { fs.unlinkSync(dest); } catch { /* weg */ } throw e; }
    if (att.process) enqueue({ attachmentId: att.id, dir: attachDir(t), storedName: t.sn, uid: t.uid, mime: t.m });
    return send(res, 200, { offset: off, size: t.s, attachment: att });
  } catch (e) {
    console.error('[files] afronden mislukt:', e.message);
    return send(res, e.status === 413 || e.status === 409 ? e.status : 500, { error: 'afronden mislukt: ' + e.message });
  } finally { locks.delete(t.id); }
}

http.createServer((req, res) => { handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) send(res, 500, { error: 'intern' }); }); })
  .listen(Number(process.env.PORT) || 8080, () => console.log('[files] luistert'));

// Na een herstart: verwerkingen die nog openstonden opnieuw inplannen; oude halve uploads opruimen.
async function resume() {
  try {
    const r = await backendRetry('/internal/files/pending', 'GET');
    for (const j of r.items || []) enqueue(j);
    if ((r.items || []).length) console.log('[files] hervat verwerking:', r.items.length);
  } catch (e) { console.error('[files] pending ophalen mislukt:', e.message); }
}
function sweepParts() {
  const cutoff = Date.now() - 48 * 3600 * 1000; let n = 0;
  try {
    for (const u of fs.readdirSync(ROOT)) {
      const ad = path.join(ROOT, u, 'attachments');
      let convs; try { convs = fs.readdirSync(ad); } catch { continue; }
      for (const c of convs) {
        const d = path.join(ad, c);
        let files; try { files = fs.readdirSync(d); } catch { continue; }
        for (const f of files) {
          if (!/^\.upload-[0-9a-f-]{36}\.part$/.test(f)) continue;
          try { if (fs.statSync(path.join(d, f)).mtimeMs < cutoff) { fs.unlinkSync(path.join(d, f)); n++; } } catch { /* weg */ }
        }
      }
    }
  } catch { /* geen workspace */ }
  if (n) console.log('[files] oude halve uploads verwijderd:', n);
}
setTimeout(resume, 8000);
setTimeout(sweepParts, 60000); setInterval(sweepParts, 6 * 3600 * 1000);
