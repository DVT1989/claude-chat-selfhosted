/**
 * Redaction for the agent audit log: runs BEFORE anything is queued or stored, so a secret never sits in the
 * queue in clear text. Pure (no imports), so it is unit-testable.
 * Order: (1) the known secret values of the run (decrypted connector credentials) in every common encoding,
 * (2) command/header/key-value patterns, (3) token shapes. Replacement is always REDACTED.
 * Binary data and whole files are never stored: only name, size and hash (describeFile).
 */
import { createHash } from 'crypto';

export const REDACTED = '[verborgen]';
export const MAX_INPUT_BYTES = 8 * 1024;
export const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_SCAN = 64_000; // never run the patterns over more than this (CPU bound); the stored output is far smaller
const MIN_SECRET_LEN = 4;

// Secret-like names. No nested repetition: names are cut out first (bounded backwards scan) and only then tested.
const SECRET_KEY_RE = /(pass(word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|bearer|cookie|dsn|connection[_-]?string)/i;
const AUTH_WORD_RE = /(^|[^a-z])auth($|[^a-z])/i;
const HEADER_RE = /^x-.{0,70}(token|key|secret|auth)/i;
const Q = `(?:"[^"\\n]{0,500}"|'[^'\\n]{0,500}'|[^\\s"';&|)]{1,500})`; // one shell word (quoted or bare), bounded

function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function secretName(name: string, header: boolean): boolean {
  if (!name || /^(old)?pwd$/i.test(name)) return false;
  return SECRET_KEY_RE.test(name) || AUTH_WORD_RE.test(name) || (header && HEADER_RE.test(name));
}

/** Variants of a secret as it can show up in a command or response: raw, URL-encoded (upper/lower case hex), JSON-escaped, base64, hex. */
export function secretVariants(secret: string): string[] {
  const out = new Set<string>();
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LEN) return [];
  out.add(secret);
  try {
    const enc = encodeURIComponent(secret);
    out.add(enc); out.add(enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
    const all = [...Buffer.from(secret, 'utf8')].map((b) => '%' + b.toString(16).padStart(2, '0')).join('');
    out.add(all); out.add(all.toUpperCase());
  } catch { /* lone surrogate */ }
  out.add(JSON.stringify(secret).slice(1, -1));
  const b64 = Buffer.from(secret, 'utf8').toString('base64');
  out.add(b64); out.add(b64.replace(/=+$/, ''));
  const hex = Buffer.from(secret, 'utf8').toString('hex');
  out.add(hex); out.add(hex.toUpperCase());
  out.add(secret.replace(/'/g, `'\\''`)); // shell single-quote escape
  return [...out].filter((v) => v.length >= MIN_SECRET_LEN).sort((a, b) => b.length - a.length);
}

const redactorCache = new Map<string, (t: string) => string>();
/** Fast replacer for a set of known values (longest first, so a prefix never leaves a tail behind). Cached per set. */
export function buildSecretRedactor(secrets: Array<string | null | undefined>): (text: string) => string {
  const vals = [...new Set(secrets.filter((s): s is string => typeof s === 'string' && s.length >= MIN_SECRET_LEN))].sort();
  if (!vals.length) return (t) => t;
  const key = vals.join('\u0001');
  const hit = redactorCache.get(key);
  if (hit) return hit;
  const all = [...new Set(vals.flatMap(secretVariants))].sort((a, b) => b.length - a.length);
  const re = new RegExp(all.map(escapeRe).join('|'), 'g');
  const fn = (t: string) => t.replace(re, REDACTED);
  if (redactorCache.size >= 20) redactorCache.delete(redactorCache.keys().next().value as string);
  redactorCache.set(key, fn);
  return fn;
}

type Rule = [RegExp, string | ((...m: string[]) => string)];

// All quantifiers are bounded: no pattern can backtrack catastrophically (see the timing test).
const RULES: Rule[] = [
  // private keys (complete block, or a cut-off one: to the end of the text)
  [/-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,30}PRIVATE KEY(?: BLOCK)?-----|$)/g, '[verborgen: private key]'],
  // sshpass -p <pw> (-f <file> and -e carry no secret in the command)
  [new RegExp(`(\\bsshpass\\s+(?:-[a-zA-Z]{1,3}\\s+){0,3}?-p\\s*)${Q}`, 'g'), `$1${REDACTED}`],
  // curl -u user:pass / --user user:pass (keep the user name)
  [/((?:\s|^)(?:-u|--user|--proxy-user)(?:\s+|=))(?:"([^":\n]{0,100}):[^"\n]{0,500}"|'([^':\n]{0,100}):[^'\n]{0,500}'|([^\s:"']{0,100}):[^\s"']{1,500})/g,
    (_m, p, a, b, c) => `${p}${a ?? b ?? c ?? ''}:${REDACTED}`],
  // --password x, --passwd x, --token x, --client-secret x (the --password=x form is handled by the key/value pass)
  [new RegExp(`(--[a-z-]{0,30}(?:pass(?:word|wd|phrase)?|secret|token|api-?key|access-?key)[a-z-]{0,30}\\s+)(?!-)${Q}`, 'gi'), `$1${REDACTED}`],
  // mysql/mariadb -pSECRET (attached); "-p" followed by a space is a prompt flag and left alone
  [/(\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)\b[^\n|;&]{0,300}?\s-p)(?!\s)(?:"[^"\n]{0,300}"|'[^'\n]{0,300}'|[^\s"';&|]{1,300})/g, `$1${REDACTED}`],
  // docker login -u user -p pass
  [new RegExp(`(\\bdocker\\s+login\\b[^\\n|;&]{0,300}?\\s-p\\s*)${Q}`, 'g'), `$1${REDACTED}`],
  // openssl ... -pass pass:SECRET / -passin pass:SECRET / -passout pass:SECRET
  [new RegExp(`(\\s-pass(?:in|out)?\\s+pass:)${Q}`, 'g'), `$1${REDACTED}`],
  // PowerShell: ConvertTo-SecureString 'pw' -AsPlainText -Force / -String 'pw' / -AsPlainText -Force 'pw' (variables stay)
  [new RegExp(`(ConvertTo-SecureString\\b[^\\n|;&]{0,200}?-String\\s+)(?![-$])${Q}`, 'gi'), `$1${REDACTED}`],
  [new RegExp(`(ConvertTo-SecureString\\s+(?:-(?:AsPlainText|Force)\\s+){1,2})(?![-$])${Q}`, 'gi'), `$1${REDACTED}`],
  [new RegExp(`(ConvertTo-SecureString\\s+)(?![-$])${Q}`, 'gi'), `$1${REDACTED}`],
  // net use \\srv\share /user:name PASSWORD   and   net use Z: \\srv\share PASSWORD /user:name
  [new RegExp(`(\\bnet\\s+use\\b[^\\n|;&]{0,200}?/user:(?:"[^"\\n]{1,100}"|\\S{1,100})\\s+)(?![/*])${Q}`, 'gi'), `$1${REDACTED}`],
  [new RegExp(`(\\bnet\\s+use\\b[^\\n|;&]{0,200}?\\s\\\\\\\\\\S{1,200}\\s+)(?![/*])${Q}(?=\\s+/user:)`, 'gi'), `$1${REDACTED}`],
  // net user NAME PASSWORD (but not "net user NAME /domain" or "net user NAME *")
  [new RegExp(`(\\bnet1?\\s+user\\s+(?:"[^"\\n]{1,100}"|[^\\s/*"']{1,100})\\s+)(?![/*])${Q}`, 'gi'), `$1${REDACTED}`],
  // smbclient -U user%pass
  [/(\s-U\s+["']?[^\s%"']{1,100})%[^\s"']{1,300}/g, `$1%${REDACTED}`],
  // lftp -u user,pass
  [new RegExp(`(\\blftp\\b[^\\n|;&]{0,300}?\\s-u\\s+["']?[^,\\s"']{1,100}),${Q}`, 'g'), `$1,${REDACTED}`],
  // htpasswd -b file user pass
  [/(\bhtpasswd\s+(?:-[a-zA-Z]{1,5}\s+){0,3}-[a-zA-Z]{0,4}b[a-zA-Z]{0,4}\s+\S{1,200}\s+\S{1,100}\s+)\S{1,300}/g, `$1${REDACTED}`],
  // echo PASSWORD | sudo -S / chpasswd / passwd / su ...
  [new RegExp(`((?:echo|printf)\\s+(?:-[a-zA-Z]+\\s+){0,2})${Q}(\\s*\\|\\s*(?:sudo\\s+-[a-zA-Z]{0,5}S|chpasswd|passwd|su\\b|kinit|openconnect|smbpasswd))`, 'g'), `$1${REDACTED}$2`],
  // connection strings: scheme://user:pass@host
  [/\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/"'<>]{1,100}):[^\s@/"'<>]{1,300}@/gi, `$1:${REDACTED}@`],
  // Bearer / Basic tokens
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,500}/g, `$1 ${REDACTED}`],
  // token shapes
  [/\bgh[pousr]_[A-Za-z0-9]{20,255}\b/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g, REDACTED],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,255}\b/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,255}\b/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8,2000}\b/g, REDACTED],
];

const NAME_CH = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46;

/**
 * NAME=value and Header: value / yaml key: value for secret-like names (export X=, env prefixes, Authorization, x-*-token,
 * Cookie, Password=...; in a connection string, --password=x). Linear: it walks the separators and scans at most 80
 * characters back, so no regex has to backtrack over the name.
 */
function redactKeyValue(t: string): string {
  let out = '', last = 0;
  const re = /[=:]/g;
  const n = t.length;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t))) {
    const sep = m.index;
    if (sep < last) continue;
    const colon = t.charCodeAt(sep) === 58;
    if (colon && t.charCodeAt(sep + 1) === 47) continue; // scheme://
    let ne = sep, sp = 0;
    while (ne > 0 && sp < 5 && t.charCodeAt(ne - 1) === 32) { ne--; sp++; }
    let ns = ne;
    while (ns > 0 && ne - ns < 80 && NAME_CH(t.charCodeAt(ns - 1))) ns--;
    if (ns === ne || !secretName(t.slice(ns, ne), colon)) continue;
    let vs = sep + 1;
    while (vs < n && vs - sep < 6 && (t[vs] === ' ' || t[vs] === '\t')) vs++;
    const c = t[vs];
    let ve: number;
    if (c === '"' || c === "'") { const close = t.indexOf(c, vs + 1); ve = close === -1 || close - vs > 2000 ? Math.min(n, vs + 2000) : close + 1; }
    else if (c === '$' && t[vs + 1] === '(') { const close = t.indexOf(')', vs); ve = close === -1 || close - vs > 500 ? Math.min(n, vs + 500) : close + 1; }
    else if (colon) { ve = vs; while (ve < n && ve - vs < 2000 && t[ve] !== '\n' && t[ve] !== '\r' && t[ve] !== '"' && t[ve] !== "'") ve++; }
    else { ve = vs; while (ve < n && ve - vs < 500 && !/[\s"';&|]/.test(t[ve])) ve++; }
    if (ve <= vs || t.slice(vs, ve) === REDACTED) { re.lastIndex = Math.max(re.lastIndex, sep + 1); continue; }
    out += t.slice(last, vs) + REDACTED; last = ve; re.lastIndex = ve;
  }
  return out + t.slice(last);
}

const JSON_KV = /"([A-Za-z0-9_.-]{1,60})"\s*:\s*(\{[^{}]{0,2000}\}|"(?:[^"\\\n]|\\.){0,2000}"|[^\s,}\]"{]{1,500})/g;
const JSON_INNER = /("(?:[^"\\\n]|\\.){0,200}"\s*:\s*)("(?:[^"\\\n]|\\.){0,2000}"|[^\s,}\]"{]{1,500})/g;
/** JSON text: a value under a secret-like key, and every value inside a secret-like object ({"secret":{"value":"…","key":"…"}}). */
function redactJsonText(t: string): string {
  return t.replace(JSON_KV, (m, k: string, v: string) => {
    if (!secretName(k, false)) return m;
    const head = m.slice(0, m.length - v.length);
    return v[0] === '{' ? head + v.replace(JSON_INNER, (_x, a: string) => `${a}"${REDACTED}"`) : `${head}"${REDACTED}"`;
  });
}

/** Redacts one text: the known values of the run first, then the patterns. Never throws. */
export function redactText(text: string, secrets: Array<string | null | undefined> = [], knownRedactor?: (t: string) => string): string {
  if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
  let t = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN) + '…' : text;
  try {
    t = (knownRedactor ?? buildSecretRedactor(secrets))(t);
    for (const [re, rep] of RULES) t = t.replace(re, rep as string);
    t = redactKeyValue(redactJsonText(t));
  } catch { return '[verborgen: redactie mislukt]'; }
  return t;
}

/** Deep copy with strings redacted and values under secret-like keys replaced (everything inside a secret-like object); bounded. */
export function redactValue(v: unknown, secrets: Array<string | null | undefined> = [], depth = 0, red = buildSecretRedactor(secrets), inSecret = false): unknown {
  if (v === null || v === undefined) return v ?? null;
  if (typeof v === 'string') return inSecret ? REDACTED : redactText(v, secrets, red);
  if (typeof v === 'number' || typeof v === 'boolean') return inSecret ? REDACTED : v;
  if (typeof v === 'bigint') return inSecret ? REDACTED : String(v);
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { _binair: true, bytes: v.length };
  if (depth > 6) return '[te diep]';
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => redactValue(x, secrets, depth + 1, red, inSecret));
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
      out[k] = redactValue(x, secrets, depth + 1, red, inSecret || secretName(k, false));
    }
    return out;
  }
  return String(v);
}

/** Looks like binary / base64 payload / data URL: never stored, only described. */
export function looksBinary(s: string): boolean {
  if (/^data:[a-z]+\/[a-z0-9.+-]+;base64,/i.test(s)) return true;
  if (s.includes('\u0000')) return true;
  const head = s.slice(0, 2000);
  if (head.length > 200 && /^[A-Za-z0-9+/=\r\n]+$/.test(head) && !/\s{2,}|\b[a-z]{4,}\s[a-z]{4,}/i.test(head)) return true; // one long base64 blob
  const ctrl = (head.match(/[\u0001-\u0008\u000e-\u001f]/g) ?? []).length;
  return head.length > 0 && ctrl / head.length > 0.05;
}

/** Description of a file or binary content instead of the content (name, size, sha256). */
export function describeFile(name: string, data: Buffer | string | number): { naam: string; grootte: number; sha256?: string } {
  if (typeof data === 'number') return { naam: name, grootte: data };
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  return { naam: name, grootte: b.length, sha256: createHash('sha256').update(b).digest('hex') };
}

function cutBytes(s: string, max: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(s, 'utf8') <= max) return { text: s, cut: false };
  let t = Buffer.from(s, 'utf8').subarray(0, max).toString('utf8').replace(/�$/, '');
  t += '…';
  return { text: t, cut: true };
}

/** Removes NUL characters (Postgres text/jsonb refuse them). */
export function stripNul(s: string): string { return s.replace(/\u0000/g, ''); }

/** Output text: binary is described, secrets redacted, cut at 16 KB. */
export function prepareOutput(output: unknown, secrets: Array<string | null | undefined> = []): { text: string | null; truncated: boolean } {
  if (output === null || output === undefined) return { text: null, truncated: false };
  const raw = typeof output === 'string' ? output : Buffer.isBuffer(output) ? '' : JSON.stringify(output);
  if (Buffer.isBuffer(output)) return { text: `[binair: ${output.length} bytes]`, truncated: false };
  if (looksBinary(raw)) return { text: `[binair of base64: ${raw.length} tekens, niet bewaard]`, truncated: false };
  const r = cutBytes(stripNul(redactText(raw, secrets)), MAX_OUTPUT_BYTES);
  return { text: r.text, truncated: r.cut };
}

/** Input as JSON: redacted, binary described, max 8 KB (a larger one becomes {_ingekort, voorbeeld}). */
export function prepareInput(input: unknown, secrets: Array<string | null | undefined> = []): { json: unknown; truncated: boolean } {
  if (input === null || input === undefined) return { json: null, truncated: false };
  const clean = redactValue(input, secrets);
  const asText = stripNul(JSON.stringify(clean) ?? 'null');
  if (Buffer.byteLength(asText, 'utf8') <= MAX_INPUT_BYTES) return { json: JSON.parse(asText), truncated: false };
  return { json: { _ingekort: true, voorbeeld: cutBytes(asText, MAX_INPUT_BYTES - 100).text }, truncated: true };
}
