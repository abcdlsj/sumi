-- Persistent agent tool activity timeline for cross-device history (Mac / iOS).
CREATE TABLE IF NOT EXISTS agent_activity_steps (
  space_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  input TEXT NOT NULL DEFAULT '',
  output TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'done',
  started_at TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  focus_conversation_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (space_id, member_id, step_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_activity_steps_member_time
  ON agent_activity_steps (space_id, member_id, started_at DESC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_activity_steps_updated
  ON agent_activity_steps (updated_at);
