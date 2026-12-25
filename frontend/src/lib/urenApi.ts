// 2026-12-24 | gemaakt door Builder (Claude, Sonnet 5.5) | in opdracht van Sam de Vries | eigenaar: Example B.V.
/** Client voor backend/src/routes/uren.ts: GRIPP-keuzelijsten (lezen) en smalle FocusTrack-schrijfroutes. */
export interface UrenOpt { id: number; naam: string }
export interface FtKlantOpt extends UrenOpt { soort: string; kleur: string }

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/uren${path}`, { ...init, credentials: 'include', headers: { 'Content-Type': 'application/json' } });
  const j = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j as T;
}

const lists = new Map<string, Promise<UrenOpt[]>>();
/** same URL within one page load: one request (the backend also caches for 5 minutes) */
export function loadList(path: string): Promise<UrenOpt[]> {
  let p = lists.get(path);
  if (!p) {
    p = call<{ items: UrenOpt[] }>(path).then((r) => r.items);
    p.catch(() => lists.delete(path));
    lists.set(path, p);
    setTimeout(() => lists.delete(path), 5 * 60 * 1000);
  }
  return p;
}

export const urenApi = {
  grippKlanten: () => loadList('/gripp/klanten'),
  grippOpdrachten: (klant: number) => loadList(`/gripp/opdrachten?klant=${klant}`),
  grippTaken: (opdracht: number) => loadList(`/gripp/taken?opdracht=${opdracht}`),
  ftKlanten: () => loadList('/ft/klanten') as Promise<FtKlantOpt[]>,
  toewijzen: (b: { start: number; end: number; klantId: number; omschrijving?: string }) =>
    call<{ ongedaanId: string | null }>('/ft/toewijzen', { method: 'POST', body: JSON.stringify(b) }),
  omschrijving: (b: { start: number; end: number; omschrijving: string }) =>
    call<{ ongedaanId: string | null }>('/ft/omschrijving', { method: 'POST', body: JSON.stringify(b) }),
  ongedaan: (id: string) => call<{ ok: boolean }>('/ft/ongedaan', { method: 'POST', body: JSON.stringify({ id }) }),
};
