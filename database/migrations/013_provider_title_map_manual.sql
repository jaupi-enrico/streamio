-- Backup providers: an admin can fix a wrong or missing match by hand.
-- A manual row is authoritative — automatic matching never overwrites it and
-- a manual "no equivalent" (backup_show_id NULL) is not retried.
ALTER TABLE provider_title_map
  ADD COLUMN IF NOT EXISTS manual BOOLEAN NOT NULL DEFAULT FALSE;
