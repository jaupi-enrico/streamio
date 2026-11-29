-- ============================================================
-- 011_audit_log.sql
--
-- A record of who changed what on this server: admin actions (settings, the
-- library, sign-up policy, invites) and account creation/deletion. Append-only
-- by convention — nothing in the app updates a row; old ones are pruned by age
-- (AUDIT_RETENTION_DAYS, see services/audit.service.ts).
--
-- `actor_email` is kept next to `actor_id` because the account can be deleted
-- later, and "who did this" should still read as a name rather than a NULL.
-- `meta` holds the few facts worth keeping (a title's name, a setting's new
-- value) and never a secret — see redact() in the service.
-- ============================================================

CREATE TABLE IF NOT EXISTS audit_log (
  id           BIGSERIAL   PRIMARY KEY,
  at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_id     UUID,
  actor_email  TEXT,
  action       TEXT        NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  ip           TEXT,
  meta         JSONB
);

CREATE INDEX IF NOT EXISTS audit_log_at_idx     ON audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_log_action_idx ON audit_log (action, at DESC);
