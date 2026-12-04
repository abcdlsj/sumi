-- Add Space-scoped versioned Artifacts and extend conversations to support artifact comment streams.

CREATE TABLE conversations_new (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL CHECK (kind IN ('public', 'private', 'dm', 'thread', 'task', 'artifact')),
    slug TEXT,
    topic TEXT NOT NULL DEFAULT '',
    parent_conversation_id TEXT REFERENCES conversations_new(id) ON DELETE RESTRICT,
    root_message_id TEXT,
    task_id TEXT,
    artifact_id TEXT,
    next_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
    created_at TEXT NOT NULL,
    archived_at TEXT,
    CHECK ((kind IN ('public', 'private') AND slug IS NOT NULL) OR (kind NOT IN ('public', 'private') AND slug IS NULL)),
    CHECK ((kind = 'thread' AND parent_conversation_id IS NOT NULL AND root_message_id IS NOT NULL) OR kind <> 'thread'),
    CHECK ((kind = 'task' AND parent_conversation_id IS NOT NULL AND task_id IS NOT NULL) OR kind <> 'task'),
    CHECK ((kind = 'artifact' AND artifact_id IS NOT NULL) OR kind <> 'artifact')
);

INSERT INTO conversations_new (id, space_id, kind, slug, topic, parent_conversation_id, root_message_id, task_id, artifact_id, next_seq, created_at, archived_at)
SELECT id, space_id, kind, slug, topic, parent_conversation_id, root_message_id, task_id, NULL, next_seq, created_at, archived_at
FROM conversations;

DROP TABLE conversations;
ALTER TABLE conversations_new RENAME TO conversations;

CREATE UNIQUE INDEX idx_conversations_space_slug ON conversations(space_id, lower(slug)) WHERE slug IS NOT NULL;
CREATE UNIQUE INDEX idx_conversations_thread_root ON conversations(root_message_id) WHERE kind = 'thread';
CREATE UNIQUE INDEX idx_conversations_task ON conversations(task_id) WHERE kind = 'task';
CREATE UNIQUE INDEX idx_conversations_artifact ON conversations(artifact_id) WHERE kind = 'artifact';

CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    channel_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    conversation_id TEXT UNIQUE REFERENCES conversations(id) ON DELETE SET NULL,
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
    body_markdown TEXT NOT NULL DEFAULT '',
    creator_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE RESTRICT,
    updated_by_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_artifacts_space_slug ON artifacts(space_id, lower(slug));
CREATE INDEX idx_artifacts_space_updated ON artifacts(space_id, pinned DESC, updated_at DESC);
CREATE INDEX idx_artifacts_channel ON artifacts(channel_id) WHERE channel_id IS NOT NULL;

CREATE TABLE artifact_revisions (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version >= 1),
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    body_markdown TEXT NOT NULL DEFAULT '',
    change_note TEXT NOT NULL DEFAULT '',
    author_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL,
    UNIQUE (artifact_id, version)
);
CREATE INDEX idx_artifact_revisions_art ON artifact_revisions(artifact_id, version DESC);
