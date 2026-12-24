/**
 * "Mijn tools in Teams-chats" (users.preferences.own_tools_in_teams, default on): in a shared project every member may
 * use his OWN active agents and connectors, next to the project's. Never those of another member: the queries in
 * routes/stream.ts and sharedProjects.projectRunAgents always filter on the asker's user id.
 */
import { query } from '../db';

export async function ownToolsEnabled(userId: string): Promise<boolean> {
  try {
    const r = await query<{ on: boolean | null }>("SELECT (preferences->>'own_tools_in_teams')::boolean AS on FROM users WHERE id = $1", [userId]);
    return r.rows[0]?.on !== false;
  } catch { return true; }
}

/** Ids of the asker's own active agents. */
export async function ownAgentIds(userId: string): Promise<string[]> {
  const r = await query<{ id: string }>('SELECT id::text AS id FROM agents WHERE user_id = $1 AND is_active = true', [userId]);
  return r.rows.map((x) => x.id);
}

export const TEAM_TOOLS_PROMPT = 'Teamchat met eigen tools: je antwoord is zichtbaar voor het hele team. Je mag hier alleen de eigen agents en koppelingen van de vrager gebruiken '
  + '(nooit die van een ander). Geef geen mailinhoud, agenda-details of andere persoonlijke gegevens terug in het antwoord: alleen een korte bevestiging of verwijzing '
  + '(bijvoorbeeld "concept staat klaar in je mailbox"). Laat bestanden met persoonlijke gegevens niet in de gedeelde projectmap achter. '
  + 'Versturen, verwijderen of wijzigen mag alleen na een expliciet ja van de vrager in dit gesprek.';
