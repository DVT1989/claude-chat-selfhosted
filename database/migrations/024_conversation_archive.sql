-- Chat list: archive per user + tab "Automatisch". Idempotent; the backend also runs this at startup (services/conversationArchive.ts).
-- Archive term per user: users.preferences->>'archive_after_days' (7|14|30|60|90, 0 = never; default 30).
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
-- 'auto' = conversation of an automatic task or Telegram/WhatsApp, derived from metadata (so existing ones are classified too)
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS list_kind TEXT GENERATED ALWAYS AS (
  CASE WHEN metadata->>'task_id' IS NOT NULL OR metadata->>'telegram' = 'true'
         OR COALESCE(metadata->>'whatsapp', 'false') <> 'false' OR metadata->>'whatsapp_own' = 'true'
         OR metadata->>'telegram_agent_bot' IS NOT NULL THEN 'auto' ELSE 'chat' END) STORED;
CREATE INDEX IF NOT EXISTS conversations_archive_idx ON conversations (user_id, status, list_kind);
-- a new message brings an archived conversation back to the list
CREATE OR REPLACE FUNCTION conversation_unarchive() RETURNS trigger AS $$
BEGIN
  UPDATE conversations SET status = 'active', archived_at = NULL WHERE id = NEW.conversation_id AND status = 'archived';
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS messages_unarchive ON messages;
CREATE TRIGGER messages_unarchive AFTER INSERT ON messages FOR EACH ROW EXECUTE FUNCTION conversation_unarchive();
