/**
 * Device-code logins that the backend polls itself (m365, gdap, outlook, team files): outcome per user code.
 * The chat card (DeviceLoginCard) asks GET /devicelogin/status?code= and shows "Ingelogd" / "Mislukt" without the model's help.
 */
export type DlOutcome = 'wacht' | 'ingelogd' | 'mislukt';
const entries = new Map<string, { status: DlOutcome; at: number }>();
const TTL_MS = 60 * 60 * 1000;
const norm = (c: string) => String(c).trim().toUpperCase();

function sweep(): void {
  const cut = Date.now() - TTL_MS;
  for (const [k, v] of entries) if (v.at < cut) entries.delete(k);
}

export function dlTrack(code: string): void { sweep(); entries.set(norm(code), { status: 'wacht', at: Date.now() }); }
export function dlFinish(code: string, ok: boolean): void { entries.set(norm(code), { status: ok ? 'ingelogd' : 'mislukt', at: Date.now() }); }
export function dlStatus(code: string): DlOutcome | null { return entries.get(norm(code))?.status ?? null; }
