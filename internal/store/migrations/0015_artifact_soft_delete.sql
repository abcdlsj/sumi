-- Soft delete for Artifacts so deleted documents (including agent deletions) are preserved in Trash for humans.
ALTER TABLE artifacts ADD COLUMN deleted_at TEXT;
ALTER TABLE artifacts ADD COLUMN deleted_by_member_id TEXT REFERENCES members(id) ON DELETE SET NULL;

DROP INDEX idx_artifacts_space_slug;
CREATE UNIQUE INDEX idx_artifacts_space_slug ON artifacts(space_id, lower(slug)) WHERE deleted_at IS NULL;
CREATE INDEX idx_artifacts_space_deleted ON artifacts(space_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
