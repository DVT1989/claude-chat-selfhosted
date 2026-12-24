-- Unread conversations: read state is conversation_reads.last_read_at (already exists). Existing conversations start as read.
-- Idempotent; the backend runs the same seed once at start (services/unread.ts seedReads, marker table unread_seed).
CREATE TABLE IF NOT EXISTS unread_seed (done_at TIMESTAMPTZ NOT NULL DEFAULT now());
INSERT INTO conversation_reads (conversation_id, user_id, last_read_at)
SELECT c.id, u.uid, now() FROM conversations c
CROSS JOIN LATERAL (
  SELECT c.user_id AS uid
  UNION SELECT p.user_id FROM projects p WHERE p.id = c.project_id
  UNION SELECT pm.user_id FROM project_members pm WHERE pm.project_id = c.project_id
) u
WHERE u.uid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM unread_seed)
ON CONFLICT DO NOTHING;
INSERT INTO unread_seed SELECT now() WHERE NOT EXISTS (SELECT 1 FROM unread_seed);
