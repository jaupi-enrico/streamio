-- ============================================================
-- 008_media_tracks.sql
--
-- What the transcoder learned about an upload, kept so the admin page can
-- show it and the player's track menus have something to be built from.
--
--   media_info  ffprobe's streams, reduced to what is shown (codec, size,
--               languages, channels). NULL for a file transcoded before
--               this migration — retry re-probes it.
--   size_bytes  size of the upload as received, since the original is
--               deleted once the encode succeeds.
--
-- local_subtitles holds one row per WebVTT track that is listed in a file's
-- master playlist. `embedded` rows are extracted from the upload by the
-- transcoder; `upload` rows are sidecar files an admin attached later.
-- ============================================================

ALTER TABLE local_media_files
  ADD COLUMN IF NOT EXISTS media_info JSONB,
  ADD COLUMN IF NOT EXISTS size_bytes BIGINT;

CREATE TABLE IF NOT EXISTS local_subtitles (
  id        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id   UUID        NOT NULL REFERENCES local_media_files(id) ON DELETE CASCADE,
  -- BCP-47-ish language tag ("it", "eng", "pt-BR"); free text because it is
  -- whatever the source muxer or the admin typed.
  lang      TEXT        NOT NULL DEFAULT 'und',
  label     TEXT        NOT NULL,
  source    TEXT        NOT NULL,
  position  INTEGER     NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT local_subtitles_source_check CHECK (source IN ('embedded', 'upload'))
);

CREATE INDEX IF NOT EXISTS idx_local_subtitles_file_id ON local_subtitles (file_id, position);
