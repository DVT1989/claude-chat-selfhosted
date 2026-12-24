-- Large attachments and video (services/files). The backend applies the same at startup (services/largeFiles.ts).
ALTER TABLE conversation_attachments
  ALTER COLUMN size_bytes TYPE BIGINT,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ready',
  ADD COLUMN IF NOT EXISTS duration_s REAL,
  ADD COLUMN IF NOT EXISTS width INTEGER,
  ADD COLUMN IF NOT EXISTS height INTEGER,
  ADD COLUMN IF NOT EXISTS poster_name TEXT,
  ADD COLUMN IF NOT EXISTS frames_dir TEXT,
  ADD COLUMN IF NOT EXISTS frame_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS process_error TEXT,
  ADD COLUMN IF NOT EXISTS purged_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_conv_att_user_large ON conversation_attachments(user_id)
  WHERE size_bytes > 20971520 AND purged_at IS NULL;
