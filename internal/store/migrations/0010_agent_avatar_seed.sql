-- Persist an optional avatar seed (e.g. curated preset:sprout) for agents; empty falls back to member_id on clients.
ALTER TABLE agents ADD COLUMN avatar_seed TEXT NOT NULL DEFAULT '';
