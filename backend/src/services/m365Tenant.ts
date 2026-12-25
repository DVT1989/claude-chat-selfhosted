// Gemaakt: 2026-12-18 door Claude (Opus 5.5) in opdracht van Sam de Vries; eigenaar: Example B.V.
/**
 * Tenant from the ```m365login block (line `tenant:`): a tenant id (GUID) or a verified domain. Empty = null ('organizations').
 * Strict, because it becomes part of the login.microsoftonline.com path. Throws on anything else.
 */
export const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export function normalizeTenant(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new Error('Ongeldige tenant');
  const t = raw.trim().toLowerCase();
  if (!t || t === 'organizations') return null;
  if (GUID_RE.test(t) || DOMAIN_RE.test(t)) return t;
  throw new Error('Ongeldige tenant: gebruik een tenant-id (GUID) of een domein zoals klant.nl of klant.onmicrosoft.com');
}

