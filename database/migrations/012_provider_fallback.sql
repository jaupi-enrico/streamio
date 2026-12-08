-- Backup providers: when a source is admin-disabled, titles saved under it are
-- found again on the backup source by name.
--
-- The blocked source can no longer be asked what a saved title was called —
-- library rows are only (provider, show_id) — so every successful details
-- fetch leaves a small snapshot here to search the backup with later.
CREATE TABLE IF NOT EXISTS provider_title_snapshots (
  provider       TEXT        NOT NULL,
  show_id        TEXT        NOT NULL,
  kind           TEXT        NOT NULL CHECK (kind IN ('movie', 'tv')),
  title          TEXT        NOT NULL,
  original_title TEXT,
  year           INT,
  imdb_id        TEXT,
  poster         TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, show_id)
);

-- Which title on the backup stands in for a title of the blocked source.
-- `backup_show_id` NULL records "searched, nothing matched", so an unmatched
-- title is not searched again on every request (retried after a short age).
CREATE TABLE IF NOT EXISTS provider_title_map (
  provider        TEXT        NOT NULL,
  show_id         TEXT        NOT NULL,
  backup_provider TEXT        NOT NULL,
  backup_show_id  TEXT,
  score           REAL,
  matched_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, show_id, backup_provider)
);
