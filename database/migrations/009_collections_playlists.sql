-- ============================================================
-- 009_collections_playlists.sql
--
-- Two ways of grouping titles:
--
--   Collections  curated by an admin, server-wide, shown as rows on the home
--                page after "Recently added" (e.g. "Christmas", "Marvel order").
--                They hold local titles, so they point at local_titles and go
--                away with the title.
--
--   Playlists    per-user, private, ordered. They hold {provider, show_id}
--                like watchlist/favorites, so they can mix sources and are
--                resolved to titles by the client the same way.
-- ============================================================

CREATE TABLE IF NOT EXISTS local_collections (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT        NOT NULL,
  description TEXT,
  position    INTEGER     NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS local_collection_items (
  collection_id UUID    NOT NULL REFERENCES local_collections (id) ON DELETE CASCADE,
  title_id      UUID    NOT NULL REFERENCES local_titles (id)      ON DELETE CASCADE,
  position      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, title_id)
);

CREATE INDEX IF NOT EXISTS idx_local_collection_items_order
  ON local_collection_items (collection_id, position);

CREATE TABLE IF NOT EXISTS playlists (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name        TEXT        NOT NULL,
  description TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS playlists_user_idx ON playlists (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS playlist_items (
  playlist_id UUID        NOT NULL REFERENCES playlists (id) ON DELETE CASCADE,
  provider    TEXT        NOT NULL,
  show_id     TEXT        NOT NULL,
  position    INTEGER     NOT NULL DEFAULT 0,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (playlist_id, provider, show_id)
);

CREATE INDEX IF NOT EXISTS playlist_items_order_idx ON playlist_items (playlist_id, position);
