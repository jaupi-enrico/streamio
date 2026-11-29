// registration.service.ts
//
// Who may create an account: open to anyone, only with an invite code, or
// closed. The mode is an admin setting (app_settings 'registration'), with
// REGISTRATION_MODE as the value before one has been saved. Existing accounts
// are never affected — this only gates *new* ones, whether by email and
// password or by signing in with a provider for the first time.
import type { Database } from "../database/db.js";
import {
  RegistrationError,
  generateInviteCode,
  inviteStatus,
  isRegistrationMode,
  normalizeInviteCode,
  type InviteStatus,
  type RegistrationMode,
} from "../auth/invites.js";

export interface InviteRow {
  id: string;
  code: string;
  note: string | null;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  max_uses: number;
  uses: number;
  revoked: boolean;
}

/** What `authorize` hands back so the caller can undo or record the use. */
export interface RegistrationGrant {
  inviteId: string | null;
}

export class RegistrationService {
  constructor(private db: Database) {}

  async getMode(): Promise<RegistrationMode> {
    const row = await this.db.one<{ value: { mode?: unknown } }>(
      `SELECT value FROM app_settings WHERE key = 'registration'`,
    );
    if (isRegistrationMode(row?.value?.mode)) return row.value.mode;
    const env = process.env.REGISTRATION_MODE?.trim().toLowerCase();
    return isRegistrationMode(env) ? env : "open";
  }

  async setMode(mode: RegistrationMode): Promise<void> {
    await this.db.query(
      `INSERT INTO app_settings (key, value) VALUES ('registration', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({ mode })],
    );
  }

  /**
   * Gate for a *new* account. Throws `RegistrationError` unless it may go
   * ahead; in invite mode the code's use is taken in this same statement, so
   * two people racing for the last use can't both get it. Callers undo it with
   * `refund` if the account then fails to be created.
   */
  async authorize(inviteCode: unknown): Promise<RegistrationGrant> {
    const mode = await this.getMode();
    if (mode === "open") return { inviteId: null };
    if (mode === "closed") throw new RegistrationError("REGISTRATION_CLOSED");

    const code = normalizeInviteCode(inviteCode);
    if (!code) throw new RegistrationError("INVITE_REQUIRED");

    const taken = await this.db.one<{ id: string }>(
      `UPDATE invite_codes SET uses = uses + 1
        WHERE code = $1 AND NOT revoked AND uses < max_uses
          AND (expires_at IS NULL OR expires_at > now())
        RETURNING id`,
      [code],
    );
    if (!taken) throw new RegistrationError("INVITE_INVALID");
    return { inviteId: taken.id };
  }

  async refund(grant: RegistrationGrant): Promise<void> {
    if (!grant.inviteId) return;
    await this.db.query(`UPDATE invite_codes SET uses = GREATEST(uses - 1, 0) WHERE id = $1`, [grant.inviteId]);
  }

  async recordRedemption(grant: RegistrationGrant, userId: string): Promise<void> {
    if (!grant.inviteId) return;
    await this.db.query(`INSERT INTO invite_redemptions (invite_id, user_id) VALUES ($1, $2)`, [grant.inviteId, userId]);
  }

  // ── Admin: invites ──────────────────────────────────────────

  async listInvites(): Promise<(InviteRow & { status: InviteStatus })[]> {
    const rows = await this.db.all<InviteRow>(
      `SELECT id, code, note, created_by, created_at, expires_at, max_uses, uses, revoked
         FROM invite_codes ORDER BY created_at DESC LIMIT 200`,
    );
    const now = new Date();
    return rows.map((r) => ({ ...r, status: inviteStatus(r, now) }));
  }

  async createInvite(
    createdBy: string,
    opts: { maxUses: number; expiresInDays: number | null; note: string | null },
  ): Promise<InviteRow> {
    // A collision on a 49-bit code is astronomically unlikely, but the column
    // is UNIQUE, so one retry costs nothing and removes the failure mode.
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await this.db.one<InviteRow>(
        `INSERT INTO invite_codes (code, note, created_by, expires_at, max_uses)
         VALUES ($1, $2, $3, CASE WHEN $4::int IS NULL THEN NULL ELSE now() + make_interval(days => $4::int) END, $5)
         ON CONFLICT (code) DO NOTHING
         RETURNING id, code, note, created_by, created_at, expires_at, max_uses, uses, revoked`,
        [generateInviteCode(), opts.note, createdBy, opts.expiresInDays, opts.maxUses],
      );
      if (row) return row;
    }
    throw new Error("Could not generate a unique invite code.");
  }

  async revokeInvite(id: string): Promise<boolean> {
    const rows = await this.db.all(`UPDATE invite_codes SET revoked = true WHERE id = $1 RETURNING id`, [id]);
    return rows.length > 0;
  }
}
