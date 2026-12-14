-- Scheduled channel wake triggers (cron / interval prompts posted into channels).
CREATE TABLE IF NOT EXISTS channel_schedules (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  prompt_markdown TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by_member_id TEXT NOT NULL REFERENCES members(id),
  last_run_at TEXT,
  next_run_at TEXT NOT NULL,
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_channel_schedules_due ON channel_schedules(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_channel_schedules_conv ON channel_schedules(conversation_id, created_at DESC);
