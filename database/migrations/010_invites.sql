-- ============================================================
-- 010_invites.sql
--
-- Registration policy. The mode itself (open | invite | closed) lives in
-- app_settings under 'registration'; this adds the invite codes it hands out.
--
-- A code is a bearer secret, but it is shown back to the admin who made it (to
-- copy a link), so it is stored as typed rather than hashed. The table is
-- admin-only and a code is only worth one sign-up (or `max_uses`), expiring.
-- ============================================================

CREATE TABLE IF NOT EXISTS invite_codes (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  code        TEXT        NOT NULL UNIQUE,
  note        TEXT,
  created_by  TEXT        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ,
  max_uses    INTEGER     NOT NULL DEFAULT 1 CHECK (max_uses > 0),
  uses        INTEGER     NOT NULL DEFAULT 0 CHECK (uses >= 0),
  revoked     BOOLEAN     NOT NULL DEFAULT false
);

-- Who signed up with which code. The user may be deleted later; the record
-- that the code was used stays.
CREATE TABLE IF NOT EXISTS invite_redemptions (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  invite_id    UUID        NOT NULL REFERENCES invite_codes (id) ON DELETE CASCADE,
  user_id      UUID        REFERENCES users (id) ON DELETE SET NULL,
  redeemed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS invite_redemptions_invite_idx ON invite_redemptions (invite_id);
