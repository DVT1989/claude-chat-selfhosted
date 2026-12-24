-- Error collector: one row per fingerprint (backend/src/services/appErrors.ts ensures this at start as well).
CREATE TABLE IF NOT EXISTS app_errors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source TEXT NOT NULL CHECK (source IN ('backend','connector','frontend','build','agent','test')),
  fingerprint TEXT NOT NULL UNIQUE,
  message TEXT NOT NULL,
  stack TEXT,
  location TEXT,
  context JSONB NOT NULL DEFAULT '{}'::jsonb,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  count INTEGER NOT NULL DEFAULT 1,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','known','fixed','ignored')),
  fixed_at TIMESTAMPTZ,
  status_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_notified_at TIMESTAMPTZ,
  delegation_id UUID
);
CREATE INDEX IF NOT EXISTS app_errors_status_idx ON app_errors (status, last_seen DESC);
CREATE INDEX IF NOT EXISTS app_errors_source_idx ON app_errors (source, last_seen DESC);
