# CLAUDE.md

Guidance for Claude Code in this repo (`web/` — backend + static frontend).

`web/` is the git repo and source of truth. The sibling `app/` (Flutter client) is **outside**
this repo and untracked — `git status` from the parent fails, commits can only contain `web/`
files. `app/CLAUDE.md` documents that client; see "Cross-cutting invariants" below for shared
contracts.

## Project

Streamio — a Node/Express backend + React (`frontend/`) frontend that serves the
user's own uploaded movies and shows (this build has no scraped/third-party content sources — see
"Layering" below), normalizes them, and resolves playable HLS URLs. Also runs a full account
system: auth, watchlist/favorites/ratings/history, social (follow, share+reactions), and
cross-server sync between independently hosted Streamio instances ("hosting points"). This build
has no bundled reverse-proxy/tunnel component — put your own in front (Caddy, nginx, a
Cloudflare Tunnel you run yourself, ...) if the install needs to be reachable without
port-forwarding.

## Commands

Run from repo root (`web/`) unless noted.

- `npm run build` — compile TS to `dist/` · `npm run watch` — `tsc --watch`
- `npm run dev` — run compiled server via nodemon (build/watch first; runs `dist/index.js`, not source)
- `npm start` — run `dist/index.js` directly · `npm run stop` — kill the `node dist/index.js`
  started from this directory (matches on the process's cwd)
- **Never `pkill -f "node dist/index.js"`** (or any pattern that broad) to stop a test server: other
  host-side Node processes (the live install, an agent) can match that pattern. Stop what you started by PID (`$!`) or by port (`fuser -k 8099/tcp`), or use `npm run stop`.
- `npx tsc --noEmit` — type-check only, fastest correctness check
- `npm run test:providers` — smoke test for the `local` provider (`tests/providers.test.mjs`):
  builds, then walks one movie and one show already in the database through
  home→search→details→episodes→servers→resolved stream. Requires `DATABASE_URL` pointed at a
  real, migrated database with at least one ready title — there's no upstream to fixture against,
  since `local` reads its own tables. Flags: `--no-stream`, `--json`.
- `npm run test:genres` — smoke test for `local`'s genre browsing (`tests/genres.test.mjs`), same
  DB requirement. Asserts two different genres return different pages, catching a query that
  accidentally matches everything.
- `npm run test:ssrf` — unit tests for the outbound-URL guard (`tests/ssrf.test.mjs`): which
  addresses count as private in both v4 and v6 spellings, and — against loopback listeners it
  starts itself — that no byte of an internal response comes back through `safeFetch`, through a
  guarded axios client, through a redirect, or through a DNS-rebinding host. Same shape of failure
  as `test:device-login` — a range (or a hop) that quietly fails open logs nothing.

- `npm run test:fallback` — backup-provider matcher and service rules (`tests/fallback.test.mjs`),
  against in-memory fakes; no database needed.
- `npm run test:transcode` — real-ffmpeg test of the HLS package: two audio renditions with real
  labels, extracted + sidecar subtitles (and the `X-TIMESTAMP-MAP` that keeps them in time), seek
  thumbnails with no black cells, queue cancel/prioritize/dedupe, boot recovery. Needs ffmpeg on PATH;
  uses a stub database. `tests/media-tracks.test.mjs` covers the pure half.
- `npm run test:invites` / `test:playlists` / `test:observability` — need `DATABASE_URL` to a
  migrated database (skip without it): atomic invite consumption, playlist ownership scoping, audit
  redaction + metric label cardinality.

No dev-server hot-reload from TS source; compile before `dev`/`start` pick up changes.

**Test servers read the real `.env`.** `dotenv` is called from more than one module, one of them by a
path relative to its own file, so running from another directory does *not* keep `SMTP_*`,
`UPDATE_GITHUB_TOKEN` etc. out. Blank them explicitly (`SMTP_HOST= RESEND_API_KEY= …`) — dotenv
never overrides a variable that is already set, even to an empty string — and point `DATABASE_URL`
at a throwaway database, never the compose one: a new build's migrations apply on boot.

**`core/providers/custom/` is gitignored but loaded.** `registry.ts` scans it deliberately (a local
drop-in directory for providers that aren't part of this repo). Anything there runs in every process
that builds `Core`, including tests — which is why a test using `Core` doesn't exit on its own.

React frontend (`frontend/`, the only frontend — see "Frontend (`frontend/`)"):
`npm run build` also builds it into `dist/frontend`; `npm run typecheck:frontend` (strict, not
covered by the root `npx tsc --noEmit`); `npm run dev:frontend` (Vite on :5173, hot
reloaded, `/api`/`/ws` proxied to Express on :8080 — run it next to `watch` + `dev`);
`npm run test:frontend` (vitest). The frontend imports the backend's types from `dist/*.d.ts`, so build the backend once
before type-checking it on a fresh clone.

Server start applies pending DB migrations first — no separate migrate command, no running
against a stale schema. `npm run release` (`scripts/release.sh`) bumps/commits/tags/pushes and
publishes a GitHub Release via `gh`; see `docs/versioning-and-updates.md`/`docs/cheatsheet.md`.

### Chromecast receiver

The Chromecast CAF receiver is **not in this repo** — lives in `cast-receiver`, deployed as a
static page, told which backend to use per-cast (`customData.apiBase`/`castProxyBase`). One
deployment serves every install. This side keeps: `CAST_RECEIVER_APP_ID`, `CAST_PROXY_PREFIX`/
`/api/cast-proxy`+`/api/cast-log` in `content.router.ts`, and `GET /api/cast-config`.
**`APP_URL` must be https-reachable** — the receiver is https, so `http://` `apiBase` is blocked
as mixed content (loses autoplay-next, re-resolution, remote logging).

**If you put a reverse proxy in front of this app, `/api/*` must be reverse-proxied, never
redirected** — a 302 is fatal for Chromecast (CAF won't chase a cross-origin redirect for an HLS
manifest, error 905), the manifest rewriter stamps this service's public base into every
rendition/segment, and a 302'd POST doesn't survive as a POST.

### Power: owned by server-up, not this repo

Idle auto-stop, wake-on-request and host power-off live in server-up (`server-up/docs/power-control.md`,
`docs/integration-guide.md` §9). This app only reports usage: `GET /internal/usage`
(`routes/usage.router.ts`, `X-Usage-Secret` = `USAGE_SECRET`) in server-up's native `serverup` format. Keep
the rules: anything that is not real use (health, metrics, update/sync polls, the usage poll itself — all in
`ACTIVITY_EXCLUDED_PATHS`) never counts as activity, and when the answer can't be determined the endpoint
returns non-200, never `inUse:false` (server-up treats `unknown` as never-idle). There is no power UI,
setting or shutdown flag here any more.

### `updater/`

Also host-side, same reason: the app can decide a release should install but can't rebuild the
image it runs from. Polls `GET /internal/update/status` (`X-Update-Secret`); on trigger: records
the attempt (`POST /internal/update/start`, clears pending flag), `git fetch --tags` + checkout
target tag, `docker compose build streamio`, `up -d`, waits for `/health`, `POST
/internal/update/finish`. Building before stopping keeps downtime to the swap; failure rolls back
and is recorded in `update_history`. See `updater/README.md`.

### `vendor/domutils-compat` and dependency pins

cheerio (used only by `core/providers/custom/`, so it looks unused to a tracked-file search) pins a
css-select that needs domutils 3's exports, and the security fixes exist only in domutils 4. The
shim is domutils 4 plus the six guards it dropped; `package.json` overrides `domutils` with it.
Delete it once cheerio depends on domutils >= 4.1.0. The other `overrides` entries are security
pins too.

`frontend/public/vendor/ffmpeg/worker.js` carries a local check that `coreURL` is a `blob:` URL of
this origin; re-apply it when updating `@ffmpeg/ffmpeg`.

### Docker

`docker-compose.yml`: `streamio` (this app), `db` (Postgres 18), `redis`. Dockerfile is
**multi-stage**: a `build` stage runs `npm ci && npm run build`, a `deps` stage installs
production-only `node_modules`, and the runtime image gets just `package.json`, those modules,
`dist/`, `database/migrations/` and `vendor/` (+ ffmpeg) — everything read at runtime resolves from `cwd`
(`migrator.ts`, `version.ts`, `frontend-app.ts`), so anything else added to that list must be
`COPY`'d explicitly. A build-only package belongs in `devDependencies` (`hls.js` is bundled by
vite, so it is one); `playwright` stays a runtime dependency because a `custom/` extractor imports
it. `.dockerignore` uses `**/node_modules` — a bare `node_modules` only matches the root.
Starts `dist/index.js` on 8080, `GIT_SHA`/`BUILD_TIME` baked in as build args. `db` has **no** `docker-entrypoint-initdb.d` mount — the app migrates itself at boot.

## Architecture

### Layering: routes → services / PlatformHandler → Core → Providers

- **`routes/*.router.ts`** — one Express router per concern (`auth`, `account`, `content`,
  `provider`, `public`, `health`, `follow`, `share`, `settings`, `sync`, `room`), mounted in
  `server.ts`. Auth-gated routes use `auth/middleware.ts` (`requireAuth`/`optionalAuth`/
  `createRequireAdmin(db)`, reads Bearer JWT).
  - `follow.router.ts` + `share.router.ts` mount under `/api/social`.
  - `settings.router.ts` (`/api/settings`) is `requireAuth`+`createRequireAdmin(db)` for the whole
    router — hosting points and sync config, not per-user preferences.
  - `sync.router.ts` (`/api/sync`) exposes the peer pull endpoint (`GET /export`), gated by
    shared-secret (`requireHostingPointSecret`), not user auth.
  - `room.router.ts` (`/api/rooms`) — watch-party create/get/join/leave/close, all `requireAuth`.
  - `public.router.ts` serves the React app shell for every page route; bundle files via
    `frontendAssets()` (`routes/frontend-app.ts`).
- **`PlatformHandler.ts`** — `WebPlatformHandler extends PlatformHandler`
  (`core/models/PlatformHandler.ts`): the caching layer. Every content method (`getHome`,
  `search`, `getShowDetails`, `getEpisodes`, `getServers`, `resolveVideo`, ...) wraps the
  equivalent `Core` call in Redis (`withCache`), per-endpoint TTLs in `WebPlatformHandler.TTL`.
  `search` also logs queries to Postgres (`search_logs`), best-effort.
- **`core/core.ts`** (`Core`) — provider registry + dispatcher from `providerName` to instance.

  **The registry is discovered, not written out.** `core/providers/registry.ts` reads its own
  directory at boot and imports every module in it; a file that exports a `providerFamily`
  descriptor (`ProviderModule` in `core/models/ProviderRegistry.ts`) is a registered source, a
  file that doesn't is not — which is what would keep a shared helper module out of the registry,
  or let a provider class be implemented but deliberately left unregistered. So a source is
  **one file**: the class and the registry entry describing it live together, next to any
  per-variant config the class needs (`LocalProvider.ts` today). `Core`'s constructor just maps
  the discovered list. Only `local` (`core/providers/LocalProvider.ts`) is registered in this
  build — it serves the user's own uploaded media from this server's own database and disk,
  nothing scraped or fetched from a third party.

  Discovery is a **top-level `await`** in `registry.ts`, deliberately: ESM evaluates that before
  anything importing it, so `Core`'s constructor stays *synchronous*. An async `Core` would
  propagate up through `PlatformHandler` → `WebPlatformHandler` → `WebServer`'s constructor and
  turn every sync `Core` accessor into a promise. Two consequences: nothing in a `create()` may
  read the database (it runs before migrations, same rule as `WebServer`'s constructor), and
  **nothing a provider file imports may import `core.js` back** — that closes a cycle which
  deadlocks the top-level await rather than failing loudly. `core/models/index.ts` no longer
  re-exports `PlatformHandler` for exactly this reason.

  `order` on the descriptor is load-bearing and must be unique (duplicates throw at boot):
  ascending order *is* the catalogue order every client's picker renders, and the lowest one's
  first variant is the default provider. `readdir` order must never decide either. Values are
  spaced by ten. `create(ctx)` returning null leaves the family unregistered — how `local` opts
  out when `Core` was built without a `db` (`core/test.ts`'s ad hoc script, `tests/*.test.mjs`).

  `npm run build` cleans `dist/` first (`prebuild`). Now that the compiled directory listing
  decides what is registered, an orphaned `.js` from a deleted `.ts` is no longer inert — it
  gets imported.

  **Registry is two levels: families and variants**, even with one family registered. A *family*
  is a source; a *variant* is one language of it — a multi-language site would be one class
  instantiated once per language rather than one class per mirror, with anything
  language-specific reading `this.getLanguage()` rather than being copy-pasted per mirror.

  **The variant slug — not the family — is the wire identity**: what a client sends as
  `?provider=`, what lands in `providerName`, what keys the `PlatformHandler` cache, what's stored
  in watchlist/favorites/ratings/history/shares/rooms rows. Family grouping is presentation only.
  `getListOfProviders()` returns every concrete slug, flat.

  Empty name → default family's default variant (`local`). Unrecognized name →
  `UnknownProviderError` → **400** (never a silent fallback to the default, which would serve
  another source's catalogue under the wrong name). **A provider's `getName()`
  must equal its variant slug**, `getLanguage()` its registered language — both checked in the
  `Core` constructor, throw at boot. `getDefaultProviderName()` exists so nothing reads the slug
  off `getName()` by luck.

  A family can be `adult: true` (omitted from `getListOfProviders()` unless one of its
  `adultGates` is open) — a
  whole-provider 18+ source, distinct from the per-item `adult` flag a title carries (see "18+
  content" below). `LocalProvider`'s family never sets this; its titles are gated individually.
  Each family carries `displayName`/`description`, each variant `languageLabel`.
  `getProviderCatalog()` returns the filtered list — still one entry per variant — plus
  `family`/`language`/the family's `languages` array, so a client groups by `family` with a
  language selector. `GET /api/providers` sends this as `catalog` (plus bare `providers` names
  for older clients, and `default`). **The label for a provider lives here and nowhere else** —
  Flutter renders whatever the catalog says. (`frontend/src/lib/provider-names.ts` keeps its own
  fallback copy since the web frontend, unlike the app, ships with the server and can't fall out
  of step.)

  Also owns cross-cutting logic: HLS URL normalization/validation (`normalizeHls`, `isValidUrl`)
  and video resolution. **`resolveVideo` dispatches on a family capability, not provider name**:
  a family declares a `resolve` hook or video resolution isn't supported for it at all — no
  generic fallback extractor exists. This is a registry capability rather than a chain of
  `if (providerName === "...")` comparisons, which is what let an unwritten branch silently
  resolve through the wrong logic with nothing logged.
- **`core/providers/LocalProvider.ts`** — the only registered provider, implementing `Provider`
  (`core/models/Provider.ts`): `getHome`, `search`, `getMovie(s)`, `getTvShow(s)`,
  `getEpisodesBySeason`, `getServers`, `getVideo`. Backed by Postgres tables `local_titles`/
  `local_seasons`/`local_episodes`/`local_media_files`, populated by the admin-only
  `/api/admin/local-provider` router and the transcode pipeline behind it — this class only ever
  reads what those have written. Wire ids are prefixed (`local-movie-<uuid>`, `local-tv-<uuid>`,
  `local-tv-<uuid>#season-<n>`, `local-tv-<uuid>#s<n>e<m>`) so `Core.getShowDetails`'s
  movie/TV probing works the same way it would for any id-addressed provider. `getServers`
  answers with an empty list rather than an error for a title/episode whose file hasn't finished
  transcoding — "not ready" and "nothing to play" look the same to a client either way.
  `getVideo` returns this server's own `/api/local-media/<fileId>/master.m3u8` URL — same origin,
  no headers to attach, nothing for `/api/cast-proxy` to do.
- **`core/adapters/AppAdapter.ts`** — normalizes raw provider shapes into shared domain models;
  still the type contract `core/models/*.ts` is built against even with one provider.
- **`core/utils/ssrf.ts`** — the guard on every outbound fetch whose URL came from a client:
  `/api/cast-proxy?url=`, the `server` object POSTed to `/api/episodes/:id/video` (checked in
  `content.router.ts`, and again in `Core.resolveVideo` **above** the `family.resolve` branch).
  Enforces http(s) only, **every** resolved address publicly routable (loopback/RFC1918/CGNAT/
  link-local — `169.254.169.254` is the cloud metadata service — multicast/reserved, in both v4
  and v6 spellings), and the same after each redirect. Without it these are unauthenticated
  request-forgery proxies into the compose network.
  **Validating a name and then fetching that name is not a guard** — the fetch resolves it a
  second time, and a record served with TTL 0 can answer the two lookups differently (DNS
  rebinding). So resolution happens exactly once, in `guardedLookup`, which validates what it
  resolved and hands *those addresses* to the socket. Everything that fetches a caller-supplied
  URL goes through it: `safeFetch` via `guardedDispatcher` (undici), every guarded axios client
  via `...guardedAgents`. That is also what covers redirects for axios, which follows up to 21 of
  them with no per-hop hook — but every hop opens a socket. IP literals never reach `lookup`
  (`net.connect` skips it), so they are checked in the agents' `createConnection` instead.
  `safeFetch` still chases redirects by hand so it can report the URL that actually served the
  body, which is what a relative manifest URI resolves against.
  `ALLOW_PRIVATE_UPSTREAM=1` opts a LAN-only install out of the address check.
  **A lookup that fails is not a block**: `resolveHost` retries it, then falls back to the
  host's last validated answer (kept 10 min past its TTL), and only then throws
  `HostResolutionError` — which `/api/cast-proxy` answers with a retryable **502**. Reporting it
  as `BlockedUrlError` (a 400) made the Cast receiver drop a playing stream with error 301 on a
  single dropped query from Docker's embedded resolver.
  `npm run test:ssrf` covers the classifier, the pinning and the rebinding case.
- **`core/utils/`** — `TMDb3.ts` (a plain TMDB v3 API client) backs
  `services/tmdb-import.service.ts`'s admin "fill in from a TMDB id" flow when adding a local
  title — it is metadata enrichment for the local library, not a streaming source; nothing here
  plays video through TMDB.
- **`core/models/*.ts`** — shared domain types (`Movie`, `TvShow`, `Episode`, `Season`,
  `Category`, `Genre`, `People`, `Provider`, `Video`, `WatchItem`, `Show`, `EventHandler`, ...).

  **Extra per-title metadata goes in `ShowDetails`, not new constructor arguments.**
  `Movie`/`TvShow` already take eighteen positional arguments that every provider fills
  positionally, so a nineteenth is one silent mis-assignment away at every call site. `ShowDetails`
  (`core/models/ShowDetails.ts`) is one optional bag — original/alternative titles, status,
  format, studio, broadcast season, external ids and links, audio tracks, popularity counters,
  keywords, logo — assigned to `.details` after construction and carried through `copy()`.
  `Season` carries `overview`/`episodeCount`/`released` the same way. **Every field is optional
  and absence means "this source doesn't publish it", never a default** — a provider must leave a
  key off rather than write a zero, and consumers (`frontend/src/pages/details/DetailsPage.tsx`) drop the row
  rather than print a placeholder. `GET /api/shows/:id` serializes the whole object as-is, so
  adding a field is safe anytime; renaming one is a client-visible change. `LocalProvider.ts`
  does not currently populate `.details` — its metadata (title, overview, poster, banner,
  released, runtime, genres, imdb id) lives entirely in the base `Movie`/`TvShow` fields.

  **A listing item must carry enough to fill a card's meta line.** Home rails, search results and
  genre pages hit the same parsers, so a provider keeps one list mapper (`LocalProvider.toItem`,
  which delegates to `toMovie`/`toTvShow`) rather than a copy per call site — home, search and
  genre browsing all return the same shape.

New source site: implement `Provider` in `core/providers/`, and export a `providerFamily`
descriptor from that same file — `displayName`/`description`, one variant, a unique `order`, and
a `resolve` hook (there is no generic fallback resolver). Nothing else registers it. Add a cache
key/TTL in `WebPlatformHandler` only if you added an endpoint; the existing TTLs are per-endpoint,
not per-provider. **A new language on an existing source is a new variant in that descriptor, not
a new class and not a new file.** Nothing changes in `app/` either way — it reads
`GET /api/providers`.

### Backup providers (`services/provider-fallback.service.ts`)

An admin can name a **backup** for any source (Admin → Providers). While the source is
**disabled**, a title saved under it is looked up by name on the backup and served instead — so
a blocked source doesn't make every watchlist/favourite/history row vanish. Only an admin
disable triggers it; there is no runtime failure detection.

- **Rows are never rewritten.** Library rows stay `{provider, show_id}` under the original
  source; `GET /api/shows/:id?provider=<blocked>` resolves on the fly, so re-enabling the source
  restores everything exactly.
- **The payload is the backup's own** — `provider` and every id are the backup's, so seasons →
  episodes → servers → video work under it unchanged. `fallback: {fromProvider, fromShowId}`
  names what was requested; clients keep watchlist/favourite/rating actions on *that* row
  (`DetailsPage`) and switch playback to `show.provider`/`show.id` (`watch/session.ts`).
- **Library rows hold only ids, so names are captured.** Every real (cache-miss) `getShowDetails`
  leaves a row in `provider_title_snapshots`; `sweepAll` (boot + every 6 h) fills in any library
  title of an *enabled* source that has none; and **`capture`** (admin button / on picking a backup,
  `POST /api/settings/providers/:slug/capture-titles`) reads each missing title **from the source
  itself even while it is disabled** — `Core.getShowDetails(..., {allowDisabled: true})` via
  `WebPlatformHandler.captureShow`. That bypass is internal-only (no HTTP route passes it, nothing
  is cached, the persisted `disabled_providers` flag is never touched), which is why the source is
  never actually "enabled for a split second". A title still without a name stays unavailable.
- **Matching** (`services/title-match.ts`, pure): kind (series vs film) must agree, a shared
  IMDb id wins outright and a differing one disqualifies, else bigram similarity over
  title/original title ± release year, threshold 0.8. Results — including "no match" (retried
  after 10 min) — are stored in `provider_title_map`.
- **The 18+ gate is the backup's.** `gateFor(req, resolved.provider)` runs on the substituted
  title, and `FallbackService.set` refuses a backup whose 18+ classification differs from the
  source's. `backupFor` is one hop: a disabled backup never chains onward.
- Setting lives in `app_settings` `provider_fallbacks` (`SettingsService`), loaded in
  `WebServer.start()`; `PUT /api/settings/providers/:slug/backup`, `GET …/backup/status`.
- **Watch progress is overlaid, not moved or mirrored.** For any configured pair, source enabled or
  not, the watch page (`session.ts` `counterpart()`, `overlayProgress` in `logic/episodes.ts`) fetches
  the other side's rows — `show.fallback` when serving a backup copy, else `GET
  /api/account/history/counterpart/:provider/:showId` (`FallbackService.counterpart`, which matches
  on first use and stores it in `provider_title_map`) — and maps them onto the current episodes by
  `episode_label` (`S{n}E{m}`); a movie compares both rows. The more recent `watched_at` wins. New
  progress is written under the provider actually playing only (a mirror write would double the
  `user_stats` watch time). Home/history lists are not merged, rows with no label can't match, and
  the Flutter client needs the same.

### Genres

Browsing by genre is a **separate listing from search** — `/api/search?query=` and
`/api/genres/:id` never combine.

- **`GenreCapableProvider`** (`core/models/Provider.ts`): `getGenres()` → `Genre{id,name}`,
  `getGenre(id, page)` → one page of titles. Structural interface so `supportsGenres()` can tell
  "can't do this" from "throws" — `/api/genres` answers `supported:false` instead of 500.
- `LocalProvider` implements it off the `genres` jsonb array already on each row — `getGenres`
  collects the distinct genre names across `local_titles`, `getGenre(id, page)` is a plain
  `WHERE genres @> $1::jsonb` query. Id === name: there's no external genre catalog to key off,
  unlike a scraped site's numeric genre id — an admin free-types genres when adding a title.
- `npm run test:genres` asserts two different genres return different pages, catching a query
  that accidentally matches everything.

### Services layer (`services/*.service.ts`)

- **`account.service.ts`** — user CRUD, password auth, refresh-token issuance/rotation, email
  verification/password-reset tokens.
- **`follow.service.ts`** — follow/unfollow, follower/following lists, counts.
- **`share.service.ts`** — sharing a show/episode/clip (inbox/sent) + emoji reactions
  (`ALLOWED_REACTIONS`).
- **`settings.service.ts`** — admin-only: `hosting_points` list, sync scheduling.
- **`sync.service.ts`** — syncs user-library data between this server and configured hosting
  points. Pull-based, bidirectional, additive-only: periodic pull from every enabled peer, merge
  into own DB, never push. Users matched **by email only** — a peer row is skipped if no local
  user has that email. Deletions don't propagate. Started via `SyncService.startScheduler()`.
- **`mail.service.ts`** — transactional email (verification, reset, welcome); owns templates,
  delivery via `services/mail/` (`MailTransport`): `SMTP_HOST` → `SmtpTransport`, else
  `RESEND_API_KEY` → `ResendTransport`, else `LogTransport` (prints instead of sending). Resend
  alone can't work — it delivers only to the account owner until a sender domain is DNS-verified,
  and a self-hosted install behind an ephemeral tunnel has no domain to verify; SMTP has neither
  restriction. `register()` sends **after** the INSERT, best-effort — mail outage costs neither
  boot nor account creation.
  Link bases resolve *per send* via `services/mail/link-base.ts`, which builds them from
  `appBaseUrl()`. A reverse proxy or tunnel in front of an install can still rotate hostnames
  between send and click, so every token email also prints the raw token;
  `verify-email.html`/`reset-password.html` accept it pasted in.
- **`room.service.ts`** — watch-party CRUD/membership + shared playback state (Postgres:
  `rooms`+`room_members`). `room-socket.service.ts` (`RoomHub`) is the realtime counterpart.
- **`stats.service.ts`** + **`badges.catalog.ts`** — per-account viewing statistics and the badges
  they earn, both **private to the account** (`GET /api/account/stats`/`/badges` on the
  `requireAuth` account router, id read from the token, never surfaced on a public profile). Most
  stats are derived live from the library tables; the two that can't be — lifetime watch time and
  the set of days watched on — are accumulated in `user_stats`/`user_watch_days` by the same
  statement as `upsertWatchProgress`, because `watch_history` upserts one row per title/episode and
  so forgets rewatches and overwrites each day's activity. Both survive *Clear history* on purpose.
  The badge catalogue is code, not a table (a badge is a name, icon and threshold — all content);
  **slugs are permanent**, since a rename orphans every `user_badges` row already earned under the
  old one. Badges are awarded on the stats read and never revoked. See
  [docs/features.md](docs/features.md#account-stats-and-badges).
- **`usage.service.ts`** — in-memory "is this install in use" report for server-up: `inUse` while an
  HLS request was seen in the last 90 s (per ip+UA), a room socket is open (`RoomHub.connectionCount`), an
  encode runs/is queued (`TranscodeService.isBusy`) or an upload chunk arrived in the last 2 min;
  `lastActivityAt` is the last non-excluded request. Fed by the activity middleware in `server.ts`.
- **`intro-db.service.ts`** — powers the watch page's "Skip Intro/Recap/Credits/Preview" button
  via the official `theintrodb` npm client ([TheIntroDB](https://theintrodb.org)). Needs a native
  TMDB or IMDB id — `local_titles.imdb_id`, filled in by hand or via the admin "fill in from a
  TMDB id" flow (`services/tmdb-import.service.ts`) — and fetches segment timestamps for it,
  Redis-cached. No title-matching fallback: a title with neither an id nor one on file has no
  lookup to make. Self-throttled under TheIntroDB's rate limit, fail-silent throughout (never
  caches a transient failure, never throws into the route) since this must never be able to block
  or break playback. `GET /api/intro-segments` (`routes/content.router.ts`) is provider-agnostic
  and ungated — pure third-party metadata, not provider content. See
  [docs/features.md](docs/features.md#skip-intro--recap--credits--preview).

### Watch parties (rooms)

Group of logged-in users watch a title in sync — play/pause/seek/episode/server changes mirror to
everyone.

- **Membership/state (REST)** — `POST /api/rooms` creates a room (owner + 6-char code, e.g.
  `AB3C9K`); join/leave/get/mine/close (owner-only). The room row carries shared "now playing"
  state, read on load/reconnect. Owner leaving → ownership transfers to next-earliest member;
  last member leaving → room row deleted directly. Account deletion calls
  `RoomService.leaveAllRooms` first, so a deleted owner's FK `ON DELETE CASCADE` is a safety net,
  not the intended cleanup path (direct delete would remove the room for members still watching).
- **Idle-room reaper (`RoomHub`)** — a room with zero live WS connections for 2 minutes
  (`EMPTY_ROOM_GRACE_MS`) is deleted by a 30s sweep. REST create/join and any live socket reset
  the clock; `init()` re-seeds it for every DB room at boot since this state is in-memory.
- **Realtime sync (WS, `room-socket.service.ts` → `RoomHub`)** — clients connect to
  `wss://.../ws/rooms/:code?token=<access_token>` (query param — WS ctor can't set headers).
  `server.ts` intercepts the HTTP `Upgrade` manually (not `wss({path})`) to verify JWT+membership
  before accepting, and so `:code` can be a route param. `RoomHub` is an in-memory
  `Map<roomCode, Map<WebSocket, ClientMeta>>` per process — no cross-instance pub/sub, fine at
  expected scale. `state` messages persist via `RoomService.updateState` and rebroadcast; REST
  join/leave/close call `RoomHub.notifyMembersChanged`/`.closeRoom` directly.
- **Client (`frontend/src/pages/watch/room.ts`, `RoomSync`)** — `RoomConnection`
  (`room-connection.ts`) wraps WS with auto-reconnect. `RoomSync`'s `applyingRemoteState` flag +
  `shouldSuppressEcho` stop an applied remote state from re-broadcasting as a new local change. UI
  is the `#roomPanel` slide-in from `#roomBtn`. The details page's "Watch Party" button creates a
  room and deep-links to `/watch?...&room=<code>`; `/rooms` is the join-by-code landing page.

### Local media: tracks, thumbnails, queue (`services/transcode.service.ts`, `services/media-tracks.ts`)

- **One package per file**: ffmpeg's `master.base.m3u8` is kept untouched; `master.m3u8` (the URL
  clients get, unchanged) is *rebuilt* from it plus `local_subtitles` rows by `rebuildMaster`, so a
  track can be added or removed without re-encoding. Pure text logic (language tags, `-var_stream_map`,
  master rewrite, thumbnail VTT) is in `media-tracks.ts` and tested without ffmpeg.
- **Audio is a shared alternate-audio group**, encoded once, not per rung. Rung dirs are `<name>/`,
  audio `audio_<n>/`, subtitles `subs/<rowId>.vtt|.m3u8`, previews `thumbs/`.
- **Subtitle VTTs carry `X-TIMESTAMP-MAP=MPEGTS:<n>,LOCAL:0`** measured from the first segment
  (`timelineStart90k`). Don't drop it: ffmpeg's TS output starts ~1.4 s in, and cues without it show early.
- **Thumbnails decode every frame.** `-skip_frame nokey` is faster but starves the `fps` filter on
  long-GOP sources and leaves most of the sheet black; `tests/transcode.test.mjs` checks pixels.
- **Extras never fail a conversion** (subtitles, thumbnails are best-effort); only the encode and the
  master do. `media_info` (ffprobe summary) and `size_bytes` are stored on `local_media_files`.
- **The queue** is one in-memory FIFO. `TranscodeService` is constructed in `server.ts` (shared with
  the router and the metrics gauges) and `resumeStuck()` runs in `start()` after migrations. `cancel`
  kills the child and *awaits* the job winding down (`silent` for a row being deleted — nothing to
  update); `prioritize` moves a queued job behind the running one.
- **Collections** (`local_collections*`, admin) become home rows in `LocalProvider.getHome`; every
  edit calls `clearProviderCache`. **Playlists** (`playlists`, `playlist_items`, `/api/playlists`) are
  per-user and scoped by `user_id` in *every* `PlaylistService` query.

### Sign-up policy, audit log, metrics

- **`RegistrationService`** owns the mode (`app_settings` `registration`, `REGISTRATION_MODE` as the
  pre-save fallback, unknown → `open`) and invites. `authorize()` is the one gate: email registration
  calls it in `auth.router.ts`, a provider sign-in that *creates* an account calls it in
  `AccountService.upsertOAuthUser` (the invite code travels in the OAuth `pendingStates`). It takes an
  invite use atomically; callers `refund()` if the account then isn't created.
- **Audit**: `auditMutations(audit, area)` is `router.use`d on the settings and local-provider routers
  and records every successful non-GET, so a new endpoint is covered by default. `redact()` strips
  secret-looking keys — extend `SECRET_KEY_RE` when a new secret-bearing field appears. `record` never
  throws. The filter uses `starts_with`, not `LIKE` (a `%` in the prefix was a wildcard).
- **Metrics** (`prom-client`): label by `routeLabel` (route *template*) only — a raw path or id as a
  label makes one series per title. `/internal/metrics` is off without `METRICS_TOKEN` and is in
  `ACTIVITY_EXCLUDED_PATHS` so scraping doesn't keep the usage report's activity clock alive.

### Internationalization (`frontend/src/lib/i18n.ts`)

Own tiny module: flat dotted keys, `{param}` interpolation, `_one`/`_other` plurals via
`Intl.PluralRules`, lazy-loaded non-English catalogs, English fallback then the key. `useT()` for
components, plain `t()` for controllers. The `language` preference **defaults to `en`** (what the site
was before there was a choice — the "defaults equal what it did before" rule above); `auto` follows the
browser. `applyGlobalPreferences` calls `setLocale`, and `loadPreferences` refreshes an expired access
token once before giving up, or the stored language would silently not load. Data tables with English
text (preference definitions, shortcut labels, stats rows) are translated *by key at render*
(`tOr`, `pages/watch/logic/labels.ts`), not edited. `src/lib/i18n.test.ts` fails on key or
`{placeholder}` drift between languages. The it/es/fr catalogs are machine-written and unreviewed.
Every page, the watch page's room/cast/download panels and controller messages, and page titles are
converted. Not converted: text that comes from the server — error messages (`{ error }` bodies), badge
names/descriptions (`badges.catalog.ts`), provider/family labels — and emails. Page titles are passed to
`usePageScope` as `t()` results, so a page must call `useT()` to re-title on a language change. A string
that is both shown and compared against (`DELETE`, `SHUTDOWN`) is passed to `t()` as a `{word}` param,
never translated.

### Watch page and shared frontend behaviour

All pages live in `frontend/`. `public/scripts/*.js` names in code comments refer to deleted
originals.

`frontend/src/lib/show-meta.ts`: **what a title's metadata *is* lives there, only the markup
lives in the pages.** `showMeta()` builds the one-line summary under a card title on
home/catalog/search; `showFacts()` returns the ordered `{label, value}` list the details page
renders as table rows. Both read `item.details` (`ShowDetails`).
**Never print a placeholder for missing data** — a field the source didn't publish means the row
is dropped, not filled with `—`.

`frontend/src/lib/preferences.ts` owns the **common preferences** (Account → Preferences, grouped: playback,
browsing, privacy, accessibility): their keys, labels, controls and defaults. They are ordinary
`user_preferences` rows — the same generic `/api/account/preferences/:key` store the tab's
"Custom" list edits — so adding one needs no backend change. **Every default must equal what the
site did before that preference existed**, so an untouched account and a logged-out visitor see no
change. Values are cached in `localStorage` (`streamio.prefs`, cleared on logout) so a page can
apply them before its fetch lands; `readPreferences` coerces free-form JSON to each preference's
type and falls back to the default. Display/accessibility ones (text size, readable font, high
contrast, underlined links, focus highlight, reduce motion, subtitle size/style) are one stylesheet
applied by `applyGlobalPreferences`, which `main.tsx` calls before React renders (importing the
module does nothing). Pages size text in rem, which is what makes the text-size scale
work; a hard-coded `px` font size opts that element out. The one server-enforced key is `share_privacy`, checked in
`ShareService.createShare` (403) so the app and direct API calls are held to it too.

`WatchSession.playResolvedStream` (`pages/watch/session.ts`) loads the stream into hls.js through
`buildPlayableUrl`/`proxyInsecureSource` (`pages/watch/logic/stream.ts`). `needsSourceProxy` routes a URL through `/api/cast-proxy` whenever
it's plain `http://` on an https page (mixed content) or the resolved payload carries `headers`
that only a server-side fetch can attach. `/api/cast-proxy` fetches server-side with a fixed
Referer/UA and rewrites every nested manifest URI to stay looped through the proxy.
**It retries flaky upstreams itself**, because the Cast receiver abandons a segment (error 301)
after a few failures that a fresh connection would have fixed: first-byte time is bounded per
attempt (4s, then 8s × 2, under the players' 30s TTFB budget — then 504), 5xx/stalls/resets are retried,
and a segment body that dies mid-transfer is resumed with a `Range` request from the first unsent
byte and spliced onto the same response. Out of resumes, the socket is destroyed rather than
ended, so the player sees a network error, never a short body it would take as complete.

Blocks toggled with `el.hidden` need a `[hidden] { display: none }` guard whenever their own
rule sets `display` — a `.thing { display: flex }` outranks the UA's `[hidden]` rule, and the
element stays on screen as an empty box.

The watch page's episode grid is a set of `button.epbtn` elements carrying `data-episode-id` and
an `.epbtn-progress` child. Selection, the watched/in-progress classes, the progress bar,
autoplay-next and the cast payload all address episodes through those, so both the rich
`.epcard` and the dense `.epchip` layouts are built *inside* that button rather than replacing it.

**The grid renders a slice; `WatchSession.episodes` stays the whole show.** One Piece is 1100+
episodes, so the nav filters by season/block and by a query, and switches density. Autoplay-next,
room sync and the cast payload all index into the complete list, so **a rendered button must be
found by `episodeButton(id)`, never by position** — `querySelectorAll(".epbtn")[i]` highlights the
wrong episode the moment anything but "Tutti" is selected. Anything that makes an episode current
calls `revealEpisode()` first, so a selection can't land on a button the filter is hiding.

**Anything another account authored is rendered as JSX text, never through `innerHTML` or
`dangerouslySetInnerHTML`** — display names, avatar URLs, share messages. The app keeps the access
token in `sessionStorage` and sets no CSP, so one raw sink in the followers list, people search or
share inbox is a zero-click token steal against whoever *looks* at it.

### Frontend (`frontend/`)

React 19 + Vite + strict TS + React Router + TanStack Query. `public.router.ts` serves its shell for
every page (mount `""`, bundle files at `/assets`, `/vendor`, `/icons` via `frontendAssets()`; 503
until `npm run build` has produced `dist/frontend`).

- **Mount from the server, prefix from the browser.** `routes/frontend-app.ts` renders the built
  `index.html` with an inline boot script that writes `window.__STREAMIO_CONFIG__` and a
  `<base href>`; the bundle is built with a relative base. The prefix is whatever the browser's
  pathname has in front of the path the server received — **not** `APP_URL`, which on a
  tunnel/redirect install names `https://host/streamio` while the browser is 302'd to the
  tunnel's root (a `/streamio/...` asset URL there 404s and the page renders blank). Every URL in the app goes through `lib/base.ts`
  (`apiUrl`, `wsUrl`, …) — nothing is root-relative, so path-prefixed installs
  work. Links go through `<AppLink>`/`pageHref()`: in-app for a path listed in
  `lib/pages.ts` `IMPLEMENTED_PAGES` (+ `routes.tsx`, which must agree), a plain link otherwise.
- **Tunnel-return service worker** (`/tunnel-sw.js`, rendered by `renderTunnelWorker` in
  `routes/frontend-app.ts`, registered by `lib/tunnel-return.ts`). It sends navigations on a dead
  tunnel hostname (network failure, Cloudflare 520–527/530) back to the same path under
  `APP_URL`. It handles navigations only, never API or media requests. It is gated on
  `REDIRECT_URL`; the target comes from config (`entryUrl`) and never from the browser, since a
  forged target would stick. See [docs/features.md](docs/features.md#returning-from-a-dead-tunnel-hostname).
- **Page CSS is copied verbatim** into `src/pages/<scope>/` and scoped at build time to
  `:root[data-page="<scope>"]` (`build/scope-page-css.ts`, keyframes renamed per page);
  `usePageScope()` sets the attribute. Class names match the vanilla DOM. `#root` is
  `display: contents` because the vanilla pages lay out `<body>`'s own children.
- **`lib/auth.ts`, `lib/preferences.ts`, `lib/show-meta.ts`, `lib/provider-names.ts` are ports**
  of the former vanilla helpers (now deleted, so there is no parity test). Preferences are applied in `main.tsx`
  before React renders; the high-contrast rule also matches `:root.high-contrast[data-page]` to beat
  the scoped palettes.
- GETs go through `usePublicQuery`/`useAuthedQuery` (`lib/api.ts`). `POST
  /api/episodes/:id/video` is never a query — resolved streams are not cached client-side.
- Other accounts' strings render as JSX text; no `dangerouslySetInnerHTML` with user content
  (icons are generated JSX components for that reason).
- **The watch page is controllers outside React** (`src/pages/watch/`): `WatchSession` (session.ts)
  owns the page state and wires `PlayerEngine` (hls.js), `PlayerControls` (the custom player),
  `UpNext` (skip segments + next-episode prompt), `RoomSync` (watch parties, same wire format as
  `room-sync.js`), `CastController` (CAF sender; `cast-sdk.ts` loads the SDK once per document) and
  `Downloader`; each has its own snapshot store (`store.ts`). The pure parts — the Cast LOAD payload
  (`logic/cast.ts`, contentType test included), the HLS downloader's parsers, shortcuts — are
  unit-tested. ffmpeg.wasm is imported only on Download; its worker must be a same-origin file, so
  it's copied into `frontend/public/vendor/ffmpeg` (keep it in step with the `@ffmpeg/ffmpeg`
  version).

### Versioning and updates

Three separate things, deliberately not conflated:

- **What build is this** — `version.ts`: semver from `package.json` + git SHA baked in at image
  build time. Nothing reads `.git` at runtime. `GET /health`/`GET /api/version` report it.
  `API_VERSION` is a separate integer for the HTTP contract, bumped only on breaking change.
- **Schema migrations** — `database/migrator.ts` applies `database/migrations/<n>_<name>.sql` in
  order, once each, recorded in `schema_migrations`, run in `index.ts` **before**
  `server.start()` — failure is fatal on purpose. One run holds one pooled connection
  (`db.withClient`, not `db.query`, so advisory lock/unlock land on the same client) — also
  prevents two containers double-applying. Pre-migrator installs get `001` **baselined**, not
  replayed. Migration files are immutable once deployed — edits are checksum-detected and warned
  about, never silently re-run. **DB access at startup belongs in `WebServer.start()`, not the
  constructor**, which runs before migrations.
- **Client version policy** — `GET /api/version` (public) reports build, `api.version`, and
  policy (`latest`/`minSupported`/`downloadUrl`/`notes`, in `app_settings` key `client_version`,
  admin-managed via `PUT /api/settings/client-version`, env vars as first-boot fallback). A client
  sending `X-Client-Version` gets `updateAvailable`/`updateRequired`. When `enforce` is on,
  `auth/clientVersion.ts` rejects `X-Client: app` below `minSupported` with **426** (exempts
  `/api/version`/`/health`). Browsers are never gated.
- **Server self-update** — `services/update.service.ts` (policy only) compares the GitHub repo's
  latest release tag against `BUILD.version`, decides whether to update (admin-triggered via
  `POST /api/settings/update/apply`, Redis flag 30-min TTL, or `autoApply`, off by default). Host-
  side `updater/` does the work; `update_history` records attempts.

### Data stores

- **Postgres** (`database/db.ts`, `Database`) — thin `pg.Pool` wrapper (`query`/`one`/`all`/
  `close`). Accounts, auth, watchlist/favorites/ratings/history, social, search logging,
  hosting-points/sync config.
- **Redis** (`database/redis.ts`, `Redis`) — thin wrapper (`get`/`set`/`del`/`exists`/
  `increment`). Response cache behind `WebPlatformHandler` (JSON, per-endpoint TTLs) + share
  endpoint rate limiter (`shareLimiter`).

### Auth

- `auth/jwt.ts` — short-lived (15m) signed access JWTs (`JWT_ACCESS_SECRET`) + opaque, hashed
  (SHA-256), long-lived (30d) refresh tokens in Postgres (`refresh_tokens`).
- `auth/oauth.ts` — Google/Discord OAuth. **An identity is matched to a local account only when
  the provider reports the email verified** (`email_verified`/`verified`) — the address is the
  entire link between the two, and a Discord account can carry any unconfirmed address its owner
  typed, which made signing in with one a way into any account whose email you knew. `auth/deviceLogin.ts` — TV sign-in device flow
  (user-code generation/normalization, device-code hashing, Redis TTLs — see invariant below).
- `auth/password.ts`/`auth/rateLimit.ts` — bcrypt + login rate limiting.
- `auth/middleware.ts` — `requireAuth`/`optionalAuth` (`Authorization: Bearer`),
  `createRequireAdmin(db)` (`ADMIN_EMAILS` env allowlist). **Admin is read off the `users` row and
  requires `email_verified`**, never off the JWT's `email` claim alone: registration takes any
  address and answers with a session carrying it, so trusting the claim meant anyone could register
  a listed address that hadn't signed up yet and be an admin in one request. A factory, not a plain
  middleware, because that check needs the database.
- Account data lives in Postgres; schema in `database/migrations/` (starting at `001_init.sql`).

### 18+ content

Gated per user by named **gates**. A source declares its gates in its own provider file
(`adultGates` on the family descriptor; `local` declares `local`), and the user opens one with a
`user_preferences` row `adult-<gate>` set to `true` (`adult-all` opens every one; set from
Account → Preferences). The old `adult_content` key is retired and grants nothing. Key helpers
are in `core/models/AdultGate.ts`; code outside the provider files never names a gate.

- **`adult.service.ts`** (`AdultService.openGates(userId)`) resolves the open set, Redis-cached
  60s, busted by `adult-` preference writes (`AdultService.invalidate`). Only JSON `true` opens a
  gate — preferences are free-form JSON, a string `"true"` must not. Anonymous callers get none.
- **Enforcement is server-side** in `provider.router.ts`/`content.router.ts` (both `optionalAuth`);
  `fetchPublic`/`ensureSessionQuietly` (`frontend/src/lib/auth.ts`) attach the token when present,
  and browsing logged out stays valid.
- **The per-item signal** is `adult` (here `local_titles.adult`, set by hand by whoever adds the
  title) plus an optional `adultGate`; a flagged item naming no gate takes the family's first one.
  A source that can't flag items may implement `AdultCatalogProvider.listAdultIds()` as a
  denylist (`adult-catalog.service.ts`). A whole-provider source sets `adult: true`
  (`isAdultProvider()`); `LocalProvider`'s family doesn't.
- **Individual titles** filtered from `/home`, `/search`, `/genres/:id`, `/shows/:id` (403 on
  gated detail, naming the preference that would unlock it) via `adult-filter.service.ts`
  (`blockedGate`/`filterItems`/`filterCategories`, reading plain JSON properties). `servers`/`video` **403 as well**: they only ever see an id one level
  below the title, so they walk back up to it via `showIdForPlayableId`
  (`PlayableOwnershipProvider` in `core/models/Provider.ts`, a parse rather than a lookup) and
  check the flag on the cached show. Filtering discovery alone left the id itself as the whole
  gate — one obtained while the preference was on, or shared out of band, played for anyone.
  `seasons/:id/episodes` is still unfiltered: it lists metadata, not anything playable. A provider
  that doesn't implement the capability leaves the gate exactly where it was.
- **Library rows** are `{provider, show_id}` only, so `filterAdultRows` in `account.router.ts`
  looks each title up and applies the same `blockedGate`. It also hides rows of unregistered
  providers and of closed whole-provider 18+ sources; a failed lookup keeps the row.
  `GET /api/shows/:id` is the backstop, and `fetchShow` (`frontend/src/lib/api.ts`) treats its
  403 as permanent (drop the row).
- **Filtering happens after the cache**, in `adult-filter.service.ts` — `WebPlatformHandler`'s
  response cache stays global/unfiltered/keyed by provider only.

## Cross-cutting invariants (with `app/`)

Span both projects — changing one side alone breaks things local tests won't catch. Client half
described in `app/CLAUDE.md`.

- **Version handshake.** App sends `X-Client-Version`, reads `GET /api/version` for
  `updateAvailable`/`updateRequired`. Any request can 426 with a `client` payload once enforcement
  is on — handle globally, not just at startup, and never treat as an auth failure. Raise
  `minSupported` only once the newer build is published at `downloadUrl`.
- **Native auth.** Web keeps refresh token in an httpOnly cookie, unusable by native clients. App
  sends `X-Client: app`; `sendTokens` in `auth.router.ts` also returns the refresh token in the
  JSON body and accepts it back in the body on `/refresh`/`/logout`. OAuth uses an allowlisted
  `redirect_uri=streamio://auth`. **Browser behavior must stay byte-identical.**
- **A TV cannot do OAuth, so it pairs instead.** Android TV has no browser/https handler for its
  Custom Tab. `POST /api/auth/device/*` (`auth/deviceLogin.ts`): TV requests a code, shows it,
  polls; user approves from a phone at `/tv`. **The two codes aren't interchangeable** — the
  *user code* is short/on-screen/room-visible and can only *approve* (`/device/claim` is
  `requireAuth`, binds whoever's signed in); the *device code* is 32 random bytes, never leaves
  the TV, stored only as SHA-256, checked by `/device/token`. Swap the guard and reading a TV
  screen becomes account takeover. `/device/token` returns **200** for both pending and
  ready-session, **410** for expired/redeemed. Approved records get a shorter TTL than pending —
  from approval to redemption it's worth a session. `npm run test:device-login` covers the code
  helpers incl. alphabet parity with `frontend/src/pages/tv/device-code.ts`.
- **Only a rejected refresh token ends a session — except on reuse.** Refresh tokens rotate on
  use; `rotateRefreshToken` keeps a 60s grace window in Redis (`rtg:<hash>`) — a recently-retired
  token is still honored (client whose response was lost mid-rotation), but **only while its chain
  still has a live token**: a grace entry outlives the rotation that wrote it and nothing clears
  it, so honoring one unconditionally would undo a logout, a password reset, or the reuse
  revocation below. A token that merely *expired* is rejected on its own and revokes nothing. But a token this server **rotated away and
  is handed again past the grace window, while still unexpired**, is treated as a leak: every
  token in its `family_id` chain is revoked (migration `006`), which kills the successor an
  attacker may already hold. **"Rotated away" is `rotated_at`, not `revoked`** (migration `007`):
  a logout, a password reset and the family revocation itself all set `revoked` too, and reading
  that as evidence made every other device's next refresh log a reuse warning and re-kill an
  already-dead chain. Families are per-login, so the user's other devices stay signed in —
  revoking the whole account would let one client that lost a response sign them out everywhere.
  Both clients: only 401/403 *from `/api/auth/refresh` itself* clears stored tokens; 429/5xx/
  unfollowed redirect/offline are retryable and leave the session intact.
- **Redirects.** `dart:io` auto-follows GET/HEAD only, so the app follows all methods by hand,
  preserving method+body (unlike a browser, which downgrades a 302'd POST to GET). Keep this in
  mind before redirecting any write endpoint.
- **Path-prefixed installs.** `https://host/streamio` works: the proxy strips the prefix (routes
  register at root), but `APP_URL` must *include* it (`content.router.ts` derives
  `CAST_PUBLIC_BASE` from it; the Cast receiver has no page origin to resolve relative URLs
  against). Get it wrong and the master manifest loads while every segment 404s.
  **Refresh cookie must not be scoped from the prefix** — the browser's request path need not
  match `APP_URL`'s prefix (the frontend derives its prefix from its own address), so a cookie at
  `/streamio/api/auth/refresh` may never be sent: login works, session dies at the first token
  expiry. `REFRESH_COOKIE_PATH` is therefore
  `/`; every set/clear also clears older narrower paths.
  Same trap, two more forms: the proxy resolves a manifest's relative children against the URL
  that **served** it (`upstream.url`), not the one requested — they differ whenever upstream
  redirects (an upstream redirector landing on a different host → wrong base, master loads,
  children 404). And `/api/cast-proxy?direct=1` rewrites child URIs **relative to the manifest's
  own URL**, deliberately not root-relative — a leading slash would drop the mount prefix.
- **`POST /api/episodes/:id/video` only accepts a server that episode listed.** The `server` in the
  body must carry a `src` present in `GET /api/episodes/:id/servers` for the same id, or the
  request is a **400**. Nothing downstream reads `:episodeId` — `resolveVideo` gets the body and
  nothing else — so without this the path id and the thing actually resolved are unrelated, and
  the 18+ gate (which checks the path id) would guard a value the request never uses. Both clients
  and the Cast receiver already POST an entry taken verbatim from the `/servers` response, so this
  asks nothing new of them; a client that synthesizes a `server` object will break.
- **A resolved stream carrying `headers` must be proxied, whatever its host** — those headers
  exist because forbidden fetch/XHR header names (Referer/Origin/`sec-fetch-*`) are needed, so
  only a server-side fetch can send them. `needsSourceProxy` (`pages/watch/logic/stream.ts`) keys off the payload for
  this reason rather than a hostname list, since a resolver's CDN host can be generated fresh per
  resolve. `LocalProvider.getVideo` never attaches headers — its URL is this server's own origin
  — so this path is exercised by any future provider that needs it, not by `local` today.
- **The Chromecast `customData` contract spans three repos.** `buildCastCustomData()`
  (`frontend/src/pages/watch/logic/cast.ts`) attaches provider/show/episode ids, artwork, episode list to every LOAD; Flutter
  sends the same shape (`app/lib/core/cast/cast_payload.dart`); the receiver (`cast-receiver`)
  consumes it to advance episodes/re-resolve dead streams. Canonical write-up is that repo's
  `docs/protocol.md`. **Every field must stay optional** — the receiver degrades field by field,
  and the no-customData path stays live for older app builds. Adding fields is safe anytime;
  removing/renaming needs coordination.
  The `MediaInformation` around it has one detail that is *not* optional: **`contentType` is
  `application/x-mpegurl`, lowercase** (`video/mp4` for a progressive source). CAF's
  contentType → pipeline lookup is case-sensitive, so `application/x-mpegURL` is handed to the
  plain media element, fails ~13s into the load as error 100, and poisons that receiver page for
  every later load — the recovery ladder then burns all three attempts on a stream that is fine.
  The receiver canonicalizes it too, but a receiver deployment can be older than a sender.
- **The receiver deploys on its own schedule** — a static page shared by every install, often
  newer than the backend it talks to, sometimes served stale from a device cache. The endpoints
  it calls itself (`/api/shows/:id`, `/api/seasons/:id/episodes`, `/api/episodes/:id/servers`,
  `POST /api/episodes/:id/video`, `/api/cast-proxy`, `/api/cast-log`) are a public contract in
  both directions, not internal routes.
- **Registration refusals are part of the app contract.** `POST /api/auth/register` answers `403`
  with `code` `REGISTRATION_CLOSED` | `INVITE_REQUIRED` | `INVITE_INVALID` and accepts an optional
  `invite_code`; `GET /api/auth/registration` returns `{mode}`; OAuth takes `?invite=`. The Flutter
  client must send/handle these before an install can go invite-only for app users.
- **Resolved streams are never cached client-side.** `POST /api/episodes/:id/video` returns
  signed URLs expiring in minutes; clients re-resolve per playback attempt, a paused download
  re-resolves before resuming. Don't switch to long-lived URLs without updating both clients.
