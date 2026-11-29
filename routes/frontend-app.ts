import fs from "node:fs";
import path from "node:path";
import express from "express";
import { appBaseUrl } from "../version.js";
/**
 * The React frontend's built index.html (`frontend/`, built by
 * `npm run build:frontend` into dist/frontend), rendered for one mount.
 *
 * The bundle is built with a relative base because two things are only known
 * at request time: where this copy of the app is mounted ("" on the live site) and the path prefix,
 * if any, that a reverse proxy strips before the request reaches us.
 *
 * The prefix is deliberately **not** taken from APP_URL. APP_URL says where
 * the install is *advertised*, not where the browser ends up: an install
 * behind the tunnel/redirect front end is advertised at
 * `https://host/streamio` but 302s the browser to the tunnel's root, where a
 * `/streamio/...` asset URL 404s and the page renders blank. Only the browser
 * knows the path it is really on, so the page works it out itself: the server
 * sends the path *it* was asked for, and whatever the browser's own pathname
 * has in front of that is the prefix a proxy stripped ("" when none). That is
 * right for a strip-prefix proxy, a redirect to a bare origin, and no proxy.
 *
 * The inline script then writes `window.__STREAMIO_CONFIG__` (router
 * basename, API URLs — frontend/src/lib/base.ts) and a `<base href>`, so the
 * hashed assets after it resolve under the prefix on any route depth.
 *
 * Used by public.router.ts (mount "").
 */

export const FRONTEND_DIR = path.resolve(process.cwd(), "dist", "frontend");
const INDEX_FILE = path.join(FRONTEND_DIR, "index.html");

let cached: { mtimeMs: number; html: string } | null = null;

/** The template, re-read only when a rebuild changed it. Null when not built. */
function readTemplate(): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(INDEX_FILE);
  } catch {
    cached = null;
    return null;
  }
  if (!cached || cached.mtimeMs !== stat.mtimeMs) {
    cached = { mtimeMs: stat.mtimeMs, html: fs.readFileSync(INDEX_FILE, "utf8") };
  }
  return cached.html;
}

export function frontendBuilt(): boolean {
  return readTemplate() !== null;
}

/** JSON that is safe inside a <script> element (no `</script>`, no `<!--`). */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export interface AppIndexOptions {
  /** Where the app is mounted: "" for the live site. No trailing slash. */
  mount: string;
  /** The request's path as this server received it (`req.originalUrl`, no query). */
  requestPath: string;
  /** Extra <head> markup (Open Graph tags), already escaped by the caller. */
  headExtra?: string;
}

/**
 * Runs in the page's <head> before anything else: derives the prefix (see
 * above), publishes the config and inserts the <base>. Kept dependency-free
 * and tiny; the values are spliced in as JSON.
 */
function bootScript(config: { mount: string; entryUrl: string | null }, requestPath: string): string {
  return `<script>(function(){
var c=${scriptJson(config)},s=${scriptJson(requestPath)},p=location.pathname,x="";
if(p.length>=s.length&&p.slice(p.length-s.length)===s)x=p.slice(0,p.length-s.length).replace(/\\/+$/,"");
c.prefix=x;window.__STREAMIO_CONFIG__=c;
var b=document.createElement("base");b.href=x+c.mount+"/";document.head.prepend(b);
})();</script>`;
}

/** The rendered page, or null when the frontend hasn't been built. */
export function renderAppIndex({ mount, requestPath, headExtra = "" }: AppIndexOptions): string | null {
  const template = readTemplate();
  if (template === null) return null;

  return template
    .replace("<!--streamio:config-->", bootScript({ mount, entryUrl: tunnelReturnUrl() }, requestPath))
    .replace("<!--streamio:og-->", headExtra);
}

/**
 * Where a browser stuck on a dead tunnel hostname should be sent back to, or
 * null when this install's hostname doesn't move.
 *
 * Behind a front end that hands the install a fresh hostname on every
 * restart (a quick tunnel), an old tab, bookmark or history entry points at a
 * hostname that no longer exists. A cookie can't help there — nothing of ours
 * loads on a dead origin to read it — but a service worker registered on that
 * origin still runs, so `/tunnel-sw.js` sends such navigations back through
 * the stable entry point, which redirects on to the live hostname.
 *
 * Gated on `REDIRECT_URL`, the existing "hostname moves" signal (see
 * `services/mail/link-base.ts`); the target is `APP_URL`, the stable address.
 * It always comes from config, never from anything the browser saw (a query
 * parameter, the referrer): those are forgeable, and a forged one would
 * become that browser's redirect target for good.
 */
export function tunnelReturnUrl(): string | null {
  if (!(process.env.REDIRECT_URL ?? "").trim()) return null;
  const base = appBaseUrl();
  try {
    const url = new URL(base);
    return url.protocol === "https:" || url.protocol === "http:" ? base : null;
  } catch {
    return null;
  }
}

/**
 * The tunnel-return service worker. Navigations only: API calls, media
 * segments and assets never pass through it, so playback pays nothing for it.
 * A navigation that can't reach the network (the hostname is gone) or that
 * Cloudflare answers with its own tunnel/origin error (520–527, 530 — codes
 * this app never sends) is redirected to the same path under `entryUrl`. That
 * is another origin, outside this worker's scope, so it can't loop.
 *
 * Served `no-cache`: while the tunnel is alive the browser re-checks it on
 * every visit; once the tunnel is dead the check fails and the installed copy
 * stays, which is exactly when it's needed.
 */
export function renderTunnelWorker(entryUrl: string): string {
  return `// Streamio tunnel-return worker (routes/frontend-app.ts).
const ENTRY = ${scriptJson(entryUrl)};
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
function back(request) {
  const url = new URL(request.url);
  let scope = new URL(self.registration.scope).pathname.replace(/\\/+$/, "");
  let path = url.pathname;
  if (scope && path.startsWith(scope)) path = path.slice(scope.length) || "/";
  return Response.redirect(ENTRY + path + url.search, 302);
}
function tunnelDead(res) {
  return res.status === 530 || (res.status >= 520 && res.status <= 527);
}
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate" || e.request.method !== "GET") return;
  e.respondWith(
    fetch(e.request).then(
      (res) => (tunnelDead(res) ? back(e.request) : res),
      () => back(e.request),
    ),
  );
});
`;
}

/**
 * The built bundle's files (hashed assets, icons, vendored ffmpeg) as static
 * responses. `index: false` and the `/index.html` skip keep the raw template —
 * which has no config injected — from ever being served as a page.
 */
export function frontendAssets(): express.RequestHandler {
  const files = express.static(FRONTEND_DIR, {
    index: false,
    // Its trailing-slash redirect would answer with a root-relative Location
    // that drops a path-prefixed install's prefix.
    redirect: false,
    setHeaders: (res, filePath) => {
      // Vite content-hashes everything under assets/, so a file there never
      // changes; icons and other public/ copies keep a short TTL.
      const hashed = filePath.startsWith(path.join(FRONTEND_DIR, "assets") + path.sep);
      res.setHeader("Cache-Control", hashed ? "public, max-age=31536000, immutable" : "public, max-age=3600");
    },
  });
  return (req, res, next) => {
    if (req.path === "/index.html" || !frontendBuilt()) {
      next();
      return;
    }
    files(req, res, next);
  };
}
