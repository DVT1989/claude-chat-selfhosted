-- Passwords given through the wachtwoord card: encrypted per conversation (same key/helper as connectors.credentials_enc), gone with the conversation. Idempotent.
CREATE TABLE IF NOT EXISTS conversation_secrets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label VARCHAR(64) NOT NULL,
  value_enc TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (conversation_id, label)
);
