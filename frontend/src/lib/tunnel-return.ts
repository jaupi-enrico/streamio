/**
 * Installs (or removes) the tunnel-return service worker.
 *
 * On an install whose public hostname moves on every restart (a quick tunnel
 * behind the DDNS redirect), an old tab or bookmark points at a hostname that
 * no longer exists. The worker the server renders at `/tunnel-sw.js`
 * (routes/frontend-app.ts) keeps running on that dead origin and sends its
 * navigations back through `config.entryUrl`, which redirects on to the live
 * hostname. It only ever sees page navigations — never API calls or media.
 *
 * Registered only when the server says the hostname moves (`entryUrl` set)
 * and the page isn't already on the stable origin. Otherwise any copy left
 * from earlier is unregistered, so turning the feature off cleans up.
 */

import { apiUrl, config } from "./base";

const SCRIPT = "/tunnel-sw.js";

export function setupTunnelReturn(): void {
  void run().catch(() => {
    // Best-effort by design: no worker just means the old manual detour.
  });
}

async function run(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;

  const { entryUrl } = config;
  const wanted = entryUrl !== null && new URL(entryUrl).origin !== location.origin;

  if (wanted) {
    await navigator.serviceWorker.register(apiUrl(SCRIPT), { scope: apiUrl("/") });
    return;
  }

  const registrations = await navigator.serviceWorker.getRegistrations();
  await Promise.all(
    registrations
      .filter((r) => {
        const script = (r.active ?? r.waiting ?? r.installing)?.scriptURL ?? "";
        return script.endsWith(SCRIPT);
      })
      .map((r) => r.unregister()),
  );
}
