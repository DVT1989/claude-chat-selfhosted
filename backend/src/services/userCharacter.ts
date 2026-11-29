import { query } from '../db';
import { characterBlock } from './agentCharacter';
import { hasSoulFile } from './userFiles';

export interface UserCharacter { tone: string | null; emotion: string | null; soul: string | null }

/** Character of the user's main Claude (users.preferences.claude_character). */
export async function getUserCharacter(userId: string): Promise<UserCharacter> {
  const r = await query<{ c: Partial<UserCharacter> | null }>("SELECT preferences->'claude_character' AS c FROM users WHERE id = $1", [userId]);
  const c = r.rows[0]?.c ?? {};
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return { tone: s(c.tone), emotion: s(c.emotion), soul: s(c.soul) };
}

export async function setUserCharacter(userId: string, c: UserCharacter): Promise<void> {
  await query(
    "UPDATE users SET preferences = jsonb_set(COALESCE(preferences, '{}'::jsonb), '{claude_character}', $2::jsonb, true) WHERE id = $1",
    [userId, JSON.stringify(c)]);
}

/** Prompt section for the main Claude of this user ('' when nothing is set or on error; never throws). */
export async function mainCharacterBlock(userId: string): Promise<string> {
  try {
    // SOUL.md (Mijn Claude) is the only character source; tone and emotion are no longer used for the main Claude.
    // Fallback: the old soul from preferences, only while there is no SOUL.md yet.
    if (await hasSoulFile(userId)) return '';
    const c = await getUserCharacter(userId);
    return characterBlock({ soul: c.soul }).trim();
  } catch { return ''; }
}

export const SOUL_SYSTEM = `Je schrijft en verfijnt een soul-document: een korte tekst in de jij-vorm die beschrijft wie een AI-assistent is, los van zijn taken. Schrijf in het Nederlands, in lopende tekst met korte alinea's, zonder markdown-koppen of opsommingstekens, met deze vier onderdelen in deze volgorde: identiteit (wie je bent, hoe je naar mensen kijkt), waarden (wat je belangrijk vindt en waar je voor kiest), stijl (hoe je klinkt, schrijft en reageert, met concrete voorbeelden) en grenzen (wat je niet doet of juist eerlijk zegt). Het soul-document gaat over karakter, niet over de taakuitvoering: noem geen tools, koppelingen of werkstappen en herhaal de taakprompt niet. Wees specifiek en menselijk in plaats van algemeen. Maximaal 6000 tekens.`;

export function soulPrompt(i: { name: string; description: string; prompt: string; tone?: string | null; emotion?: string | null; current?: string | null; instruction?: string | null }): string {
  const parts = [`Naam: ${i.name || 'Claude'}`];
  if (i.description.trim()) parts.push(`Waarvoor hij of zij wordt ingezet: ${i.description.trim()}`);
  if (i.prompt.trim()) parts.push(`Taakprompt (alleen als context, niet overnemen):\n${i.prompt.trim().slice(0, 6000)}`);
  if (i.tone || i.emotion) parts.push(`Gekozen toon: ${i.tone || '-'}; emotionele stijl: ${i.emotion || '-'}. Laat de ziel hierbij passen.`);
  if (i.current?.trim() && i.instruction?.trim()) {
    parts.push(`Huidig soul-document:\n${i.current.trim()}`, `Pas het aan volgens deze instructie en laat de rest zoveel mogelijk staan: ${i.instruction.trim()}`);
  } else {
    parts.push('Schrijf een nieuw soul-document.');
  }
  return parts.join('\n\n');
}
