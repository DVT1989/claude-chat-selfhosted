-- Koppelingstype 'api' (algemene REST API, o.a. UniFi-preset): leernotitie per koppeling.
-- Wordt ook bij het starten van de backend toegepast (index.ts).
ALTER TABLE connectors ADD COLUMN IF NOT EXISTS notes TEXT;
