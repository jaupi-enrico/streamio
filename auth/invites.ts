// invites.ts — the pure half of invite-only registration: how a code is made,
// how what a person typed is compared to what was issued, and whether an issued
// code can still be used. No database, no clock of its own (`now` is passed in),
// so tests/invites.test.mjs covers it directly.
import crypto from "node:crypto";

export type RegistrationMode = "open" | "invite" | "closed";

export function isRegistrationMode(v: unknown): v is RegistrationMode {
  return v === "open" || v === "invite" || v === "closed";
}

/**
 * No 0/O, 1/I/L: a code is read off a screen or a message and typed back by a
 * person, and a transcription mix-up is a support request for no reason.
 */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const GROUP = 5;
const GROUPS = 2;

/** `XXXXX-XXXXX`: 10 characters of a 31-letter alphabet, ~49 bits. Drawn with
 *  rejection sampling so no letter is likelier than another. */
export function generateInviteCode(): string {
  const limit = 256 - (256 % ALPHABET.length);
  const chars: string[] = [];
  while (chars.length < GROUP * GROUPS) {
    for (const byte of crypto.randomBytes(16)) {
      if (byte < limit && chars.length < GROUP * GROUPS) chars.push(ALPHABET[byte % ALPHABET.length]!);
    }
  }
  const joined = chars.join("");
  return joined.slice(0, GROUP) + "-" + joined.slice(GROUP);
}

/**
 * What was typed → the canonical form: upper-case, letters and digits only. A
 * pasted code with a space, a missing dash or lower case still matches; a
 * stray look-alike character is left for the lookup to reject.
 */
export function normalizeInviteCode(raw: unknown): string {
  const text = typeof raw === "string" ? raw : "";
  const clean = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!clean) return "";
  return clean.length === GROUP * GROUPS ? `${clean.slice(0, GROUP)}-${clean.slice(GROUP)}` : clean;
}

export interface InviteState {
  revoked: boolean;
  uses: number;
  max_uses: number;
  expires_at: Date | string | null;
}

export type InviteStatus = "active" | "revoked" | "expired" | "used-up";

/** Same rules as the SQL in RegistrationService.consume, for display. */
export function inviteStatus(invite: InviteState, now: Date): InviteStatus {
  if (invite.revoked) return "revoked";
  if (invite.expires_at && new Date(invite.expires_at).getTime() <= now.getTime()) return "expired";
  if (invite.uses >= invite.max_uses) return "used-up";
  return "active";
}

export type RegistrationErrorCode = "REGISTRATION_CLOSED" | "INVITE_REQUIRED" | "INVITE_INVALID";

export const REGISTRATION_MESSAGES: Record<RegistrationErrorCode, string> = {
  REGISTRATION_CLOSED: "New sign-ups are closed on this server.",
  INVITE_REQUIRED: "An invite code is required to create an account.",
  INVITE_INVALID: "That invite code isn't valid, or it has already been used up.",
};

export class RegistrationError extends Error {
  constructor(public readonly code: RegistrationErrorCode) {
    super(REGISTRATION_MESSAGES[code]);
  }
}
