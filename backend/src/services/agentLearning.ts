/**
 * Self-learning agents: after a conversation in which an agent worked (direct chat or as a subagent),
 * Haiku pulls the reusable know-how out of it (recipes, commands, paths, pitfalls, ways of working)
 * and merges that into agents.shared_knowledge. That block belongs to the agent, not to a user:
 * every user of the agent gets it in the prompt (see knowledgeBlock in agents.ts), whoever taught it.
 *
 * All active agents learn (always on, no switch; the learn_shared column is no longer used). Internal tool: customer names, IPs,
 * e-mail addresses and ids may be kept (owner decision 2026-12-18); secrets are always filtered (scrub + hasSecret). Every change is logged in agent_learn_log
 * (before/after) and can be undone with revertAgentLearning().
 *
 * Same manners as the learning loop: one background job at a time (backgroundJobs), Haiku via runStructured,
 * only while the account of the conversation's user is under 80% of its subscription.
 */
import { query } from '../db';
import { runStructured, getAuthStatus } from './claudeCode';
import { tryAcquire, lockReason, roomBelow } from './backgroundJobs';
import { loginExpired } from './claudeAccounts';
import { hasSecret } from './learning';
import { conversationText, finish } from './agentTraining';

const MODEL = 'haiku';
const SHARED_MAX = 4_000;   // characters of the shared block (about 1000 tokens)
const QUIET_MIN = 20;       // a conversation counts as finished after this many quiet minutes
const WINDOW_DAYS = 14;
const PER_TICK = 3;

export async function ensureAgentLearningSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS agent_learn_state (
    conversation_id UUID NOT NULL, agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    learned_until TIMESTAMPTZ NOT NULL, PRIMARY KEY (conversation_id, agent_id))`);
  await query(`CREATE TABLE IF NOT EXISTS agent_learn_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(), agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    user_id UUID, conversation_id UUID, before TEXT, after TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await query('CREATE INDEX IF NOT EXISTS agent_learn_log_agent_idx ON agent_learn_log (agent_id, created_at DESC)');
}

const KINDS = ['feit', 'pad', 'commando', 'werkwijze', 'valkuil', 'voorkeur'];
const EXTRACT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: { items: { type: 'array', maxItems: 15, items: { type: 'object', additionalProperties: false, required: ['kind', 'text'],
    properties: { kind: { type: 'string', enum: KINDS }, text: { type: 'string' } } } } },
};
const MERGE_SCHEMA = { type: 'object', additionalProperties: false, required: ['knowledge'], properties: { knowledge: { type: 'string' } } };

const extractSystem = (a: { name: string; description: string }) => `Je haalt vakkennis uit een gesprek voor een agent in een chat-app. De agent heet ${a.name}; zijn vakgebied: ${a.description}
Deze kennis wordt gedeeld met ALLE collega's die deze agent gebruiken. Haal er alleen uit wat ${a.name} later helpt, bij wie hij ook werkt:
- feit: hoe een systeem of API werkt, vaste gegevens van het vak
- pad: endpoints, paden, containernamen, algemene URL's
- commando: aanroepen of commando's die werkten, exact
- werkwijze: vaste stappen en hoe de gebruikers iets gedaan willen hebben
- valkuil: wat misging en hoe het wel moet
- voorkeur: algemene voorkeuren over hoe het werk moet
STRENGE REGELS:
- Dit is een interne tool: klantnamen, tenantnamen en -ids, servers, IP-adressen, mailadressen en namen van collega's of contactpersonen mogen WEL in de kennis, als ze helpen om het werk sneller te doen (bijv. welke tenant bij welke klant hoort). Neem geen volledige mailinhoud of privégegevens over.
- NOOIT wachtwoorden, tokens, sleutels of andere geheimen. Staat er [weg], laat dat item weg.
- Alleen blijvende, herbruikbare kennis; niets tijdelijks. Een punt per item, kort (max 2 zinnen), in het Nederlands.
- Lege lijst is prima: liever niets dan iets onzekers of iets wat al in zijn eigen instructies staat.`;

const MERGE_SYSTEM = `Je voegt kennispunten samen tot een compact kennisblok dat gedeeld wordt door alle gebruikers van een agent.
- Ontdubbel en voeg samen wat over hetzelfde gaat; bij tegenstrijdigheid wint het nieuwste of meest specifieke.
- Platte tekst: per groep een regel met de groepsnaam en een dubbele punt (Feiten en paden, Commando's, Werkwijze, Valkuilen, Voorkeuren), daaronder punten met "- ".
- Paden, commando's en namen van systemen exact overnemen. Geen inleiding of afsluiting. Maximaal ongeveer 700 woorden; schrap eerst het minst bruikbare.
- Klantnamen, tenants, servers, IP-adressen, mailadressen en ids blijven staan als ze nuttig zijn (interne tool). NOOIT wachtwoorden of geheimen.`;

/** Internal tool: customer names, IPs, e-mail addresses and ids are allowed; only secrets are never shared. */
export const shareable = (t: string): boolean => t.length >= 8 && !hasSecret(t) && !/\[weg\]/.test(t);

async function mayRun(userId: string): Promise<string | null> {
  if (await getAuthStatus(userId) !== 'authenticated') return 'geen Claude-account gekoppeld';
  if (loginExpired(userId)) return 'Claude-login verlopen: opnieuw koppelen';
  if (!await roomBelow(userId)) return 'sessie boven 80% of week bijna op';
  return null;
}

interface Cand { id: string; user_id: string; title: string; agent_id: string; last: Date }

async function candidates(): Promise<Cand[]> {
  return (await query<Cand>(
    `SELECT c.id, c.user_id, COALESCE(c.title, '') AS title, a.id AS agent_id, max(m.created_at) AS last
     FROM agents a
     JOIN conversations c ON c.status <> 'deleted'
     JOIN messages m ON m.conversation_id = c.id AND m.created_at > now() - make_interval(days => $1)
     LEFT JOIN agent_learn_state s ON s.conversation_id = c.id AND s.agent_id = a.id
     WHERE a.is_active
       AND (c.metadata->>'agent_id' = a.id::text
            OR EXISTS (SELECT 1 FROM messages x WHERE x.conversation_id = c.id AND x.role = 'assistant'
                       AND x.created_at > now() - make_interval(days => $1) AND x.content LIKE '%"agentId":"' || a.id::text || '"%'))
     GROUP BY c.id, c.user_id, c.title, a.id, s.learned_until
     HAVING date_trunc('milliseconds', max(m.created_at)) > COALESCE(s.learned_until, '-infinity')
        AND max(m.created_at) < now() - make_interval(mins => $2)
        AND bool_and(COALESCE(m.metadata->>'streaming', 'false') <> 'true')
     ORDER BY max(m.created_at) LIMIT $3`, [WINDOW_DAYS, QUIET_MIN, PER_TICK])).rows;
}

async function learnOne(c: Cand): Promise<boolean> {
  const a = (await query<{ id: string; name: string; description: string; shared_knowledge: string | null }>(
    'SELECT id, name, description, shared_knowledge FROM agents WHERE id = $1 AND is_active', [c.agent_id])).rows[0];
  if (!a) return false;
  const text = await conversationText(c.id, c.title);
  if (!text) return false;
  const out = await runStructured<{ items: Array<{ kind: string; text: string }> }>(c.user_id, {
    system: extractSystem(a), prompt: text, schema: EXTRACT_SCHEMA, model: MODEL, timeoutMs: 180_000, action: 'agentleren' });
  const items = (out.items ?? []).map((it) => `[${it.kind}] ${String(it.text ?? '').trim()}`).filter((t) => shareable(t));
  if (!items.length) return false;
  const before = a.shared_knowledge ?? '';
  const merged = await runStructured<{ knowledge: string }>(c.user_id, {
    system: MERGE_SYSTEM, schema: MERGE_SCHEMA, model: MODEL, timeoutMs: 180_000, action: 'agentleren',
    prompt: [`Agent: ${a.name} (${a.description})`, '', before ? `HUIDIGE KENNIS (behoud wat nog klopt):\n${before}\n` : '', 'NIEUWE KENNISPUNTEN:', ...items].join('\n') });
  const next = finish(merged.knowledge ?? '', SHARED_MAX).split('\n').filter((l) => !hasSecret(l)).join('\n').trim();
  if (!next || next === before.trim()) return false;
  await query('UPDATE agents SET shared_knowledge = $2, shared_learned_at = now() WHERE id = $1', [a.id, next]);
  await query('INSERT INTO agent_learn_log (agent_id, user_id, conversation_id, before, after) VALUES ($1, $2, $3, $4, $5)', [a.id, c.user_id, c.id, before || null, next]);
  return true;
}

/** One pass: learn from at most PER_TICK finished conversations. */
export async function agentLearningTick(): Promise<{ learned: number; waiting?: string }> {
  const release = tryAcquire('agentleren');
  if (!release) return { learned: 0, waiting: lockReason()! };
  let learned = 0;
  try {
    for (const c of await candidates()) {
      const why = await mayRun(c.user_id);
      if (why) return { learned, waiting: why };
      try { if (await learnOne(c)) learned++; } catch (err) {
        console.error(`[agentleren] ${c.id}:`, (err as Error).message);
        // the login died during this run: not done, try again after a new login
        if (loginExpired(c.user_id)) return { learned, waiting: 'Claude-login verlopen: opnieuw koppelen' };
      }
      await query(`INSERT INTO agent_learn_state (conversation_id, agent_id, learned_until) VALUES ($1, $2, $3)
                   ON CONFLICT (conversation_id, agent_id) DO UPDATE SET learned_until = EXCLUDED.learned_until`, [c.id, c.agent_id, c.last]);
    }
    return { learned };
  } finally { release(); }
}

/** Undo the last learned change of an agent. */
export async function revertAgentLearning(agentId: string): Promise<boolean> {
  const last = (await query<{ id: string; before: string | null }>('SELECT id, before FROM agent_learn_log WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 1', [agentId])).rows[0];
  if (!last) return false;
  await query('UPDATE agents SET shared_knowledge = $2 WHERE id = $1', [agentId, last.before]);
  await query('DELETE FROM agent_learn_log WHERE id = $1', [last.id]);
  return true;
}

export function startAgentLearning(): void {
  // every 10 minutes; the first pass a little after boot so restarts stay quiet
  setTimeout(() => void agentLearningTick().catch((e) => console.error('[agentleren]', e)), 200_000).unref();
  setInterval(() => void agentLearningTick().catch((e) => console.error('[agentleren]', e)), 10 * 60_000).unref();
  console.log('✓ Agent-leren gestart (10 min)');
}
