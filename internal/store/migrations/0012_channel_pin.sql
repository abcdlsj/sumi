ALTER TABLE conversation_states ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
ALTER TABLE conversation_states ADD COLUMN pinned_at TEXT;
