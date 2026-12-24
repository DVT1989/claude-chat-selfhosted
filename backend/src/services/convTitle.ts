// Hulpfuncties voor de chattitel: vastzetten en meegroeien.
// Datum: 2026-12-19 | Gemaakt door: Builder (Sonnet 5.5) | In opdracht van: Sam | Eigenaar: Example B.V.

/** Na dit aantal uitwisselingen (gebruikersberichten) wordt de titel opnieuw beoordeeld. */
export const TITLE_MOMENTS = [3, 8, 20];

export function isTitleLocked(meta: unknown): boolean {
  return !!meta && typeof meta === 'object' && (meta as { title_locked?: unknown }).title_locked === true;
}

/** Is dit uitwisseling n een moment voor een titelcheck, en is die nog niet gedaan? */
export function titleMomentDue(exchanges: number, lastChecked: number | undefined): boolean {
  return TITLE_MOMENTS.includes(exchanges) && (lastChecked ?? 0) < exchanges;
}

export function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

export interface TitleMsg { role: string; content: string }

/** Korte prompt: eerste vraag + laatste paar berichten (ingekort) + huidige titel. */
export function buildRetitlePrompt(current: string, firstUser: string, recent: TitleMsg[]): string {
  const lines = recent.map((m) => `${m.role === 'user' ? 'Gebruiker' : 'Assistent'}: ${clip(m.content, 200)}`).join('\n');
  return `Huidige titel van een gesprek: "${clip(current, 100)}"\n\nEerste vraag: ${clip(firstUser, 200)}\n\nLaatste berichten:\n${lines}\n\n`
    + 'Is het onderwerp van het gesprek echt anders geworden dan de titel aangeeft? Antwoord dan met een nieuwe korte titel (max 6 woorden, geen aanhalingstekens). '
    + 'Past de titel nog, antwoord dan alleen met het woord BEHOUDEN.';
}

/** Geeft de nieuwe titel, of null als de titel blijft. */
export function parseRetitleAnswer(answer: string, current: string): string | null {
  const t = answer.trim().replace(/^["']|["']$/g, '').slice(0, 100).trim();
  if (!t || /^behouden\b/i.test(t) || t.toLowerCase() === current.trim().toLowerCase()) return null;
  return t;
}
