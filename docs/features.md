# Features

## Multi-Server Sync

Streamio can merge user-library data (watchlist, favorites, ratings, watch history, follows)
across several independently hosted Streamio instances ("hosting points"), so the same account
stays up to date no matter which server the user is on.

- Pull-based and bidirectional: each server periodically pulls changes from every enabled peer
  and merges them into its own database. It never pushes to peers — they pull on their own
  schedule.
- Users are matched across servers **by email only**. If no local user has a peer's email, that
  row is skipped — sync never creates new accounts, it only merges into existing ones.
- Additive-only: deletions do not propagate between servers.

Hosting points and the sync schedule are managed under `/api/settings`, which is restricted to
admins (see `ADMIN_EMAILS` in [Configuration](configuration.md)).

Implementation: `services/sync.service.ts` and `services/settings.service.ts`; the pull endpoint
peers call is `sync.router.ts` (`GET /api/sync/export`), gated by a shared-secret check rather
than user auth. See [Architecture](architecture.md#services-layer-servicesservicets).

## Chromecast

Casting uses a custom Cast Application Framework (CAF) receiver instead of the default media
receiver, because Streamio's HLS streams (demuxed audio/video renditions) aren't handled correctly
by the default one.

**The receiver lives in its own repository, [cast-receiver][receiver-repo], and is deployed as a
static page.** Google Cast pins an application id to one fixed receiver URL, so it could not be
per-install anyway — and the receiver is told which backend to talk to per cast, in
`customData.apiBase`, so a single deployment serves every install.

If `CAST_RECEIVER_APP_ID` is left unset, Streamio uses the app id of that shared deployment, and
casting works out of the box. Set it only if you want to run your own receiver: register a Custom
Receiver in the [Google Cast SDK Developer Console](https://cast.google.com/publish) pointing at
your own deployment of that repo, then put its Application ID in your `.env`:

```
CAST_RECEIVER_APP_ID=<your app id>
```

Both senders read it from the server at runtime via `GET /api/cast-config`, so no client release
is needed. See the receiver repo's README for the console walkthrough and the test-device
registration you need while iterating.

**`APP_URL` must be reachable over https.** The receiver is served over https, so an `apiBase` on
plain `http://` is blocked as mixed content: playback still starts, but autoplay-next,
re-resolution and remote logging all go dark. A Cloudflare Tunnel or any TLS-terminating reverse
proxy in front of the install is https, so a normal install is fine.

[receiver-repo]: https://github.com/jaupi-enrico/cast-receiver

Playback is also routed through `/api/cast-proxy` for any resolved stream carrying `headers` — see
[Architecture § Frontend](architecture.md#frontend-public) for why.

### What the receiver does

The receiver draws its own UI (idle / loading / playing / paused / up-next / error) on an overlay
above `<cast-media-player>`, and does more than play a URL:

- **Auto-plays the next episode by itself.** It resolves servers and the stream URL against the
  public API rather than replaying a queue the sender pushed — resolved stream URLs expire in
  minutes, so pre-resolved queue items would be dead on arrival, and doing it receiver-side means
  autoplay keeps working after the browser tab that started the cast is closed.
- **Re-resolves an expired or broken stream** (errors 905/315/network) up to three times, rotating
  the server each attempt, and resumes at the same second.
- **Renders sideloaded subtitles**, restyled via `TextTrackStyle`. Their URLs go through
  `/api/cast-proxy` — upstream VTT is often plain `http` and never carries a CORS header, either
  of which makes CAF drop the track silently.
- **Keeps `MediaInformation.metadata` populated** even though the DOM draws the UI, because that
  is what Google Assistant and the phone's media notification read.

The browser page becomes a remote while casting: `#castPanel` (the cast button toggles it) gives
play/pause, seek, volume, episode switching and disconnect, and reports playback position to watch
history every 30s. History only advances while that page is open — the receiver has no access
token and cannot write it itself. Watch-party sync stands down for the duration of a cast session.

### The `customData` contract

The sender attaches a `customData` object to every `LOAD`. **This is a cross-client interface** —
the Flutter app is the other sender, and the receiver is a third repo — so every field is optional
and the receiver degrades field by field rather than requiring a coordinated release. Adding a
field is safe; removing or renaming one is not.

The canonical description of the contract, the `urn:x-cast:com.streamio.control` message list and
the API surface the receiver calls on its own lives with the receiver, in
[`docs/protocol.md`][receiver-protocol] — it is the one implementation both senders must satisfy.

This repo's half is `buildCastCustomData()` in `public/scripts/watch.js`, which attaches
provider/show/episode ids, artwork, subtitles and the episode list (`{id,s,e,t}`) to every LOAD,
plus `apiBase` and `castProxyBase` (from `GET /api/cast-config`) telling the receiver which
install to talk to. `castProxyBase` must equal `CAST_PROXY_PREFIX` in `routes/content.router.ts`
character for character: the receiver has no page origin, so a mismatch means the master manifest
loads and every segment 404s.

Both sides treat every message as advisory: a device may be running an older receiver out of its
cache.

[receiver-protocol]: https://github.com/jaupi-enrico/cast-receiver/blob/main/docs/protocol.md

### `APP_URL` must not redirect

Whatever `APP_URL` points at has to answer `/api/*` **directly**, with no redirect. It is what
`CAST_PROXY_PREFIX` is built from and what the sender hands the receiver as `apiBase`, so it is
the base for the manifest, every rendition, every segment, and the receiver's own API calls. If a
reverse proxy in front of the install redirects `/api/*` instead of proxying it, casting fails
with an instant **905** (CAF won't follow a cross-origin redirect for a master manifest) and
receiver-side episode resolution fails silently (a redirected POST is not replayed as a POST). A
quick-tunnel URL that changes on every restart is never a valid `APP_URL` either.

The receiver logs its environment and every state transition to `GET /api/cast-log`, which prints
`[CAST-RECEIVER]` lines in the `streamio` container — the only practical way to debug a TV.
Known-good CAF build is logged as `[R][env] caf=…` at boot; the `v3` gstatic URL is a rolling
channel, so record what worked if you ever need to bisect.

## Returning from a dead tunnel hostname

Behind a front end that hands the install a fresh hostname on each restart (a quick tunnel reached
through a stable DDNS address that 302s to it), every old tab, bookmark and history entry points
at a hostname that stops existing. With `REDIRECT_URL` set, the page registers a service worker,
`/tunnel-sw.js`, on each hostname it is served from. When a later page load on that hostname
can't reach the network, or Cloudflare answers with its own tunnel error (520–527, 530), the
worker redirects to the same path and query under `APP_URL`, and the stable address forwards it
to the live hostname.

- **Page navigations only.** API calls, media segments and assets never pass through it.
- **The target is `APP_URL`, from server config**, never something the browser picked up (a query
  parameter, the referrer). Those are forgeable, and a forged one would become that browser's
  redirect target for good.
- **It only rescues hostnames visited after it shipped.** A dead origin that never installed the
  worker has nothing to run.
- Unset `REDIRECT_URL` and the script 404s and the page unregisters any copy it finds.
- Sign-in doesn't carry over: each hostname is a separate origin, so its storage and refresh
  cookie are its own.

## Usage reporting for server-up

Idle auto-stop, wake-on-request and host power-off are done by [server-up](https://github.com/jaupi-enrico/server-up),
not by Streamio. Streamio's only job is to say honestly whether it is in use:
`GET /internal/usage` (header `X-Usage-Secret`, value from `USAGE_SECRET`) returns server-up's native
`serverup` format:

```json
{ "inUse": true, "activeSessions": 2, "lastActivityAt": "2026-06-01T11:50:00.000Z" }
```

- `inUse` is true while a player fetched HLS data in the last 90 s, a watch-party socket is open,
  an encode is running or queued, or an admin upload chunk arrived in the last 2 min.
- `lastActivityAt` is the last real request. Health checks, metrics scrapes, update/sync polls and
  this endpoint itself are excluded, so polling never keeps the server awake.
- `USAGE_SECRET` unset → 503; wrong secret → 401. server-up reads any non-200 as "unknown", which
  never counts as idle. State is in memory, so a restart starts with no activity.

Setup in server-up (service page → Power): usage URL `http://streamio:8080/internal/usage` (a
Docker/LAN address, not loopback), format `serverup`, header `X-Usage-Secret`, secret variable
`USAGE_SECRET` (it must be in server-up's `USAGE_SECRET_ENVS`, api and worker). Streamio is safe to
stop and start: data lives on volumes and its Compose project starts together. Disable any old
`streamio-power-controller.service` on the host.

## Watch parties (rooms)

Lets a group of logged-in users watch the same title in sync. See
[Architecture § Watch parties (rooms)](architecture.md#watch-parties-rooms) for the full design
(REST membership model, the idle-room reaper, and the WebSocket realtime layer).

## Skip Intro / Recap / Credits / Preview

The watch page overlays a "Skip" button, matching the existing "Play next episode" prompt in look
and interaction, whenever [TheIntroDB](https://theintrodb.org) has timestamps for the segment the
playhead is currently in. All four of TheIntroDB's segment kinds are handled — intro, recap,
credits, and preview — each with its own button label, and a segment whose end "runs to the end of
media" (a common shape for credits/preview) behaves like the next-episode action instead of just
seeking to the last frame.

TheIntroDB (API v4) is keyed by TVDB id, and resolves a TMDB or IMDB id to it server-side, reading
season/episode in that id's own numbering. A local title only has one when its `imdb_id` was filled
in — by hand, or via the admin "fill in from a TMDB id" flow
(`services/tmdb-import.service.ts`) — so a title with neither an id nor one on file just never
shows the button; there's no title-matching fallback for a source that isn't scraped from
anywhere. This feature is always best-effort and can never block or break playback.

Implementation:

- `services/intro-db.service.ts` — wraps the official [`theintrodb`][theintrodb-npm] client
  (native id lookup, Redis caching, self-throttling under TheIntroDB's rate limit, and fail-silent
  error handling).
- `GET /api/intro-segments` in `routes/content.router.ts` — provider-agnostic; it never dispatches
  through `Core` and isn't gated by the adult-content check, since it's pure third-party metadata,
  not provider content.
- `public/scripts/watch.js` (`loadIntroSegments`/`maybeShowSkipSegment`) and the
  `#skipSegmentPrompt` overlay in `public/watch.html`/`watch.css`.

An optional `THEINTRODB_API_KEY` (see [Configuration](configuration.md#streaming)) prioritizes
your own submissions in TheIntroDB's averaging; anonymous reads work fine without one.

**Casting.** The Chromecast receiver (`cast-receiver`, a separate repo) renders its own Skip
button and fetches `/api/intro-segments` itself — the same "resolve it receiver-side" approach it
already uses for the episode queue, so the button keeps working for an episode the receiver
advanced to on its own after this tab (or the Flutter app) is closed. `buildCastCustomData()`
hands over `tmdbId`/`imdbId`/`year` as hints (reusing whatever `loadIntroSegments()` already
resolved for the local button), but they're optional — the receiver derives `tmdbId` from `showId`
itself when absent and otherwise falls back to the same title-only fuzzy match. The web cast panel
(`#castSkipSegmentBtn`) and the Flutter app's `CastControlPanel` both also show a Skip button,
driven by the receiver's `STATE.skipSegment` and sending `SKIP_SEGMENT_NOW` — see
`docs/protocol.md` §5 in the receiver's repo for the full contract, including the physical TV
remote (D-pad OK/Back/Left/Right) support that button also needs.

[theintrodb-npm]: https://www.npmjs.com/package/theintrodb

## Account stats and badges

Every account accumulates a set of viewing statistics, and earns badges as those numbers cross
thresholds. Both live under **Account → Stats**, and both are **private**: `GET
/api/account/stats` and `GET /api/account/badges` sit on the `requireAuth` account router and read
the user id from the token, so there is no shape of either URL that returns someone else's
numbers. Nothing is surfaced on a public profile or in the social feed.

### The stats

| Stat | Source |
| --- | --- |
| Watch time | Accumulated counter (`user_stats.total_watch_seconds`) |
| Episodes finished / movies finished / still watching | `watch_history` |
| Shows finished | `watch_history` — shows with no unfinished episode |
| Titles started | Distinct `(provider, show_id)` in history |
| Current streak / longest streak / active days | `user_watch_days` |
| Watchlist, favorites, titles rated, average rating | `watchlist`, `favorites`, `ratings` |
| Providers used, most-watched provider | `watch_history` |
| Followers, following, shares sent/received, reactions received | `follows`, `shares`, `share_reactions` |
| Member since, first/last watched | `users`, `watch_history` |

Two of those can't be derived from the existing tables, because `watch_history` keeps **one
upserted row per title/episode** rather than an event log:

- **Watch time.** A row remembers only the furthest point reached, so a rewatch — or watching the
  same episode twice — adds nothing to a `SUM`. The counter accumulates the *delta* of each
  progress report instead, clamped to 4h per report so a client reporting a garbage duration (or a
  seek to the end of a 12-hour "episode") can't mint hours out of nothing.
- **Which days were watched on.** A row carries one `watched_at`, overwritten on every later
  report, so a day's activity vanishes the moment the same episode is touched again. `user_watch_days`
  keeps the day set separately, which is what makes real streaks possible.

Both are written by the same statement that records watch progress
(`AccountService.upsertWatchProgress`), so they can't drift from it, and both deliberately survive
*Clear history* — deleting the record of *what* was watched shouldn't retroactively un-earn the
time spent watching it.

"Shows finished" means **every episode in your history for that show is completed**, not "watched
all episodes that exist". The true episode count lives upstream: learning it would cost a provider
fetch per show, and for a running series it changes under you.

### The badges

The catalogue lives in `services/badges.catalog.ts` — 30-odd badges in nine categories (watch time,
episodes, movies, shows, streaks, library, ratings, social, discovery), each a slug, an icon, a
stat and a threshold. It is code rather than a table on purpose: a badge is a name, an icon and a
number, all three get reworded, and none is worth a migration.

- Adding a badge awards it retroactively, on the owner's next stats read, to everyone whose
  numbers already clear it. **Renaming a slug is not backwards compatible** — it orphans every row
  already earned under the old one. Reword the label, keep the slug.
- A badge is awarded the first time its threshold is crossed and **never revoked**: `earned_at` is
  a fact about the past, so clearing your history or losing a follower doesn't take a badge back.
- Awarding happens on the stats read itself (`StatsService.syncBadges`), which is why that endpoint
  isn't cached — someone who just crossed a threshold should see the badge on the page that made
  them cross it.

Implementation: `database/migrations/003_stats_badges.sql` (`user_stats`, `user_watch_days`,
`user_badges`), `services/stats.service.ts`, `services/badges.catalog.ts`, the two routes in
`routes/account.router.ts`, and the Stats tab in `public/account.html` /
`public/scripts/account.js` / `public/styles/account.css`.

## Audio tracks, subtitles and seek previews

A local title is converted to HLS by `services/transcode.service.ts`. Beyond the quality ladder it
now keeps what a viewer needs from a multi-track upload:

- **Audio tracks.** Every audio stream (up to 8) is encoded once as stereo AAC and published as an
  alternate-audio rendition shared by all quality rungs, so a viewer changes language without
  changing quality. The player has an *Audio* menu when there are two or more; the
  `preferred_audio_lang` preference picks one at start. Unset, the file's own default track plays.
- **Subtitles.** Text subtitle streams in the upload (SRT, ASS/SSA, mov_text, WebVTT) are extracted
  to WebVTT and listed in the master playlist. An admin can also attach a `.srt`/`.vtt`/`.ass`
  per file (File details → Add subtitles); Latin-1 files are converted to UTF-8 on the way in.
  Picture-based subtitles (PGS, DVD) can't be converted — upload a text file for that language.
  Each VTT carries an `X-TIMESTAMP-MAP` measured from the real first segment, because ffmpeg's
  MPEG-TS output starts ~1.4 s into the PTS timeline and cues would otherwise appear that much early.
- **Seek-bar previews.** Sprite sheets (160 px frames, 10×10 per sheet) plus `thumbs/thumbs.vtt`
  are generated next to the playlists; the player finds them by deriving the URL from
  `master.m3u8`. A file without them (converted before this, or any other source) just shows the
  time tooltip.

`master.base.m3u8` is ffmpeg's own master; `master.m3u8` is rebuilt from it plus the file's
subtitle rows every time a track is added or removed. A file converted before this existed has no
audio group, no subtitles and no previews until it is uploaded again (the original is deleted after
a successful conversion).

## Conversion queue and library admin

`/admin/local-provider` shows a stats header (titles, playable hours, disk used/free), a live
conversion queue (stage and percentage of the running job, cancel, remove, *move to top*), and the
library as a grid, a sortable/filterable table with bulk delete and bulk retry, or a collections
editor. *File details* shows what was found in the upload (codecs, resolution, tracks).

- The queue is in memory, but jobs aren't lost with it: at boot every file left `pending` or
  `transcoding` whose original still exists is re-enqueued; one whose original is gone is failed
  rather than left spinning.
- Cancelling stops ffmpeg; the file becomes *failed — Cancelled* and Retry works. Deleting a title
  cancels its running encode first, so ffmpeg doesn't recreate the directory being deleted.

## Collections and playlists

- **Collections** are admin-curated and server-wide: rows on the home page after *Recently added*
  (e.g. "Christmas"), in the order set on the admin page. An empty collection isn't shown. Editing
  one drops the provider's cached home response so the change is visible at once.
- **Playlists** are per user, private and ordered (`/api/playlists`, up to 50 playlists of 500
  titles). Items are `{provider, show_id}` like the watchlist, so a playlist can mix sources. Manage
  them in Account → Playlists; "＋ Playlist" on a title's page adds it to one. An 18+ title the
  viewer can't see is left out, as in the other library views.

## Playback quality options

Beyond the quality menu and default quality: a **stats overlay** (key `D`: resolution, bitrate,
connection estimate, buffer, dropped frames, tracks, direct vs. proxied), a **maximum automatic
quality** preference (caps what *Auto* picks, e.g. 480p to save data; a manual choice can still go
higher), and a **sleep timer** (15/30/60 min, or stop after the current episode).

## Sign-ups: open, invite-only or closed

Account → Admin → **Sign-ups** sets who may create an account. In *invite only*, an admin makes
codes (`XXXXX-XXXXX`, with a use limit and an expiry) and shares a link
(`/login?invite=CODE`) that opens the sign-up form with the code filled in. The rule applies to
both email sign-ups and a first-time Google/Discord sign-in (the code rides through the OAuth
`state`). Existing accounts are never affected.

- A code's use is taken in a single `UPDATE … WHERE uses < max_uses`, so two people racing for the
  last use can't both win; if the account then can't be created (email already taken) the use is
  given back.
- Refusals are `403` with `code` = `REGISTRATION_CLOSED`, `INVITE_REQUIRED` or `INVITE_INVALID`.
  **The Flutter app lives outside this repo and needs a matching update** to send `invite_code` and
  to show these.
- Codes are stored as typed (the admin sees them again to copy links); the table is admin-only.

## Backup providers

If a source gets blocked, disable it in **Admin → Providers** and pick a **Backup provider** for
it. While it is disabled, anything saved under it — watchlist, favourites, history, shared links —
is found by name on the backup and plays from there, with the backup's metadata. Nothing is
rewritten, so re-enabling the source brings the original back.

- Matching is by title (and original title), release year and series-vs-film; an IMDb id is
  decisive when both sides have one. A title with no confident match shows as unavailable, as before.
- Library entries only store ids, so the server saves each title's **name**. It does that
  automatically for working sources (on every details fetch and a periodic sweep). For a source
  that is **already blocked**, press **Capture names now** next to its backup: the server reads
  every saved title's name from the source itself, even while it's disabled, without re-enabling
  it for anyone. Titles the source can't answer for are counted as unreachable and stay unavailable.
- A backup must have the same 18+ classification as its source, and the 18+ preference is checked
  against the backup. The status line under each backup shows how many titles matched.
- Watch progress recorded under the blocked source isn't carried to the backup.

## Metrics and audit log

- **Metrics.** With `METRICS_TOKEN` set, `GET /internal/metrics` serves Prometheus text: request
  counts and latency by route *template*, cache hit/stale/miss, cast-proxy retries, Postgres pool,
  transcode queue, open room sockets, library files by status, plus Node process metrics. The admin
  *Health* card shows a few of the same numbers.
- **Audit log.** Every successful admin mutation (settings, library, collections, invites, sign-up
  mode) is recorded with who, when, from where and the redacted request body; account creation and
  deletion too. Secret-looking keys (`secret`, `token`, `password`, `code`, `api_key`…) are replaced
  with `[redacted]` before storage. Entries older than `AUDIT_RETENTION_DAYS` are pruned daily. Read
  it under Account → Admin → Audit log.

## Languages

The interface is available in English, Italian, Spanish and French (Account → Preferences →
Language; *Browser language* follows the browser). The default is English — the site's language
before there was a choice — so nobody's UI changes until they pick one.

Strings live in `frontend/src/locales/<lang>.json` as flat keys; `en.json` is the source and the
fallback, so a missing translation shows English, never a blank. Plurals use `_one`/`_other` key
pairs through `Intl.PluralRules`. A test asserts every language has exactly the keys English has,
with the same `{placeholders}`.

**The Italian, Spanish and French catalogs are machine-written and have not been reviewed by a
native speaker.** Not everything is translated yet: converted are the navigation, sign-in/sign-up,
account tabs, preferences, playlists, the admin settings cards, the library admin panels, the title
page and the whole watch player. Still English: home, catalog, search, providers, rooms, the TV
sign-in, the social/stats/history/profile tabs, the watch page's episode/room/cast panels, page
titles, server error messages and email templates.
