-- Eigen gespreksstarters per agent voor de directe chat (max 3; NULL = generieke starters).
-- Wordt ook bij het starten van de backend toegepast (services/agents.ts ensureAgentsSchema).
ALTER TABLE agents ADD COLUMN IF NOT EXISTS starters TEXT[];
