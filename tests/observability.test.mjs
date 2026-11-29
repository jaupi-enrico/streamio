#!/usr/bin/env node
/**
 * Tests for the audit log and the metrics registry.
 *
 * Two things here fail without anyone noticing, which is why they are pinned:
 *  - redaction. A caller that hands "the request body" to the audit log by habit
 *    must not be able to put a hosting point's shared secret or an invite code
 *    into a table many admins can read;
 *  - metric labels. A raw path as a label makes one series per show id, and the
 *    scrape grows until it falls over.
 * The audit-table tests need DATABASE_URL (a migrated database) and are skipped
 * without it; everything else runs anywhere.
 */
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

const { redact, AuditService, auditMutations, auditRetentionDays } = await import("../dist/services/audit.service.js");
const metrics = await import("../dist/services/metrics.service.js");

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

// ── redaction ─────────────────────────────────────────────────

await test("secret-looking keys are replaced, others kept", () => {
  const out = redact({ name: "Peer", shared_secret: "s3cret", password: "pw", invite_code: "ABCDE-FGHJK", url: "https://x" });
  assert.equal(out.name, "Peer");
  assert.equal(out.url, "https://x");
  for (const k of ["shared_secret", "password", "invite_code"]) assert.equal(out[k], "[redacted]", k);
});

await test("redaction reaches nested objects and arrays", () => {
  const out = redact({ body: { api_key: "k", nested: { authorization: "Bearer x", ok: 1, deeper: { x: { y: 1 } } } }, list: [{ token: "t" }] });
  assert.equal(out.body.api_key, "[redacted]");
  assert.equal(out.body.nested.authorization, "[redacted]");
  assert.equal(out.body.nested.ok, 1);
  assert.equal(out.body.nested.deeper, "[nested]"); // depth is capped rather than followed forever
  assert.equal(out.list[0].token, "[redacted]");
});

await test("long strings are cut and big arrays trimmed", () => {
  const out = redact({ text: "x".repeat(1000), items: Array.from({ length: 100 }, (_, i) => i) });
  assert.ok(out.text.length <= 301 && out.text.endsWith("…"));
  assert.equal(out.items.length, 20);
});

await test("redact copes with null, primitives and cycles of depth", () => {
  assert.equal(redact(null), null);
  assert.equal(redact(undefined), null);
  assert.equal(redact(5), 5);
  const a = {};
  a.self = { again: { deeper: a } };
  assert.doesNotThrow(() => JSON.stringify(redact(a)));
});

await test("AUDIT_RETENTION_DAYS falls back rather than deleting everything", () => {
  const saved = process.env.AUDIT_RETENTION_DAYS;
  for (const [v, want] of [[undefined, 180], ["", 180], ["0", 180], ["-5", 180], ["abc", 180], ["1.5", 180], ["30", 30]]) {
    if (v === undefined) delete process.env.AUDIT_RETENTION_DAYS;
    else process.env.AUDIT_RETENTION_DAYS = v;
    assert.equal(auditRetentionDays(), want, String(v));
  }
  if (saved === undefined) delete process.env.AUDIT_RETENTION_DAYS;
  else process.env.AUDIT_RETENTION_DAYS = saved;
});

// ── metrics ───────────────────────────────────────────────────

await test("the route label is the template, not the raw path", () => {
  assert.equal(metrics.routeLabel({ route: { path: "/watchlist/:provider/:showId" }, baseUrl: "/api/account", path: "/watchlist/local/local-movie-123" }),
    "/api/account/watchlist/:provider/:showId");
  assert.equal(metrics.routeLabel({ route: { path: "/" }, baseUrl: "/api/playlists", path: "/" }), "/api/playlists");
  assert.equal(metrics.routeLabel({ route: undefined, baseUrl: "", path: "/assets/index-abc123.js" }), "unmatched");
});

await test("http metrics count by template and status, and expose a histogram", async () => {
  const app = express();
  app.use(metrics.httpMetrics());
  app.get("/things/:id", (req, res) => res.json({ id: req.params.id }));
  app.get("/boom", (_req, res) => res.status(500).end());
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const id of ["a1", "b2", "c3"]) await fetch(`${base}/things/${id}`);
    await fetch(`${base}/boom`);
    await fetch(`${base}/nothing/here/${Math.random()}`);
    await new Promise((r) => setTimeout(r, 50));
    const { body, contentType } = await metrics.renderMetrics();
    assert.match(contentType, /text\/plain|openmetrics/);
    assert.match(body, /streamio_http_requests_total\{method="GET",route="\/things\/:id",status="200"\} 3/);
    assert.match(body, /route="\/boom",status="500"\} 1/);
    assert.match(body, /route="unmatched",status="404"\} 1/);
    assert.ok(!/a1|b2|c3/.test(body.split("\n").filter((l) => l.startsWith("streamio_http")).join("\n")), "raw ids leaked into labels");
    assert.match(body, /streamio_http_request_duration_seconds_bucket\{/);
    assert.match(body, /streamio_process_cpu|streamio_nodejs/, "default process metrics missing");
  } finally {
    server.close();
  }
});

await test("cache and proxy counters feed the summary", async () => {
  const before = await metrics.metricsSummary();
  metrics.recordCacheResult("hit");
  metrics.recordCacheResult("hit");
  metrics.recordCacheResult("stale");
  metrics.recordCacheResult("miss");
  metrics.recordCastProxyRetry("timeout");
  const after = await metrics.metricsSummary();
  assert.equal(after.cache.hits - before.cache.hits, 2);
  assert.equal(after.cache.stale - before.cache.stale, 1);
  assert.equal(after.cache.misses - before.cache.misses, 1);
  assert.equal(after.castProxyRetries - before.castProxyRetries, 1);
  assert.ok(after.uptimeSeconds >= 0 && after.memoryBytes > 0);
});

// ── audit log against a database ──────────────────────────────

if (!process.env.DATABASE_URL) {
  console.log("SKIP  audit-table tests (DATABASE_URL is not set)");
} else {
  const { Database } = await import("../dist/database/db.js");
  const db = new Database();
  const audit = new AuditService(db);
  const tag = `obs-test-${Date.now()}`;
  try {
    await test("record stores the actor, target and redacted meta", async () => {
      await audit.record({ id: null, email: "admin@test", ip: "203.0.113.9" }, `${tag}.create`, { type: "thing", id: "42" }, { name: "x", shared_secret: "leak-me" });
      const row = await db.one(`SELECT * FROM audit_log WHERE action = $1`, [`${tag}.create`]);
      assert.equal(row.actor_email, "admin@test");
      assert.equal(row.ip, "203.0.113.9");
      assert.equal(row.target_id, "42");
      assert.equal(row.meta.name, "x");
      assert.equal(row.meta.shared_secret, "[redacted]");
      assert.ok(!JSON.stringify(row).includes("leak-me"));
    });

    await test("record never throws, even when the insert fails", async () => {
      const broken = new AuditService({ query: async () => { throw new Error("db down"); } });
      const log = console.error;
      console.error = () => {};
      try {
        await assert.doesNotReject(broken.record({ id: null }, "x.y"));
      } finally {
        console.error = log;
      }
    });

    await test("list pages newest-first and filters by action prefix", async () => {
      for (let i = 0; i < 5; i++) await audit.record({ id: null, email: "a@test" }, `${tag}.page`, { type: "t", id: String(i) });
      const first = await audit.list({ limit: 2, actionPrefix: `${tag}.page` });
      assert.deepEqual(first.entries.map((e) => e.target_id), ["4", "3"]);
      assert.ok(first.nextBefore);
      const second = await audit.list({ limit: 2, before: Number(first.nextBefore), actionPrefix: `${tag}.page` });
      assert.deepEqual(second.entries.map((e) => e.target_id), ["2", "1"]);
      const last = await audit.list({ limit: 2, before: Number(second.nextBefore), actionPrefix: `${tag}.page` });
      assert.deepEqual(last.entries.map((e) => e.target_id), ["0"]);
      assert.equal(last.nextBefore, null);
      assert.equal((await audit.list({ limit: 10, actionPrefix: `${tag}.nomatch` })).entries.length, 0);
    });

    await test("a LIKE wildcard in the filter is not a wildcard", async () => {
      // "%" would match everything if the prefix were interpolated as a pattern.
      const all = await audit.list({ limit: 5, actionPrefix: "%" });
      assert.equal(all.entries.length, 0);
    });

    await test("prune removes only what is older than the cut-off", async () => {
      await db.query(`UPDATE audit_log SET at = now() - interval '200 days' WHERE action = $1`, [`${tag}.create`]);
      const removed = await audit.prune(180);
      assert.ok(removed >= 1);
      assert.equal((await db.all(`SELECT 1 FROM audit_log WHERE action = $1`, [`${tag}.create`])).length, 0);
      assert.equal((await db.all(`SELECT 1 FROM audit_log WHERE action = $1`, [`${tag}.page`])).length, 5);
    });

    await test("the middleware logs successful mutations once and skips the rest", async () => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.user = { sub: null, email: "mw@test" }; next(); });
      app.use(auditMutations(audit, tag, /^\/noisy$/));
      app.get("/read", (_req, res) => res.json({}));
      app.put("/items/:id", (_req, res) => res.json({ ok: true }));
      app.post("/fails", (_req, res) => res.status(400).json({}));
      app.post("/noisy", (_req, res) => res.json({}));
      app.post("/raw", express.raw({ type: () => true }), (_req, res) => res.json({}));
      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const json = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "T", shared_secret: "no" }) };
      try {
        await fetch(`${base}/read`);
        await fetch(`${base}/items/7`, json);
        await fetch(`${base}/fails`, { ...json, method: "POST" });
        await fetch(`${base}/noisy`, { ...json, method: "POST" });
        await fetch(`${base}/raw`, { method: "POST", body: Buffer.from("binary-subtitle-bytes") });
        await new Promise((r) => setTimeout(r, 300));
      } finally {
        server.close();
      }
      const rows = await db.all(`SELECT action, target_id, actor_email, meta FROM audit_log WHERE action LIKE $1 ORDER BY id`, [`${tag}.%`]);
      const actions = rows.map((r) => r.action).filter((a) => !a.startsWith(`${tag}.page`) && !a.startsWith(`${tag}.create`));
      assert.deepEqual(actions, [`${tag}.put /items/:id`, `${tag}.post /raw`]);
      const put = rows.find((r) => r.action.endsWith("/items/:id"));
      assert.equal(put.target_id, "7");
      assert.equal(put.actor_email, "mw@test");
      assert.equal(put.meta.body.title, "T");
      assert.equal(put.meta.body.shared_secret, "[redacted]");
      const raw = rows.find((r) => r.action.endsWith("/raw"));
      assert.ok(!JSON.stringify(raw.meta ?? {}).includes("binary"), "a binary body was stored");
    });
  } finally {
    await db.query(`DELETE FROM audit_log WHERE action LIKE $1`, [`${tag}.%`]);
    await db.close();
  }
}

console.log(failures ? `\n${failures} test(s) failed` : "\nall tests passed");
process.exit(failures ? 1 : 0);
