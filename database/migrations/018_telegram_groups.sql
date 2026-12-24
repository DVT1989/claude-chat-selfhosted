-- 018: Telegram-bots: groepen, uitnodigingslink met geldigheid en maximum, bot-keuze per taak.
-- Het backend-opstartscript doet hetzelfde (ensureAgentBotSchema, ensureTasksSchema); dit bestand is voor een lege installatie.
ALTER TABLE telegram_agent_bots
  ADD COLUMN IF NOT EXISTS opt_groups BOOLEAN NOT NULL DEFAULT FALSE,          -- bot mag in groepen (na goedkeuring)
  ADD COLUMN IF NOT EXISTS opt_group_read BOOLEAN NOT NULL DEFAULT FALSE,      -- meelezen: laatste 25 groepsberichten als context
  ADD COLUMN IF NOT EXISTS group_rate_per_hour INTEGER NOT NULL DEFAULT 30,    -- 0 = geen limiet
  ADD COLUMN IF NOT EXISTS invite_code_uses INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS invite_code_max_uses INTEGER;                       -- NULL = onbeperkt; invite_code_expires NULL = zonder einde
ALTER TABLE telegram_agent_chatters ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'private'; -- private | group
CREATE TABLE IF NOT EXISTS telegram_group_messages (
  id BIGSERIAL PRIMARY KEY,
  chatter_id UUID NOT NULL REFERENCES telegram_agent_chatters(id) ON DELETE CASCADE,
  sender TEXT NOT NULL,
  text TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_group_messages_idx ON telegram_group_messages (chatter_id, id);
ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS telegram_bot_id UUID REFERENCES telegram_agent_bots(id) ON DELETE SET NULL;
