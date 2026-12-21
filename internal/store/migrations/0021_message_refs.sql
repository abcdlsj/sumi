-- Structured references a message points at (earlier messages, tasks, artifacts), shown above
-- the body instead of being spelled out inline. JSON array of {kind, id, ...}; empty for most rows.
ALTER TABLE messages ADD COLUMN refs_json TEXT NOT NULL DEFAULT '';
