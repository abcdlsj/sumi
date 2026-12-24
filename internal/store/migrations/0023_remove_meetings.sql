-- Meeting transcription was removed. Clear its rows; the tables stay so older binaries
-- and the 0020 migration remain consistent. The meeting cards and end notices are
-- soft-deleted so they drop out of channels, threads, unread counts, and search.
DELETE FROM meeting_segments;
DELETE FROM meetings;
UPDATE messages
   SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE action_kind IN ('meeting', 'meeting_ended')
   AND deleted_at IS NULL;
