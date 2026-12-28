ALTER TABLE channel_schedules ADD COLUMN has_check INTEGER NOT NULL DEFAULT 0 CHECK (has_check IN (0, 1));
