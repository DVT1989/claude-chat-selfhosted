'use strict';
// TOTP (RFC 6238, SHA-1, 6 cijfers, 30 s) zoals de app (otplib): base32-geheim, 1 stap speling.
const crypto = require('crypto');
const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32(s) {
  let bits = '';
  for (const c of String(s).toUpperCase().replace(/[\s=-]/g, '')) { const v = A.indexOf(c); if (v < 0) throw new Error('base32'); bits += v.toString(2).padStart(5, '0'); }
  const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  if (out.length < 10) throw new Error('te kort');
  return Buffer.from(out);
}
function hotp(key, ctr) {
  const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(ctr));
  const h = crypto.createHmac('sha1', key).update(b).digest(); const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
// geeft de gebruikte tijdstap, of -1
function verify(code, secret, now = Date.now()) {
  code = String(code || '').replace(/\s/g, ''); if (!/^\d{6}$/.test(code)) return -1;
  let key; try { key = b32(secret); } catch { return -1; }
  const t = Math.floor(now / 30000);
  for (const d of [0, -1, 1]) if (crypto.timingSafeEqual(Buffer.from(hotp(key, t + d)), Buffer.from(code))) return t + d;
  return -1;
}
module.exports = { verify, hotp, b32 };
