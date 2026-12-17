-- Per-turn token usage reported by the Computer after each agent turn.
CREATE TABLE IF NOT EXISTS agent_turn_usage (
  space_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT 'completed',
  ended_at TEXT NOT NULL,
  PRIMARY KEY (member_id, turn_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_turn_usage_member_time
  ON agent_turn_usage (space_id, member_id, ended_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_turn_usage_ended
  ON agent_turn_usage (ended_at);
