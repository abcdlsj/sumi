-- Performance indexes for conversation listing, inbox scans, search, and TTL GC.
CREATE INDEX IF NOT EXISTS idx_conversations_space_archived_kind
    ON conversations(space_id, archived_at, kind);

CREATE INDEX IF NOT EXISTS idx_conversations_parent
    ON conversations(parent_conversation_id)
    WHERE parent_conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_space_created
    ON messages(space_id, created_at DESC, seq DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_events_created
    ON events(created_at);

CREATE INDEX IF NOT EXISTS idx_idempotency_created
    ON idempotency_records(created_at);

-- Trigram FTS5 index over text messages for fast CJK + ASCII substring search.
-- Uses external content='messages' so message bodies are not duplicated on disk.
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    body_markdown,
    content='messages',
    content_rowid='rowid',
    tokenize='trigram'
);

INSERT INTO messages_fts(rowid, body_markdown)
SELECT rowid, body_markdown
FROM messages
WHERE kind = 'text' AND deleted_at IS NULL;

CREATE TRIGGER IF NOT EXISTS messages_fts_ai
AFTER INSERT ON messages
WHEN NEW.kind = 'text' AND NEW.deleted_at IS NULL
BEGIN
    INSERT INTO messages_fts(rowid, body_markdown) VALUES (NEW.rowid, NEW.body_markdown);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad
AFTER DELETE ON messages
WHEN OLD.kind = 'text' AND OLD.deleted_at IS NULL
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body_markdown) VALUES('delete', OLD.rowid, OLD.body_markdown);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au
AFTER UPDATE OF body_markdown, deleted_at, kind ON messages
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body_markdown)
    SELECT 'delete', OLD.rowid, OLD.body_markdown
    WHERE OLD.kind = 'text' AND OLD.deleted_at IS NULL;
    INSERT INTO messages_fts(rowid, body_markdown)
    SELECT NEW.rowid, NEW.body_markdown
    WHERE NEW.kind = 'text' AND NEW.deleted_at IS NULL;
END;
