-- Live meeting transcripts. Segments live outside messages so a transcript never floods
-- unread counts, mentions, or agent wakes; only the meeting card and its end notice are messages.
CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  card_message_id TEXT NOT NULL,
  title TEXT NOT NULL,
  started_by_member_id TEXT NOT NULL REFERENCES members(id),
  agent_member_id TEXT REFERENCES members(id),
  capture TEXT NOT NULL DEFAULT 'mic',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  status TEXT NOT NULL DEFAULT 'recording',
  segment_count INTEGER NOT NULL DEFAULT 0,
  artifact_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_meetings_conversation ON meetings(conversation_id);
CREATE INDEX IF NOT EXISTS idx_meetings_channel ON meetings(channel_id, started_at DESC);

CREATE TABLE IF NOT EXISTS meeting_segments (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  source TEXT NOT NULL,
  speaker TEXT NOT NULL DEFAULT '',
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (meeting_id, seq)
);
