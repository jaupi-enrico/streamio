# Configuration

Create a `.env` file (`cp .env.example .env`) and fill in the values below. See
`.env.example` in the repo root for the full list with defaults.

## Streaming

| Variable | Description |
|----------|-------------|
| `TMDB_API_KEY` | Used by the admin "fill in from a TMDB id" flow when adding a local title (`services/tmdb-import.service.ts`) — metadata enrichment for your own library, not a streaming source |
| `THEINTRODB_API_KEY` | **Optional.** Powers the watch page's "Skip Intro/Recap/Credits/Preview" button ([theintrodb.org](https://theintrodb.org)). Anonymous reads work without a key; set one only to prioritize your own submissions in their averaging. |

## Application

| Variable | Description |
|----------|-------------|
| `NODE_ENV` | production/development |
| `APP_URL` | Public base URL this server is reachable on (OAuth redirects, email links, Chromecast proxy base). Include any reverse-proxy path prefix, no trailing slash. **For Chromecast it must be https** — the receiver page is https, so an http base is blocked as mixed content |
| `APP_NAME` | Application name |
| `RESEND_API_KEY` | API key for email sending |
| `ALLOW_PRIVATE_UPSTREAM` | **Optional, `1` to enable.** Lets `/api/cast-proxy` and video resolution fetch private/loopback addresses. Off by default: those endpoints take an absolute URL from the caller, so without the block they proxy anything the container can reach that the internet cannot (cloud metadata on `169.254.169.254`, the `db`/`redis` containers, localhost). Turn it on only to play a source on your own LAN, and only on an install that isn't publicly reachable. Only the *address* check is lifted: the http(s)-only rule, the single-resolution rule (which is what stops DNS rebinding) and the redirect chase stay on |
| `TRUST_PROXY` | **Optional, set only behind a reverse proxy.** How far `X-Forwarded-For` is believed when the rate limiters decide who a request came from. Unset ignores the header and uses the socket peer — right for a directly-exposed install, since otherwise a caller draws a fresh per-IP budget for every request just by varying the header. Behind a proxy the socket peer is the proxy and every client shares one bucket, so set the number of proxies in front (usually `1`), a comma-separated list of trusted addresses/CIDRs or Express presets (`loopback`, `uniquelocal`), or `true` to trust the whole chain (only when nothing but your proxy can reach the port). Proxies on the same host or Docker network (a host Caddy in front of the `redirect` container): `loopback,uniquelocal`, which holds whatever the compose subnet or hop count is |

## Authentication

Generate JWT secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

| Variable |
|----------|
| `JWT_ACCESS_SECRET` |
| `JWT_REFRESH_SECRET` |

## Google OAuth

Create an OAuth application in Google Cloud.

Redirect URI:

```
http://localhost:8080/api/auth/google/callback
```

Variables:

```
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
```

## Discord OAuth

Create an application in the Discord Developer Portal.

Redirect URI:

```
http://localhost:8080/api/auth/discord/callback
```

Variables:

```
DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=
```

## Admin / Multi-Server Sync

Comma-separated list of user emails allowed to manage `/api/settings` (hosting points, sync
on/off, sync interval). See [Multi-Server Sync](features.md#multi-server-sync).

```
ADMIN_EMAILS=
```

**The account must have verified its email before it counts as an admin.** Registration accepts
any address and issues a session immediately, so without that requirement anyone could register
*as* a listed address on an install where the admin hadn't signed up yet and be handed admin on
the spot. Sign up, click the link in the verification mail (or sign in with Google/Discord on that
address, which proves the same thing), and the settings routes open up.

On an install that predates this rule, an existing admin account may never have been verified —
the settings routes then start answering 403, and the server log says which address and why. Any
of these fixes it:

- `POST /api/auth/verify-email/resend` with that email, then click the link. With no mail
  transport configured the link and raw token are printed to the server log
  (`docker compose logs streamio`) — `verify-email.html` accepts the token pasted in.
- Sign in with Google or Discord on the same address.
- Set it directly, if you already know the address is yours:
  `docker exec -i streamio-db psql -U postgres -d streamio -c "UPDATE users SET email_verified = TRUE WHERE email = 'you@example.com';"`

## Power Controller / Auto-Shutdown

Shared secret the host-side `power-controller` (see
[Auto-Shutdown / Power Control](features.md#auto-shutdown--power-control)) must send as
`X-Power-Secret` when polling `GET /internal/power/status`. Leave unset to disable the endpoint
(the feature is opt-in).

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

```
POWER_CONTROLLER_SECRET=
```

## Sign-ups

| Variable | Description |
|---|---|
| `REGISTRATION_MODE` | **Optional.** `open` (default), `invite` or `closed`. Only the value used *before* an admin saves a choice in Account → Admin → Sign-ups; the saved setting wins afterwards. Existing accounts always sign in. An unrecognised value is treated as `open`, so a typo can't lock everyone out. |

## Observability

| Variable | Description |
|---|---|
| `METRICS_TOKEN` | **Optional.** Enables `GET /internal/metrics` (Prometheus text format), gated by `Authorization: Bearer <token>` or `X-Metrics-Token`. Unset, the endpoint answers 404. Labels are route templates (never raw paths) and carry nothing about users or titles. Scrapes are excluded from the idle-shutdown activity clock, so Prometheus polling won't keep the machine awake. |
| `AUDIT_RETENTION_DAYS` | **Optional**, default `180`. How long audit-log entries are kept; pruned once a day. `0`, negative or non-numeric values fall back to the default rather than deleting everything. |

## Chromecast

Optional. Unset uses the shared receiver deployment
([cast-receiver](https://github.com/jaupi-enrico/cast-receiver)); set it only to
point at your own. See [Chromecast](features.md#chromecast).

```
CAST_RECEIVER_APP_ID=
```

## Versioning & Updates

See [Versioning & Updates § Configuration](versioning-and-updates.md#configuration) for the full
reference (server-side and updater-side variables, plus the admin API).

| Variable | Purpose |
|---|---|
| `UPDATE_CONTROLLER_SECRET` | Shared secret the updater sends as `X-Update-Secret`. Must match `updater/.env`. |
| `UPDATE_REPO` | `owner/name` releases are published to. A default only — the admin API overrides it. |
| `UPDATE_GITHUB_TOKEN` | **Required for a private repo.** Needs `Contents: read`. |
| `CLIENT_LATEST_VERSION` | Fallback for `/api/version`'s `latest`. |
| `CLIENT_MIN_VERSION` | Fallback for `minSupported`. |
| `CLIENT_DOWNLOAD_URL` | Where a too-old client should go. |
