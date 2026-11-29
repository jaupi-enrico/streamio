#!/usr/bin/env node
/**
 * Smoke test for every registered provider slug, discovered from the registry
 * (never hard-coded). Per provider: home, search, then details/episodes/servers
 * of the first result. Each step has its own timeout so one dead upstream can't
 * hang the run. A provider that answers `[]` for a step is a warning, not a
 * failure; a throw or a timeout is a failure.
 *
 * Usage: npm run test:all-providers [-- --only=<slug-prefix>] [--json]
 * Needs DATABASE_URL (Core is built with a db). Hits real upstream sites.
 */
import { Core } from "../dist/core/core.js";
import { Database } from "../dist/database/db.js";

const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith("--only="))?.slice(7);
const jsonOutput = args.includes("--json");
const STEP_MS = 30_000;

const timed = (p, label) =>
  Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${STEP_MS}ms`)), STEP_MS).unref()),
  ]);

async function check(provider, core) {
  const steps = [];
  const step = async (name, fn) => {
    try {
      const v = await timed(fn(), name);
      steps.push({ name, ok: true, empty: Array.isArray(v) && v.length === 0 });
      return v;
    } catch (e) {
      steps.push({ name, ok: false, error: String(e?.message ?? e).slice(0, 200) });
      return undefined;
    }
  };
  const home = await step("home", () => core.getHome(provider));
  const first = home?.flatMap((c) => c.list ?? [])[0];
  const found = await step("search", () => core.search(provider, first?.title?.split(" ")[0] || "a", 1));
  const item = found?.[0] ?? first;
  if (item) {
    const d = await step("details", () => core.getShowDetails(provider, item.id));
    let playable = item.id;
    if (d?.seasons?.length) {
      const eps = await step("episodes", () => core.getEpisodes(provider, d.seasons[0].id));
      playable = eps?.[0]?.id ?? playable;
    }
    await step("servers", () => core.getServers(provider, playable));
  }
  return steps;
}

const db = new Database();
const core = new Core(db);
const providers = core.getListOfProviders().filter((p) => !only || p.startsWith(only));
const report = {};
for (const p of providers) report[p] = await check(p, core);

let failed = 0;
if (jsonOutput) console.log(JSON.stringify(report, null, 2));
else
  for (const [p, steps] of Object.entries(report)) {
    const bad = steps.filter((s) => !s.ok);
    failed += bad.length;
    const warn = steps.filter((s) => s.ok && s.empty).map((s) => s.name);
    console.log(`${bad.length ? "✘" : "✔"} ${p}${warn.length ? `  (empty: ${warn.join(", ")})` : ""}`);
    for (const s of bad) console.log(`    ${s.name}: ${s.error}`);
  }
await db.close();
// Providers may keep refresh timers alive; don't let them hold the process open.
process.exit(failed ? 1 : 0);
