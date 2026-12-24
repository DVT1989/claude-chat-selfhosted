/**
 * Pure helpers of the error collector (no database): scrub secrets, normalize a message, find the top stack
 * frame, build the fingerprint and decide what is noise. Kept apart so it can be unit-tested.
 */
import { createHash } from 'crypto';

export const SOURCES = ['backend', 'connector', 'frontend', 'build', 'agent', 'test'] as const;
export type ErrorSource = (typeof SOURCES)[number];

const MASK = '[verborgen]';
const SECRET_KEY = '(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|(?:[a-z0-9]+_)?pass(?![a-z])|credentials?|cookie|set-cookie|session|jwt|wachtwoord)';

let envValues: string[] | null = null;
/** Values of secret-looking environment variables (from .env): masked wherever they show up in a message. */
function secretEnvValues(): string[] {
  if (envValues) return envValues;
  const out = new Set<string>();
  for (const [k, v] of Object.entries(process.env)) {
    if (!v || v.length < 6) continue;
    if (/(KEY|SECRET|TOKEN|PASS|PWD|DATABASE_URL|REDIS_URL|JWT|VAPID|CREDENTIAL|ENCRYPT|AUTH|PRIVATE|SIGN|DSN)/i.test(k)) out.add(v);
  }
  envValues = [...out].sort((a, b) => b.length - a.length);
  return envValues;
}
/** Tests set their own environment; production reads it once. */
export function resetScrubCache(): void { envValues = null; }

/** extra: values that are only known at run time (the decrypted conversation_secrets), masked like the .env values. */
export function scrubSecrets(input: string, extra: readonly string[] = []): string {
  let s = String(input ?? '');
  for (const v of extra) if (v.length >= 4 && s.includes(v)) s = s.split(v).join(MASK);
  for (const v of secretEnvValues()) if (s.includes(v)) s = s.split(v).join(MASK);
  s = s
    // Authorization headers with a scheme
    .replace(/(authorization["']?\s*[:=]\s*["']?)(?:Bearer|Basic|Token|Digest)?\s*[^\s"',;]+/gi, `$1${MASK}`)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/g, `$1 ${MASK}`)
    // JWT and well-known key formats
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, MASK)
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}/g, MASK)
    .replace(/\bsk-[A-Za-z0-9]{20,}/g, MASK)
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, MASK)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, MASK)
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, MASK)
    // user:password@ in URLs
    .replace(/(:\/\/)[^\s/@:]+:[^\s/@]+@/g, `$1${MASK}@`)
    // ?token=...&key=...
    .replace(/([?&](?:token|access_token|refresh_token|key|apikey|api_key|code|password|secret|sig|signature|sas)=)[^&\s"']+/gi, `$1${MASK}`)
    // password: "x", "token":"x", secret=x
    .replace(new RegExp(`(${SECRET_KEY}[A-Za-z_-]*["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;&)}\\]]+)`, 'gi'), `$1${MASK}`)
    // lines of a .env file: NAME=value
    .replace(/^([A-Z][A-Z0-9_]{2,})=.+$/gm, `$1=${MASK}`)
    // long mixed random strings (keys, hashes, base64 blobs)
    .replace(/(?<![A-Za-z0-9/._-])(?=[A-Za-z0-9+/=_-]*\d)(?=[A-Za-z0-9+/=_-]*[A-Za-z])[A-Za-z0-9+/=_-]{40,}(?![A-Za-z0-9/._-])/g, MASK);
  return s;
}

/** Recursively scrub a context object; strings are scrubbed, secret-looking keys are masked, size is capped. */
export function scrubContext(ctx: unknown, maxChars = 4000, extra: readonly string[] = []): Record<string, unknown> {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return scrubSecrets(v, extra).slice(0, 500);
    if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
    if (v instanceof Error) return scrubSecrets(v.message, extra).slice(0, 500);
    if (typeof v !== 'object' || depth > 4) return undefined;
    if (seen.has(v as object)) return undefined;
    seen.add(v as object);
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 30)) {
      out[k] = new RegExp(`^${SECRET_KEY}`, 'i').test(k) ? MASK : walk(x, depth + 1);
    }
    return out;
  };
  const clean = walk(ctx ?? {}, 0);
  const obj = clean && typeof clean === 'object' && !Array.isArray(clean) ? (clean as Record<string, unknown>) : {};
  const json = JSON.stringify(obj);
  return json.length > maxChars ? { truncated: true, preview: json.slice(0, maxChars) } : obj;
}

/** Message without the parts that differ per occurrence (ids, numbers, hashes, ports, temp names). */
export function normalizeMessage(message: string): string {
  return scrubSecrets(String(message ?? ''))
    .split('\n')[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<ip>')
    .replace(/\b\d+(?:[.,]\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** First stack frame in our own code, without line and column (so a rebuild does not change the fingerprint). */
export function topFrame(stack: string | null | undefined): string {
  if (!stack) return '';
  for (const raw of String(stack).split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('at ')) continue;
    if (/node_modules|node:internal|\(node:/.test(line)) continue;
    const m = /^at (?:(.*?) \()?(.*?)(?::\d+){0,2}\)?$/.exec(line);
    if (!m) continue;
    const fn = (m[1] ?? '').replace(/^async /, '').trim();
    const file = m[2].replace(/^https?:\/\/[^/]+/, '').replace(/^.*\/(?:dist|src)\//, '').replace(/^.*?\/app\//, '').replace(/^(?:dist|src)\//, '').replace(/^file:\/\//, '').replace(/\.(?:js|ts)$/, '');
    return `${file}${fn ? `:${fn}` : ''}`.slice(0, 160);
  }
  return '';
}

export function fingerprint(source: string, message: string, stack?: string | null): string {
  return createHash('sha1').update(`${source}|${normalizeMessage(message)}|${topFrame(stack)}`).digest('hex').slice(0, 20);
}

/** Things that are not bugs: client mistakes (4xx), validation, 404 and requests the browser gave up. */
export function isNoise(err: unknown): boolean {
  const e = err as { name?: string; message?: string; statusCode?: number; status?: number; type?: string; code?: string } | null;
  if (!e) return false;
  if (e.name === 'ZodError') return true;
  const status = e.statusCode ?? e.status;
  if (typeof status === 'number' && status >= 400 && status < 500) return true;
  if (typeof e.type === 'string' && e.type.startsWith('entity.')) return true;
  if (/request aborted|aborted$/i.test(e.message ?? '') && (e.code === 'ECONNABORTED' || e.name === 'BadRequestError')) return true;
  if (e.code === '22P02' && /uuid/i.test(String(e.message))) return true;
  return false;
}

export function toErrorParts(err: unknown): { message: string; stack: string | null } {
  if (err instanceof Error) return { message: err.message || err.name, stack: err.stack ?? null };
  if (typeof err === 'string') return { message: err, stack: null };
  try { return { message: JSON.stringify(err), stack: null }; } catch { return { message: String(err), stack: null }; }
}
