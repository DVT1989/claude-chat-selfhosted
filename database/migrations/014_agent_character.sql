-- Karakter van een agent: persoonlijkheid (vrije tekst), toon en emotionele stijl.
-- Wordt ook bij het starten van de backend toegepast (services/agents.ts ensureAgentsSchema).
ALTER TABLE agents ADD COLUMN IF NOT EXISTS character TEXT,
  ADD COLUMN IF NOT EXISTS tone TEXT,
  ADD COLUMN IF NOT EXISTS emotion TEXT;
