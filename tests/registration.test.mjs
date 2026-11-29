#!/usr/bin/env node
/**
 * Integration test for `RegistrationService` against a real, migrated database.
 *
 * The property that matters is that an invite's last use goes to exactly one
 * person: `authorize` takes the use in one UPDATE, so two sign-ups racing for
 * it can't both win. A check-then-increment version passes every single-request
 * test and still lets a one-use code create two accounts. Skips without
 * DATABASE_URL.
 *
 * Usage:   DATABASE_URL=postgres://… npm run test:invites
 */
import assert from "node:assert/strict";

if (!process.env.DATABASE_URL) {
  console.log("SKIP  DATABASE_URL is not set");
  process.exit(0);
}

const { Database } = await import("../dist/database/db.js");
const { RegistrationService } = await import("../dist/services/registration.service.js");
const { RegistrationError } = await import("../dist/auth/invites.js");

const db = new Database();
const svc = new RegistrationService(db);
let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}
const code = (e) => (e instanceof RegistrationError ? e.code : `not a RegistrationError: ${e}`);
const rejects = async (p, expected) => {
  try {
    await p;
  } catch (e) {
    assert.equal(code(e), expected);
    return;
  }
  assert.fail(`expected ${expected}, but it was allowed`);
};

const originalEnv = process.env.REGISTRATION_MODE;
const before = await db.one(`SELECT value FROM app_settings WHERE key = 'registration'`);

try {
  await db.query(`DELETE FROM app_settings WHERE key = 'registration'`);
  delete process.env.REGISTRATION_MODE;

  await test("with nothing configured, sign-up is open", async () => {
    assert.equal(await svc.getMode(), "open");
    assert.deepEqual(await svc.authorize(undefined), { inviteId: null });
  });

  await test("REGISTRATION_MODE applies until a mode is saved, which then wins", async () => {
    process.env.REGISTRATION_MODE = "closed";
    assert.equal(await svc.getMode(), "closed");
    await svc.setMode("open");
    assert.equal(await svc.getMode(), "open");
    delete process.env.REGISTRATION_MODE;
  });

  await test("an unknown REGISTRATION_MODE falls back to open rather than locking everyone out", async () => {
    await db.query(`DELETE FROM app_settings WHERE key = 'registration'`);
    process.env.REGISTRATION_MODE = "sideways";
    assert.equal(await svc.getMode(), "open");
    delete process.env.REGISTRATION_MODE;
  });

  await test("closed refuses everyone, invite or not", async () => {
    await svc.setMode("closed");
    const inv = await svc.createInvite("admin@test", { maxUses: 5, expiresInDays: null, note: null });
    await rejects(svc.authorize(undefined), "REGISTRATION_CLOSED");
    await rejects(svc.authorize(inv.code), "REGISTRATION_CLOSED");
    assert.equal((await db.one(`SELECT uses FROM invite_codes WHERE id = $1`, [inv.id])).uses, 0, "a refused sign-up must not spend the code");
  });

  await svc.setMode("invite");

  await test("invite mode wants a code, and an unknown one is invalid", async () => {
    await rejects(svc.authorize(undefined), "INVITE_REQUIRED");
    await rejects(svc.authorize(""), "INVITE_REQUIRED");
    await rejects(svc.authorize("ZZZZZ-ZZZZZ"), "INVITE_INVALID");
  });

  await test("a code works however it was typed, and is spent", async () => {
    const inv = await svc.createInvite("admin@test", { maxUses: 2, expiresInDays: 7, note: "friends" });
    const typed = inv.code.toLowerCase().replace("-", " ");
    const grant = await svc.authorize(typed);
    assert.equal(grant.inviteId, inv.id);
    assert.equal((await db.one(`SELECT uses FROM invite_codes WHERE id = $1`, [inv.id])).uses, 1);
  });

  await test("a one-use code cannot be spent twice, even by simultaneous requests", async () => {
    const inv = await svc.createInvite("admin@test", { maxUses: 1, expiresInDays: null, note: null });
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => svc.authorize(inv.code)));
    const won = results.filter((r) => r.status === "fulfilled").length;
    assert.equal(won, 1, `${won} of 12 racing sign-ups got the single use`);
    assert.equal((await db.one(`SELECT uses FROM invite_codes WHERE id = $1`, [inv.id])).uses, 1);
  });

  await test("a multi-use code stops at its limit", async () => {
    const inv = await svc.createInvite("admin@test", { maxUses: 3, expiresInDays: null, note: null });
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => svc.authorize(inv.code)));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
  });

  await test("a refund gives the use back, and never goes below zero", async () => {
    const inv = await svc.createInvite("admin@test", { maxUses: 1, expiresInDays: null, note: null });
    const grant = await svc.authorize(inv.code);
    await rejects(svc.authorize(inv.code), "INVITE_INVALID");
    await svc.refund(grant);
    await svc.refund(grant);
    await svc.refund(grant);
    assert.equal((await db.one(`SELECT uses FROM invite_codes WHERE id = $1`, [inv.id])).uses, 0);
    await svc.authorize(inv.code); // usable again
  });

  await test("an expired code is invalid", async () => {
    const inv = await svc.createInvite("admin@test", { maxUses: 1, expiresInDays: 1, note: null });
    await db.query(`UPDATE invite_codes SET expires_at = now() - interval '1 second' WHERE id = $1`, [inv.id]);
    await rejects(svc.authorize(inv.code), "INVITE_INVALID");
  });

  await test("a revoked code is invalid", async () => {
    const inv = await svc.createInvite("admin@test", { maxUses: 5, expiresInDays: null, note: null });
    assert.equal(await svc.revokeInvite(inv.id), true);
    await rejects(svc.authorize(inv.code), "INVITE_INVALID");
    assert.equal(await svc.revokeInvite("00000000-0000-0000-0000-000000000000"), false);
  });

  await test("the invite list reports each code's status", async () => {
    const statuses = new Set((await svc.listInvites()).map((i) => i.status));
    for (const s of ["active", "used-up", "expired", "revoked"]) assert.ok(statuses.has(s), `no ${s} invite listed`);
  });

  await test("open mode ignores a supplied code and doesn't spend it", async () => {
    await svc.setMode("open");
    const inv = await svc.createInvite("admin@test", { maxUses: 1, expiresInDays: null, note: null });
    assert.deepEqual(await svc.authorize(inv.code), { inviteId: null });
    assert.equal((await db.one(`SELECT uses FROM invite_codes WHERE id = $1`, [inv.id])).uses, 0);
  });
} finally {
  await db.query(`DELETE FROM invite_codes WHERE created_by = 'admin@test'`);
  await db.query(`DELETE FROM app_settings WHERE key = 'registration'`);
  if (before) {
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('registration', $1)`, [JSON.stringify(before.value)]);
  }
  if (originalEnv === undefined) delete process.env.REGISTRATION_MODE;
  else process.env.REGISTRATION_MODE = originalEnv;
  await db.close();
}

console.log(failures ? `\n${failures} test(s) failed` : "\nall tests passed");
process.exit(failures ? 1 : 0);
