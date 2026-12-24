#!/usr/bin/env node
/**
 * Backup-provider fallback: the title matcher (pure) and the service's rules
 * against an in-memory stand-in for the database and the platform handler —
 * when a backup applies, what it may be set to, and that an unmatched or
 * negative-cached title doesn't search the backup again.
 */
import assert from "node:assert/strict";
import { bestMatch, normalizeTitle, scoreCandidate, titleSimilarity } from "../dist/services/title-match.js";
import { FallbackConfigError, ProviderFallbackService } from "../dist/services/provider-fallback.service.js";

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL  ${name}\n      ${err.stack ?? err.message}`);
  }
}

// ── matcher ─────────────────────────────────────────────────────────────
await test("normalizeTitle drops case, accents, annotations, articles and punctuation", () => {
  assert.equal(normalizeTitle("L'Attacco dei Giganti (ITA)"), "attacco dei giganti");
  assert.equal(normalizeTitle("The Walking Dead [2010]"), "walking dead");
  assert.equal(normalizeTitle("Café & Crème!"), "cafe and creme");
});

await test("similarity: identical after normalising is 1, a different title is low", () => {
  assert.equal(titleSimilarity("Dr. House", "Dr House"), 1);
  assert.ok(titleSimilarity("Naruto", "Naruto Shippuden") < 0.8);
  assert.ok(titleSimilarity("Breaking Bad", "Better Call Saul") < 0.5);
});

await test("kind mismatch and different imdb ids disqualify; a shared imdb id wins outright", () => {
  const want = { title: "Dune", kind: "movie", year: 2021, imdbId: "tt1160419" };
  assert.equal(scoreCandidate(want, { id: "1", title: "Dune", kind: "tv" }), 0);
  assert.equal(scoreCandidate(want, { id: "2", title: "Dune", kind: "movie", imdbId: "tt0087182" }), 0);
  assert.equal(scoreCandidate(want, { id: "3", title: "Totally Different", kind: "movie", imdbId: "TT1160419" }), 1);
});

await test("year breaks a tie between remakes", () => {
  const want = { title: "Dune", kind: "movie", year: 2021 };
  const m = bestMatch(want, [
    { id: "old", title: "Dune", kind: "movie", year: 1984 },
    { id: "new", title: "Dune", kind: "movie", year: 2021 },
  ]);
  assert.equal(m?.candidate.id, "new");
});

await test("nothing above the threshold is no match", () => {
  assert.equal(bestMatch({ title: "Dune", kind: "movie" }, [{ id: "x", title: "Frozen", kind: "movie" }]), null);
});

// ── service, against fakes ───────────────────────────────────────────────
function makeHost({ disabled = [], adult = [], catalogue = {}, shows = {}, library = [], capturable = {} } = {}) {
  const snapshots = new Map();
  const maps = new Map();
  const settings = { provider_fallbacks: {} };
  let searches = 0;

  const db = {
    async query(sql, p = []) {
      if (/INSERT INTO app_settings/.test(sql)) {
        settings.provider_fallbacks = JSON.parse(p[0]);
      } else if (/INSERT INTO provider_title_snapshots/.test(sql)) {
        snapshots.set(`${p[0]}|${p[1]}`, { kind: p[2], title: p[3], original_title: p[4], year: p[5], imdb_id: p[6] });
      } else if (/INSERT INTO provider_title_map/.test(sql)) {
        const k = `${p[0]}|${p[1]}|${p[2]}`;
        const isManual = /manual\s*=\s*TRUE/i.test(sql) || /,\s*TRUE\)/.test(sql);
        // automatic upserts never overwrite a pinned row (WHERE manual = FALSE)
        if (!isManual && maps.get(k)?.manual) return { rows: [] };
        maps.set(k, { backup_show_id: p[3], score: p[4], at: Date.now(), manual: isManual });
      } else if (/DELETE FROM provider_title_map/.test(sql)) {
        maps.delete(`${p[0]}|${p[1]}|${p[2]}`);
      }
      return { rows: [] };
    },
    async one(sql, p = []) {
      if (/SELECT COUNT\(\*\)::text AS n FROM \(/.test(sql)) {
        return { n: String(library.filter((id) => !snapshots.has(`${p[0]}|${id}`)).length) };
      }
      if (/FROM app_settings/.test(sql)) return { value: settings.provider_fallbacks };
      if (/FROM provider_title_snapshots/.test(sql)) return snapshots.get(`${p[0]}|${p[1]}`) ?? null;
      if (/FROM provider_title_map/.test(sql)) {
        const m = maps.get(`${p[0]}|${p[1]}|${p[2]}`);
        return m ? { backup_show_id: m.backup_show_id, score: m.score, manual: !!m.manual, age_ms: Date.now() - m.at } : null;
      }
      return null;
    },
    async all(sql, p = []) {
      if (/SELECT DISTINCT l\.show_id/.test(sql)) {
        return library
          .filter((id) => !snapshots.has(`${p[0]}|${id}`))
          .sort()
          .slice(0, p[1])
          .map((show_id) => ({ show_id }));
      }
      if (/FROM provider_title_map\s+WHERE backup_provider/.test(sql)) {
        return [...maps.entries()]
          .filter(([k, m]) => k.split("|")[2] === p[0] && m.backup_show_id === p[1])
          .map(([k]) => ({ provider: k.split("|")[0], show_id: k.split("|")[1] }));
      }
      return [];
    },
  };

  const host = {
    db,
    getProviderByName: (n) => (["a", "b", "c", "x"].includes(n) ? {} : undefined),
    isProviderDisabled: (n) => disabled.includes(n),
    isAdultProvider: (n) => adult.includes(n),
    getShowDetails: async (provider, id) => shows[`${provider}:${id}`] ?? null,
    searchQuiet: async (provider, q) => {
      searches++;
      return catalogue[provider] ?? [];
    },
    peekShow: async () => null,
    // Reads the source even though it is disabled — what capture relies on.
    captureShow: async (provider, id) => {
      if (!(`${provider}:${id}` in capturable)) throw new Error("unreachable");
      return capturable[`${provider}:${id}`];
    },
  };
  return { host, snapshots, maps, searches: () => searches };
}

const tv = (id, title, extra = {}) => ({ id, title, seasons: [], released: "2019-05-01", ...extra });

await test("backupFor applies only while the source is disabled and the backup is enabled", async () => {
  const { host } = makeHost({ disabled: ["a"] });
  const svc = new ProviderFallbackService(host);
  await svc.set("a", "b");
  assert.equal(svc.backupFor("a"), "b");
  assert.equal(svc.backupFor("b"), null, "enabled source is never substituted");

  const off = makeHost({ disabled: [] });
  const svc2 = new ProviderFallbackService(off.host);
  await svc2.set("a", "b");
  assert.equal(svc2.backupFor("a"), null, "source still enabled");

  const dead = makeHost({ disabled: ["a", "b"] });
  const svc3 = new ProviderFallbackService(dead.host);
  await svc3.set("a", "b");
  assert.equal(svc3.backupFor("a"), null, "a disabled backup never chains onward");
});

await test("set rejects self, unknown and adult/non-adult mismatches; clearing works", async () => {
  const { host } = makeHost({ adult: ["x"] });
  const svc = new ProviderFallbackService(host);
  await assert.rejects(svc.set("a", "a"), FallbackConfigError);
  await assert.rejects(svc.set("a", "nope"), FallbackConfigError);
  await assert.rejects(svc.set("nope", "a"), FallbackConfigError);
  await assert.rejects(svc.set("a", "x"), FallbackConfigError);
  await assert.rejects(svc.set("x", "a"), FallbackConfigError);
  await svc.set("a", "b");
  assert.equal(svc.configuredBackup("a"), "b");
  await svc.set("a", null);
  assert.equal(svc.configuredBackup("a"), null);
});

await test("resolveShow finds the title by name on the backup and remembers the match", async () => {
  const backupShow = tv("b-1", "Attack on Titan");
  const t = makeHost({
    disabled: ["a"],
    catalogue: { b: [tv("b-9", "Something Else"), tv("b-1", "Attack on Titan")] },
    shows: { "b:b-1": backupShow },
  });
  const svc = new ProviderFallbackService(t.host);
  await svc.set("a", "b");
  await svc.snapshot("a", tv("a-1", "Attack on Titan"));

  const r = await svc.resolveShow("a", "a-1");
  assert.equal(r?.provider, "b");
  assert.equal(r?.show.id, "b-1");
  assert.deepEqual(r?.from, { provider: "a", showId: "a-1" });

  const before = t.searches();
  await svc.resolveShow("a", "a-1");
  assert.equal(t.searches(), before, "second request uses the stored match, no new search");
});

await test("an unmatched title is cached as such and not searched again straight away", async () => {
  const t = makeHost({ disabled: ["a"], catalogue: { b: [tv("b-9", "Unrelated")] } });
  const svc = new ProviderFallbackService(t.host);
  await svc.set("a", "b");
  await svc.snapshot("a", tv("a-1", "Attack on Titan"));
  assert.equal(await svc.resolveShow("a", "a-1"), null);
  const n = t.searches();
  assert.equal(await svc.resolveShow("a", "a-1"), null);
  assert.equal(t.searches(), n);
});

await test("a title with no snapshot and nothing cached can't be searched for", async () => {
  const t = makeHost({ disabled: ["a"], catalogue: { b: [tv("b-1", "Attack on Titan")] } });
  const svc = new ProviderFallbackService(t.host);
  await svc.set("a", "b");
  assert.equal(await svc.resolveShow("a", "never-seen"), null);
  assert.equal(t.searches(), 0);
});

await test("capture names every library title of a DISABLED source, counts failures, doesn't loop", async () => {
  const t = makeHost({
    disabled: ["a"],
    library: ["a-1", "a-2", "a-3"],
    capturable: { "a:a-1": tv("a-1", "Attack on Titan"), "a:a-2": tv("a-2", "Naruto") },
  });
  const svc = new ProviderFallbackService(t.host);
  const state = await svc.capture("a");
  assert.equal(state.total, 3);
  assert.equal(state.captured, 2);
  assert.equal(state.failed, 1);
  assert.deepEqual(state.failedIds, ["a-3"]);
  assert.equal(state.running, false);
  assert.ok(t.snapshots.has("a|a-1") && t.snapshots.has("a|a-2") && !t.snapshots.has("a|a-3"));
  assert.equal((await svc.status("a")).missing, 1);
});

await test("a second capture while one runs is refused", async () => {
  const t = makeHost({ disabled: ["a"], library: ["a-1"], capturable: { "a:a-1": tv("a-1", "X") } });
  const svc = new ProviderFallbackService(t.host);
  assert.equal(svc.startCapture("a"), true);
  assert.equal(svc.startCapture("a"), false);
  await svc.capture("a");
});

await test("captured names are what lets a blocked source's title be resolved on the backup", async () => {
  const t = makeHost({
    disabled: ["a"],
    library: ["a-1"],
    capturable: { "a:a-1": tv("a-1", "Attack on Titan") },
    catalogue: { b: [tv("b-1", "Attack on Titan")] },
    shows: { "b:b-1": tv("b-1", "Attack on Titan") },
  });
  const svc = new ProviderFallbackService(t.host);
  await svc.set("a", "b");
  assert.equal(await svc.resolveShow("a", "a-1"), null, "no name yet");
  await svc.capture("a");
  // the earlier miss is negative-cached; clear it as a real admin retry would after the TTL
  t.maps.clear();
  assert.equal((await svc.resolveShow("a", "a-1"))?.show.id, "b-1");
});

await test("a manual pick beats the automatic match and survives a re-resolve", async () => {
  const t = makeHost({
    disabled: ["a"],
    catalogue: { b: [tv("b-1", "Attack on Titan")] },
    shows: { "b:b-1": tv("b-1", "Attack on Titan"), "b:b-7": tv("b-7", "Shingeki no Kyojin") },
  });
  const svc = new ProviderFallbackService(t.host);
  await svc.set("a", "b");
  await svc.snapshot("a", tv("a-1", "Attack on Titan"));
  assert.equal((await svc.resolveShow("a", "a-1"))?.show.id, "b-1");

  await svc.setMapping("a", "a-1", "b-7");
  t.maps.get("a|a-1|b").at -= 60 * 60 * 1000;
  const before = t.searches();
  assert.equal((await svc.resolveShow("a", "a-1"))?.show.id, "b-7");
  assert.equal(t.searches(), before, "a pin is never re-searched");
});

await test("a manual 'no equivalent' is final; reset returns to automatic matching", async () => {
  const t = makeHost({
    disabled: ["a"],
    catalogue: { b: [tv("b-1", "Attack on Titan")] },
    shows: { "b:b-1": tv("b-1", "Attack on Titan") },
  });
  const svc = new ProviderFallbackService(t.host);
  await svc.set("a", "b");
  await svc.snapshot("a", tv("a-1", "Attack on Titan"));
  await svc.setMapping("a", "a-1", null);
  t.maps.get("a|a-1|b").at -= 60 * 60 * 1000; // older than the negative TTL
  assert.equal(await svc.resolveShow("a", "a-1"), null);
  assert.equal(t.searches(), 0);

  await svc.clearMapping("a", "a-1");
  assert.equal((await svc.resolveShow("a", "a-1"))?.show.id, "b-1");
});

await test("counterpart: a configured pair is found both ways, enabled or not", async () => {
  const t = makeHost({
    catalogue: { b: [tv("b-1", "Attack on Titan")] },
    shows: { "b:b-1": tv("b-1", "Attack on Titan") },
  });
  const svc = new ProviderFallbackService(t.host);
  assert.equal(await svc.counterpart("a", "a-1"), null, "no backup configured");
  await svc.set("a", "b");
  await svc.snapshot("a", tv("a-1", "Attack on Titan"));
  assert.deepEqual(await svc.counterpart("a", "a-1"), { provider: "b", showId: "b-1" });
  assert.deepEqual(await svc.counterpart("b", "b-1"), { provider: "a", showId: "a-1" });
  assert.equal(await svc.counterpart("b", "b-9"), null);
  assert.equal(await svc.counterpart("c", "c-1"), null);
});

await test("setMapping rejects a backup id that doesn't exist and needs a configured backup", async () => {
  const t = makeHost({ disabled: ["a"] });
  const svc = new ProviderFallbackService(t.host);
  await assert.rejects(svc.setMapping("a", "a-1", "b-1"), FallbackConfigError);
  await svc.set("a", "b");
  await assert.rejects(svc.setMapping("a", "a-1", "nope"), FallbackConfigError);
  assert.equal(t.maps.size, 0);
});

if (failures) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall passed");
