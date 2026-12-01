-- Allow reusing display names of retired members within the same Space.
DROP INDEX idx_members_space_name;
CREATE UNIQUE INDEX idx_members_space_name ON members(space_id, lower(display_name)) WHERE retired_at IS NULL;
