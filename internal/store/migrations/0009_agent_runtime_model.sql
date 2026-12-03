-- Persist the effective runtime model observed by the agent's CLI driver (e.g. gpt-5.6-sol, claude-opus-4-6).
ALTER TABLE agents ADD COLUMN runtime_model TEXT NOT NULL DEFAULT '';
