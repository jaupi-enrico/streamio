#!/usr/bin/env node
/**
 * Unit tests for invite codes (`auth/invites.ts`): how a code is generated,
 * how a typed code is matched to an issued one, and when an issued code stops
 * being usable. The rules that touch the database (atomic consumption) are
 * covered by `registration.test.mjs`.
 */
import assert from "node:assert/strict";
import {
  REGISTRATION_MESSAGES,
  RegistrationError,
  generateInviteCode,
  inviteStatus,
  isRegistrationMode,
  normalizeInviteCode,
} from "../dist/auth/invites.js";

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

test("a generated code is XXXXX-XXXXX from the unambiguous alphabet", () => {
  for (let i = 0; i < 500; i++) {
    const code = generateInviteCode();
    assert.match(code, /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/, code);
    assert.ok(!/[01OIL]/.test(code), `look-alike character in ${code}`);
  }
});

test("generated codes do not repeat", () => {
  const seen = new Set();
  for (let i = 0; i < 5000; i++) seen.add(generateInviteCode());
  assert.equal(seen.size, 5000);
});

test("every alphabet letter turns up (no letter is unreachable)", () => {
  const seen = new Set();
  for (let i = 0; i < 3000; i++) for (const c of generateInviteCode()) seen.add(c);
  seen.delete("-");
  assert.equal(seen.size, 31);
});

test("normalizing accepts case, spaces and a missing dash", () => {
  const canonical = "ABCDE-FGHJK";
  for (const typed of ["ABCDE-FGHJK", "abcde-fghjk", "  abcde fghjk ", "ABCDEFGHJK", "abcde_fghjk", "ABCDE–FGHJK"]) {
    assert.equal(normalizeInviteCode(typed), canonical, JSON.stringify(typed));
  }
});

test("normalizing never throws on odd input", () => {
  assert.equal(normalizeInviteCode(undefined), "");
  assert.equal(normalizeInviteCode(null), "");
  assert.equal(normalizeInviteCode(42), "");
  assert.equal(normalizeInviteCode({}), "");
  assert.equal(normalizeInviteCode("   "), "");
  assert.equal(normalizeInviteCode("!!!"), "");
});

test("a code of the wrong length is left unformatted so it can't match", () => {
  assert.equal(normalizeInviteCode("abc"), "ABC");
  assert.notEqual(normalizeInviteCode("ABCDEFGHJKM"), "ABCDE-FGHJK");
});

const NOW = new Date("2026-06-01T12:00:00Z");
test("invite status follows the same rules the database applies", () => {
  const base = { revoked: false, uses: 0, max_uses: 1, expires_at: null };
  assert.equal(inviteStatus(base, NOW), "active");
  assert.equal(inviteStatus({ ...base, uses: 1 }, NOW), "used-up");
  assert.equal(inviteStatus({ ...base, max_uses: 5, uses: 4 }, NOW), "active");
  assert.equal(inviteStatus({ ...base, revoked: true }, NOW), "revoked");
  assert.equal(inviteStatus({ ...base, expires_at: "2026-05-31T00:00:00Z" }, NOW), "expired");
  assert.equal(inviteStatus({ ...base, expires_at: "2026-06-02T00:00:00Z" }, NOW), "active");
  // Exactly at the expiry instant is already over, matching `expires_at > now()`.
  assert.equal(inviteStatus({ ...base, expires_at: NOW }, NOW), "expired");
  // Revoked outranks everything else.
  assert.equal(inviteStatus({ ...base, revoked: true, uses: 1, expires_at: "2020-01-01" }, NOW), "revoked");
});

test("registration modes are validated", () => {
  for (const m of ["open", "invite", "closed"]) assert.ok(isRegistrationMode(m));
  for (const m of ["", "OPEN", "invited", null, undefined, 1]) assert.ok(!isRegistrationMode(m), String(m));
});

test("a RegistrationError carries a code and a readable message", () => {
  for (const code of Object.keys(REGISTRATION_MESSAGES)) {
    const e = new RegistrationError(code);
    assert.equal(e.code, code);
    assert.equal(e.message, REGISTRATION_MESSAGES[code]);
    assert.ok(e instanceof Error);
  }
});

console.log(failures ? `\n${failures} test(s) failed` : "\nall tests passed");
process.exit(failures ? 1 : 0);
