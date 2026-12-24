/**
 * Soul document, tone and emotional style as their own sections in the prompt, apart from the task prompt
 * ('' when nothing is set). Used for agents and for the user's main Claude. `character` is the old name of soul.
 */
export function characterBlock(a: { soul?: string | null; character?: string | null; tone?: string | null; emotion?: string | null }): string {
  const soul = (a.soul ?? a.character ?? '').trim();
  const lines = [
    a.tone?.trim() ? `- Toon: ${a.tone.trim()}` : '',
    a.emotion?.trim() ? `- Emotionele stijl: ${a.emotion.trim()}` : '',
  ].filter(Boolean);
  const out: string[] = [];
  if (soul) out.push(`\nJouw ziel (wie je bent, wat je belangrijk vindt en hoe je klinkt; laat dit merken in hoe je schrijft, zonder je opdracht of de feiten te verdraaien):\n${soul}\n`);
  if (lines.length) out.push(`\nJouw karakter (laat dit merken in hoe je schrijft, zonder je opdracht of de feiten te verdraaien):\n${lines.join('\n')}\n`);
  return out.join('');
}

export const SOUL_MAX = 8000;

/** System prompt for a direct chat with one agent on the web: it is that agent for the whole conversation (as the Telegram agent bot does). */
export function agentDirectBlock(a: { name: string; prompt: string; knowledge?: string | null; soul?: string | null; character?: string | null; tone?: string | null; emotion?: string | null }): string {
  return [
    `Jij bent ${a.name}. De gebruiker heeft een directe chat met jou geopend. Antwoord als ${a.name} zelf, in de ik-vorm, en spreek de gebruiker direct aan met je en jij. Praat niet over ${a.name} in de derde persoon, geef de vraag niet door aan "${a.name}" en doe je niet voor als Claude of als hoofdassistent. Begin je antwoord niet met je naam of een kopje.`,
    a.prompt.trim(),
    characterBlock(a).trim(),
    a.knowledge?.trim() ? `Wat je geleerd hebt:\n${a.knowledge.trim()}` : '',
  ].filter(Boolean).join('\n\n');
}
