/**
 * Push-bewaking (NAS): beleid bovenop de bestaande detectie in gitPushDetect.ts (die blijft de bron voor detectPush/isPushCommand,
 * ook voor de auditlog-risicoregels). Hier: heeft de Eigenaar in dit gesprek uitdrukkelijk opdracht gegeven te pushen of te committen?
 * Gebruikt door de PreToolUse-bewaking (hooks/m365Guard.ts) voor privileged runs en werkplekken. Een vangnet, geen beveiligingsgrens.
 */
export { detectPush, isPushCommand, type PushMatch } from './gitPushDetect';

const PUSH_WORD = /\b(?:push|pusht|pushen|git\s+push|commit|commits|committen|commit\s+en\s+push)\b/i;
// a sentence with one of these is a rule, a condition, a report or a question, not an order
const NOT_AN_ORDER = /\b(?:niet|geen|nooit|zonder|alleen|tenzij|pas|mag|mogen|moet|moeten|zolang|voordat|nadat|wanneer|indien|meld|meldt|vertel|hook|regel|regels|controle|weiger|weigert|geweigerd|poging|pogingen|foutmelding|mislukt|mislukte|opdracht\s+van|wil\s+ik\s+niet|do\s+not|don't|never|only|without|must|unless)\b/i;

/** Text blocks that are data, not the Owner's own words: code fences, pasted content, error data. */
function ownWords(message: string): string {
  return String(message ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<(pasted_content|foutgegevens|system-reminder)\b[^>]*>[\s\S]*?<\/\1[^>]*>/gi, ' ');
}

/**
 * True when the Owner's own message contains a plain order to commit or push (e.g. "Ja, push het naar GitHub.").
 * Negations, rules, questions and reports about pushing ("niet pushen", "pushen alleen na opdracht", "kun je pushen?") do not count.
 */
export function ownerPushOrder(message: string): boolean {
  const text = ownWords(message).slice(0, 20_000);
  const sentences = text.split(/(?<=[.!?\n])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  return sentences.some((s) => PUSH_WORD.test(s) && !NOT_AN_ORDER.test(s) && !/\?\s*$/.test(s) && s.length <= 300);
}

/** Text for the denial (also what the audit status 'geweigerd' keys on). */
export const PUSH_DENIED_REASON =
  'Push geweigerd door de push-bewaking: git push, gh en andere git-remotes zijn alleen toegestaan als de Eigenaar in dit gesprek uitdrukkelijk heeft opgedragen te pushen of te committen. ' +
  'Probeer het niet op een andere manier. Zet het onder "Open punten" en vraag de Eigenaar om de opdracht; de poging is gelogd met risico hoog.';
