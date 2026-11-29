-- Soul-document van een agent (identiteit, waarden, stijl, grenzen); character gaat erin op.
-- Wordt ook bij het starten van de backend toegepast (services/agents.ts ensureAgentsSchema).
ALTER TABLE agents ADD COLUMN IF NOT EXISTS soul TEXT;
UPDATE agents SET soul = character WHERE soul IS NULL AND character IS NOT NULL AND btrim(character) <> '';
