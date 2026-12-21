-- Add the 'paused' runtime state (provider quota used up, resumes on its own at resume_at)
-- so it is shown as a quiet wait instead of an error. SQLite cannot alter a CHECK, so rebuild.

CREATE TABLE agents_new (
    member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE RESTRICT,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
    computer_id TEXT REFERENCES computers(id) ON DELETE RESTRICT,
    role_text TEXT NOT NULL,
    driver_kind TEXT NOT NULL CHECK (driver_kind IN ('acp', 'builtin')),
    driver_config_json TEXT NOT NULL DEFAULT '{}',
    runtime_state TEXT NOT NULL DEFAULT 'offline' CHECK (runtime_state IN ('idle', 'working', 'offline', 'error', 'paused')),
    focus_conversation_id TEXT,
    last_error_code TEXT NOT NULL DEFAULT '',
    last_error_detail TEXT NOT NULL DEFAULT '' CHECK (length(last_error_detail) <= 240),
    runtime_state_updated_at TEXT,
    created_at TEXT NOT NULL,
    runtime_model TEXT NOT NULL DEFAULT '',
    avatar_seed TEXT NOT NULL DEFAULT '',
    resume_at TEXT NOT NULL DEFAULT ''
);

INSERT INTO agents_new (member_id, space_id, computer_id, role_text, driver_kind, driver_config_json, runtime_state,
                        focus_conversation_id, last_error_code, last_error_detail, runtime_state_updated_at, created_at,
                        runtime_model, avatar_seed)
SELECT member_id, space_id, computer_id, role_text, driver_kind, driver_config_json, runtime_state,
       focus_conversation_id, last_error_code, last_error_detail, runtime_state_updated_at, created_at,
       runtime_model, avatar_seed
FROM agents;

DROP TABLE agents;
ALTER TABLE agents_new RENAME TO agents;

CREATE INDEX idx_agents_computer ON agents(computer_id);
