#!/usr/bin/env node
/**
 * Integration test for `PlaylistService` against a real, migrated database.
 *
 * What it pins is the part that fails quietly: every query is scoped to the
 * owner, so playlist ids are guessable-proof only if *each* method checks
 * `user_id`. A method that forgets turns "someone else's playlist" into a
 * working edit instead of a 404. Skips when DATABASE_URL isn't set.
 *
 * Usage:   DATABASE_URL=postgres://… npm run test:playlists
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

if (!process.env.DATABASE_URL) {
  console.log("SKIP  DATABASE_URL is not set");
  process.exit(0);
}

const { Database } = await import("../dist/database/db.js");
const { PlaylistService, MAX_PLAYLISTS_PER_USER } = await import("../dist/services/playlist.service.js");

const db = new Database();
const svc = new PlaylistService(db);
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

const mkUser = async () => {
  const id = randomUUID();
  await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'x')`, [id, `${id}@playlist.test`]);
  return id;
};
const alice = await mkUser();
const bob = await mkUser();

try {
  const pl = await svc.create(alice, "Weekend", "cosy films");
  const item = (n) => ({ provider: "local", show_id: `local-movie-${n}` });

  await test("a new playlist is empty and listed for its owner", async () => {
    assert.equal(pl.item_count, 0);
    assert.deepEqual((await svc.list(alice)).map((p) => p.id), [pl.id]);
  });

  await test("another user sees nothing and can touch nothing", async () => {
    assert.deepEqual(await svc.list(bob), []);
    assert.equal(await svc.get(bob, pl.id), null);
    assert.equal(await svc.update(bob, pl.id, { name: "mine now" }), false);
    assert.equal(await svc.addItem(bob, pl.id, "local", "x"), "not-found");
    assert.equal(await svc.removeItem(bob, pl.id, "local", "x"), false);
    assert.equal(await svc.reorder(bob, pl.id, []), false);
    assert.equal(await svc.remove(bob, pl.id), false);
    assert.equal((await svc.get(alice, pl.id)).playlist.name, "Weekend");
  });

  await test("items append in order, and a repeat is reported, not duplicated", async () => {
    assert.equal(await svc.addItem(alice, pl.id, "local", item(1).show_id), "added");
    assert.equal(await svc.addItem(alice, pl.id, "local", item(2).show_id), "added");
    assert.equal(await svc.addItem(alice, pl.id, "local", item(3).show_id), "added");
    assert.equal(await svc.addItem(alice, pl.id, "local", item(2).show_id), "exists");
    const { items, playlist } = await svc.get(alice, pl.id);
    assert.deepEqual(items.map((i) => i.show_id), [1, 2, 3].map((n) => item(n).show_id));
    assert.equal(playlist.item_count, 3);
  });

  await test("reorder applies the new order", async () => {
    await svc.reorder(alice, pl.id, [item(3), item(1), item(2)]);
    const { items } = await svc.get(alice, pl.id);
    assert.deepEqual(items.map((i) => i.show_id), [3, 1, 2].map((n) => item(n).show_id));
  });

  await test("reorder never deletes: omitted and unknown items are handled", async () => {
    await svc.reorder(alice, pl.id, [item(2), item(99), item(2)]);
    const { items } = await svc.get(alice, pl.id);
    // 2 first (listed), then the omitted ones in their previous relative order; 99 ignored.
    assert.deepEqual(items.map((i) => i.show_id), [2, 3, 1].map((n) => item(n).show_id));
  });

  await test("containing reports which playlists hold a title", async () => {
    const other = await svc.create(alice, "Other", null);
    await svc.addItem(alice, other.id, "local", item(1).show_id);
    const held = await svc.containing(alice, "local", item(1).show_id);
    assert.deepEqual(held.sort(), [pl.id, other.id].sort());
    assert.deepEqual(await svc.containing(bob, "local", item(1).show_id), []);
  });

  await test("removeItem removes just that one", async () => {
    assert.equal(await svc.removeItem(alice, pl.id, "local", item(3).show_id), true);
    assert.equal(await svc.removeItem(alice, pl.id, "local", item(3).show_id), false);
    assert.equal((await svc.get(alice, pl.id)).items.length, 2);
  });

  await test("update changes the name and can clear the description", async () => {
    assert.equal(await svc.update(alice, pl.id, { name: "Friday", description: null }), true);
    const { playlist } = await svc.get(alice, pl.id);
    assert.equal(playlist.name, "Friday");
    assert.equal(playlist.description, null);
    // Omitting description leaves it alone.
    await svc.update(alice, pl.id, { description: "kept" });
    await svc.update(alice, pl.id, { name: "Friday 2" });
    assert.equal((await svc.get(alice, pl.id)).playlist.description, "kept");
  });

  await test("the per-user playlist limit is enforced", async () => {
    const have = (await svc.list(alice)).length;
    for (let i = have; i < MAX_PLAYLISTS_PER_USER; i++) assert.ok(await svc.create(alice, `p${i}`, null));
    assert.equal(await svc.create(alice, "one too many", null), null);
  });

  await test("deleting a playlist deletes its items", async () => {
    assert.equal(await svc.remove(alice, pl.id), true);
    const left = await db.one(`SELECT COUNT(*)::int AS n FROM playlist_items WHERE playlist_id = $1`, [pl.id]);
    assert.equal(left.n, 0);
  });

  await test("deleting the user deletes their playlists", async () => {
    await db.query(`DELETE FROM users WHERE id = $1`, [alice]);
    const left = await db.one(`SELECT COUNT(*)::int AS n FROM playlists WHERE user_id = $1`, [alice]);
    assert.equal(left.n, 0);
  });
} finally {
  await db.query(`DELETE FROM users WHERE email LIKE '%@playlist.test'`);
  await db.close();
}

console.log(failures ? `\n${failures} test(s) failed` : "\nall tests passed");
process.exit(failures ? 1 : 0);
