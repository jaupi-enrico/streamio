import { recordCastProxyRetry } from "../services/metrics.service.js";
import { Router } from "express";
import type { Request } from "express";
import { Readable } from "node:stream";
import { WebPlatformHandler } from "../PlatformHandler.js";
import { UnknownProviderError } from "../core/core.js";
import {
    BlockedUrlError,
    HostResolutionError,
    assertObjectFetchable,
    parseHttpUrl,
    safeFetch,
} from "../core/utils/ssrf.js";
import type { Database } from "../database/db.js";
import type { Redis } from "../database/redis.js";
import { AdultService } from "../services/adult.service.js";
import { AdultCatalogService } from "../services/adult-catalog.service.js";
import { IntroDbService, type IntroLookupParams } from "../services/intro-db.service.js";
import {
    blockedGate,
    filterCategories,
    filterItems,
    type AdultContext,
} from "../services/adult-filter.service.js";
import { adultKeyFor, allGatesOpen } from "../core/models/AdultGate.js";

// Public base the Chromecast reaches us on. Child segment/variant URLs in a
// rewritten HLS manifest MUST use this exact base — the same base the
// browser sender uses (fetched via GET /api/cast-config) — or the master
// manifest loads while every segment 404s. Configurable via APP_URL.
const CAST_PUBLIC_BASE = (
    process.env.APP_URL || "http://localhost:3003"
).replace(/\/+$/, "");
const CAST_PROXY_PREFIX = `${CAST_PUBLIC_BASE}/api/cast-proxy?url=`;

// Custom CAF receiver app id registered in the Google Cast console (see
// README "Chromecast" section for how to register your own).
const CAST_RECEIVER_APP_ID = process.env.CAST_RECEIVER_APP_ID || "BF64D6B2";

// Rewrite an HLS manifest so every referenced URI (variant playlists, media
// segments, AES keys, #EXT-X-MEDIA / #EXT-X-KEY URIs, ...) is routed back
// through this proxy. `proxyPrefix` is absolute (CAST_PROXY_PREFIX) for the
// Chromecast receiver, which has no page origin to resolve a relative URL
// against; direct in-browser playback uses a root-relative prefix instead so
// it keeps working under whatever host/tunnel is currently serving the page.
function rewriteHlsManifest(text: string, source: URL, proxyPrefix: string): string {
    const origin = source.origin;
    // Base directory for resolving relative URIs (path only — ignore the query).
    const dir = origin + source.pathname.replace(/[^/]*$/, "");

    const toAbsolute = (uri: string): string => {
        if (/^https?:\/\//i.test(uri)) return uri;
        if (uri.startsWith("/")) return origin + uri;
        return dir + uri;
    };
    const toProxy = (uri: string): string =>
        proxyPrefix + encodeURIComponent(toAbsolute(uri));

    return text
        .split("\n")
        .map((line) => {
            const trimmed = line.trim();
            if (!trimmed) return line;

            if (trimmed.startsWith("#")) {
                // Tag lines only need rewriting when they carry a URI="..."
                // (e.g. #EXT-X-KEY, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF).
                if (trimmed.includes('URI="')) {
                    return trimmed.replace(
                        /URI="([^"]+)"/g,
                        (_m, uri) => `URI="${toProxy(uri)}"`
                    );
                }
                return line;
            }

            // Bare line → a segment or variant playlist URL.
            return toProxy(trimmed);
        })
        .join("\n");
}

// Host and path only: the query string of a resolved stream URL is where its
// signed token lives.
/** First-byte budget for one upstream attempt, and how many attempts. The first
 *  is short because a player can give up well before its nominal 30s (a Cast
 *  device quit a segment after ~10s), so a stalled request has to be replaced
 *  early. Later ones are longer, so a merely slow upstream still gets served.
 *  All together (plus pauses) they stay under 30s and a dead one answers 504. */
const UPSTREAM_FIRST_TTFB_MS = 4_000;
const UPSTREAM_TTFB_MS = 8_000;
const UPSTREAM_ATTEMPTS = 3;
const UPSTREAM_RETRY_DELAY_MS = 300;
/** How many times a segment body that dies mid-transfer is resumed. */
const UPSTREAM_BODY_RESUMES = 3;

/** A stall or dropped connection worth one more try — not a refusal. */
function isTransientUpstreamError(err: unknown): boolean {
    if (err instanceof BlockedUrlError || err instanceof HostResolutionError) return false;
    if ((err as any)?.cause instanceof HostResolutionError) return false;
    if ((err as any)?.cause instanceof BlockedUrlError) return false;
    // AbortError (our TTFB timer), undici's "fetch failed"/"terminated"
    // TypeErrors, socket resets.
    return true;
}

/** `bytes=a-` / `bytes=a-b` (or no header: the whole body from 0). Null for
 *  suffix and multi-range requests, which aren't resumed. */
function parseSingleRange(header: string | undefined): { start: number; end?: number } | null {
    if (!header) return { start: 0 };
    const m = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
    if (!m) return null;
    return { start: Number(m[1]), ...(m[2] ? { end: Number(m[2]) } : {}) };
}

function contentRangeStart(response: { headers: { get(name: string): string | null } }): number | null {
    const m = /^bytes (\d+)-/.exec(response.headers.get("content-range") ?? "");
    return m ? Number(m[1]) : null;
}

/** Headers every upstream fetch of the proxy sends — see the comments in
 *  `/cast-proxy` for why each one is there. */
function upstreamHeadersFor(target: URL, refOverride: string): Record<string, string> {
    return {
        "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Referer": refOverride || target.origin + "/",
        ...(refOverride ? { Origin: new URL(refOverride).origin } : {}),
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "cross-site",
    };
}

// Child-playlist prefetch. A player opening an HLS master (libmpv in the app,
// hls.js, CAF) then opens every rendition playlist it names — video, each
// audio language, each subtitle language — and libmpv/ffmpeg does it one at a
// time before playing anything. A dozen sequential proxied fetches at ~0.35s
// upstream each was most of the time-to-first-frame. So when a master passes
// through, all its child playlists are fetched in parallel and parked here;
// the player's own requests for them then answer from memory.
//
// Each entry is handed out ONCE and expires fast, so a live playlist's next
// refresh still goes upstream — this only collapses the startup burst.
const PREFETCH_TTL_MS = 20_000;
const PREFETCH_MAX_CHILDREN = 40;
const PREFETCH_MAX_ENTRIES = 500;
type PrefetchedManifest = { text: string; servedFrom: URL };
const manifestPrefetch = new Map<string, { at: number; result: Promise<PrefetchedManifest | null> }>();

const prefetchKey = (url: URL, refOverride: string) => `${refOverride}|${url.href}`;

function takePrefetched(url: URL, refOverride: string): Promise<PrefetchedManifest | null> | null {
    const key = prefetchKey(url, refOverride);
    const entry = manifestPrefetch.get(key);
    if (!entry) return null;
    manifestPrefetch.delete(key);
    return Date.now() - entry.at < PREFETCH_TTL_MS ? entry.result : null;
}

/** The playlist URIs a master names (not segments, keys or I-frame lists). */
function childPlaylistUris(text: string, source: URL): URL[] {
    if (!text.includes("#EXT-X-STREAM-INF") && !text.includes("#EXT-X-MEDIA:")) return [];
    const out: URL[] = [];
    const lines = text.split("\n").map((l) => l.trim());
    const add = (uri: string) => {
        try {
            out.push(new URL(uri, source));
        } catch {
            /* unparseable — the player will fail on it the normal way */
        }
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith("#EXT-X-MEDIA:")) {
            const m = /URI="([^"]+)"/.exec(line);
            if (m) add(m[1]);
        } else if (line.startsWith("#EXT-X-STREAM-INF")) {
            const next = lines.slice(i + 1).find((l) => l && !l.startsWith("#"));
            if (next) add(next);
        }
    }
    return out.slice(0, PREFETCH_MAX_CHILDREN);
}

function prefetchChildPlaylists(master: string, servedFrom: URL, refOverride: string) {
    const now = Date.now();
    if (manifestPrefetch.size > PREFETCH_MAX_ENTRIES) {
        for (const [key, entry] of manifestPrefetch) {
            if (now - entry.at >= PREFETCH_TTL_MS) manifestPrefetch.delete(key);
        }
        if (manifestPrefetch.size > PREFETCH_MAX_ENTRIES) return;
    }
    for (const child of childPlaylistUris(master, servedFrom)) {
        const key = prefetchKey(child, refOverride);
        if (manifestPrefetch.has(key)) continue;
        const result = (async (): Promise<PrefetchedManifest | null> => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), UPSTREAM_TTFB_MS);
            try {
                const { response, url } = await safeFetch(child, {
                    signal: controller.signal,
                    headers: upstreamHeadersFor(child, refOverride),
                });
                if (!response.ok) {
                    await response.arrayBuffer().catch(() => {});
                    return null;
                }
                return { text: await response.text(), servedFrom: url };
            } catch {
                return null; // the player's own request takes the normal path
            } finally {
                clearTimeout(timer);
            }
        })();
        manifestPrefetch.set(key, { at: now, result });
    }
}

function logSafeUrl(url: URL): string {
    const path = url.pathname.length > 80 ? url.pathname.slice(0, 80) + "…" : url.pathname;
    return url.host + path;
}

function readPage(value: unknown) {
    if (typeof value !== "string") {
        return 1;
    }

    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function readContentType(value: unknown) {
    return value === "movie" ? "movie" : "episode";
}

function readProviderFromQuery(query: unknown) {
    if (!query || typeof query !== "object") {
        return "";
    }

    const provider = (query as { provider?: unknown }).provider;
    return typeof provider === "string" ? provider.trim() : "";
}

function readServerFromBody(body: unknown) {
    if (!body || typeof body !== "object") {
        return null;
    }

    const server = (body as { server?: unknown }).server;
    return server && typeof server === "object" ? server : null;
}

function readIntroDbParams(query: unknown): IntroLookupParams | null {
    if (!query || typeof query !== "object") return null;
    const q = query as Record<string, unknown>;

    const type = q.type === "movie" ? "movie" : q.type === "tv" ? "tv" : null;
    if (!type) return null;

    const tmdbIdNum = q.tmdbId ? Number(q.tmdbId) : NaN;
    const tmdbId = Number.isFinite(tmdbIdNum) && tmdbIdNum > 0 ? tmdbIdNum : undefined;
    const imdbId = typeof q.imdbId === "string" && q.imdbId.trim() ? q.imdbId.trim() : undefined;

    if (!tmdbId && !imdbId) return null;

    const durationMsNum = q.durationMs ? Number(q.durationMs) : NaN;
    const durationMs = Number.isFinite(durationMsNum) && durationMsNum > 0 ? durationMsNum : undefined;

    if (type === "tv") {
        const season = Number(q.season);
        const episode = Number(q.episode);
        if (!Number.isFinite(season) || !Number.isFinite(episode)) return null;
        return { type, tmdbId, imdbId, season, episode, durationMs };
    }

    return { type, tmdbId, imdbId, durationMs };
}

export function createContentRouter(
    platformHandler: WebPlatformHandler,
    db: Database,
    redis: Redis
) {
    const router = Router();
    const adultService = new AdultService(db, redis);
    const adultCatalogService = new AdultCatalogService(redis);
    const introDb = new IntroDbService(redis);

    const ADULT_DISABLED = { error: "Adult content disabled" };

    /**
     * The provider Core will actually dispatch to.
     *
     * No `?provider=` at all — what the home page sends until a source is
     * picked — is the server's own default.
     *
     * A name that is present but unrecognised is rejected, not defaulted. Both
     * clients validate their stored provider against `GET /api/providers` and
     * drop one the server no longer offers, so the only thing a fallback would
     * buy is silence: an app sending a provider's *display* name instead of its
     * slug would get the default catalogue back under the name it asked for,
     * and read it as "this source has nothing".
     */
    function resolveProviderName(requested: string) {
        if (!requested) return platformHandler.getDefaultProviderName();
        if (!platformHandler.getProviderByName(requested)) {
            throw new UnknownProviderError(requested);
        }
        return requested;
    }

    /**
     * Resolves the 18+ gates for one request, once.
     *
     * `allowed` means "nothing this source serves can be hidden from this
     * user" — every gate it declares is open — and is only a fast path around
     * the per-item walk. A source declaring two gates with one of them open is
     * not `allowed`: its titles behind the closed one still have to be
     * filtered, which is why the per-item check keys off the item's own gate
     * rather than this flag.
     *
     * `ctx` is a thunk because building it fetches the denylist, which on a
     * cold cache is a crawl of the upstream site — worth avoiding entirely on
     * the common `allowed` path.
     */
    async function gate(req: Request) {
        return gateFor(req, resolveProviderName(readProviderFromQuery(req.query)));
    }

    /** `gate()` for a provider already chosen — the backup serving a blocked source's title. */
    async function gateFor(req: Request, provider: string) {
        const openGates = await adultService.openGates(req.user?.sub);
        const familyGates = platformHandler.adultGatesFor(provider);

        return {
            provider,
            allowed: allGatesOpen(familyGates, openGates),
            ctx: async (): Promise<AdultContext> => ({
                familyGates,
                openGates,
                denylist: await adultCatalogService.getDenylist(
                    provider,
                    platformHandler.getProviderByName(provider)
                ),
            }),
        };
    }

    /**
     * The 18+ gate for a playable id — an episode or a movie on its way to
     * being watched.
     *
     * The listing routes can check the flag on the item they already hold;
     * these two only ever receive an id one level below the title, so the
     * check has to walk back up to it (`showIdForPlayableId`, a parse rather
     * than a lookup) and read the flag off the show — cached, so this costs a
     * Redis hit on the common path.
     *
     * Filtering `/home` and `/search` only ever hid gated titles from
     * discovery; resolution is where one actually becomes viewable, and it
     * asked nothing. An id obtained while the preference was on, shared out of
     * band, or simply kept from an earlier session played for anyone.
     *
     * A provider that can't map the id leaves the gate open, exactly as before.
     */
    async function playableBlockedGate(
        provider: string,
        playableId: string,
        ctx: () => Promise<AdultContext>
    ): Promise<string | null> {
        const showId = platformHandler.showIdForPlayableId(provider, playableId);
        if (!showId) return null;

        const show = await platformHandler.getShowDetails(provider, showId);
        return blockedGate(show, await ctx());
    }

    /** The 403 body, naming the preference that would unlock this title. */
    function adultDisabled(gate: string) {
        return { ...ADULT_DISABLED, preference: adultKeyFor(gate) };
    }

    router.get("/home", async (req, res, next) => {
        try {
            const { provider, allowed, ctx } = await gate(req);

            const data = await platformHandler.getHome(provider);

            res.json({
                data: allowed
                    ? data
                    : filterCategories(data as any[], await ctx()),
            });
        } catch (err) {
            next(err);
        }
    });

    router.get("/search", async (req, res, next) => {
        try {
            const query = typeof req.query.query === "string" ? req.query.query.trim() : "";

            if (!query) {
                return res.status(400).json({
                    error: "Missing query"
                });
            }

            const { provider, allowed, ctx } = await gate(req);

            const page = readPage(req.query.page);
            const data = await platformHandler.search(provider, query, page);

            let items = data as any[];
            if (!allowed) items = filterItems(items, await ctx());

            res.json({ query, page, data: items });
        } catch (err) {
            next(err);
        }
    });

    router.get("/genres", async (req, res, next) => {
        try {
            const { provider } = await gate(req);

            // Not every provider's upstream site has a genre filter. That's an
            // empty catalogue the client can hide the genre UI on, not an
            // error — the search page asks for this on every provider.
            if (!platformHandler.supportsGenres(provider)) {
                return res.json({ provider, supported: false, data: [] });
            }

            const data = await platformHandler.getGenres(provider);

            res.json({
                provider,
                supported: true,
                data,
            });
        } catch (err) {
            next(err);
        }
    });

    // Browse the titles inside one genre. Paged the same way search is, so the
    // client can keep loading more from a single genre.
    router.get("/genres/:genreId", async (req, res, next) => {
        try {
            const { provider, allowed, ctx } = await gate(req);

            if (!platformHandler.supportsGenres(provider)) {
                return res.status(400).json({
                    error: `Provider "${provider}" does not support genre browsing`,
                });
            }

            const { genreId } = req.params;
            const page = readPage(req.query.page);
            const genre = (await platformHandler.getGenre(provider, genreId, page)) as any;

            const shows = Array.isArray(genre?.shows) ? genre.shows : [];

            res.json({
                provider,
                page,
                data: {
                    ...genre,
                    shows: allowed ? shows : filterItems(shows, await ctx()),
                },
            });
        } catch (err) {
            next(err);
        }
    });

    router.get("/shows/:showId", async (req, res, next) => {
        try {
            const { provider, allowed, ctx } = await gate(req);

            const { showId } = req.params;

            // A blocked source with a backup: serve the same title from the
            // backup, found by name. The payload carries the *backup's* ids and
            // provider, so seasons, episodes, servers and playback keep working
            // under it; `fallback` names what was asked for, so a client can
            // keep library actions on the row the user actually saved. The 18+
            // gate is the backup's, not the blocked source's.
            if (platformHandler.fallback.backupFor(provider)) {
                const resolved = await platformHandler.fallback.resolveShow(provider, showId);
                if (!resolved) {
                    return res.status(404).json({
                        error: "No match for this title on the backup provider",
                        code: "NO_BACKUP_MATCH",
                    });
                }
                const backupGate = await gateFor(req, resolved.provider);
                const gated = backupGate.allowed
                    ? null
                    : blockedGate(resolved.show, await backupGate.ctx());
                if (gated) {
                    return res.status(403).json(adultDisabled(gated));
                }
                return res.json({
                    data: {
                        ...resolved.show,
                        provider: resolved.provider,
                        fallback: {
                            fromProvider: resolved.from.provider,
                            fromShowId: resolved.from.showId,
                        },
                    },
                });
            }

            const data = await platformHandler.getShowDetails(provider, showId);

            const gated = allowed ? null : blockedGate(data, await ctx());
            if (gated) {
                return res.status(403).json(adultDisabled(gated));
            }

            res.json({ data });
        } catch (err) {
            next(err);
        }
    });

    router.get("/seasons/:seasonId/episodes", async (req, res, next) => {
        try {
            const { provider } = await gate(req);

            const { seasonId } = req.params;
            const data = await platformHandler.getEpisodes(provider, seasonId);
            res.json({ data });
        } catch (err) {
            next(err);
        }
    });

    router.get("/episodes/:episodeId/servers", async (req, res, next) => {
        try {
            const { provider, allowed, ctx } = await gate(req);

            const { episodeId } = req.params;

            const gated = allowed
                ? null
                : await playableBlockedGate(provider, episodeId, ctx);
            if (gated) {
                return res.status(403).json(adultDisabled(gated));
            }

            const contentType = readContentType(req.query.contentType);
            const data = await platformHandler.getServers(provider, episodeId, contentType);

            res.json({
                data
            });
        } catch (err) {
            next(err);
        }
    });

    // Pure third-party metadata lookup — never dispatches through Core, so no
    // gate()/adult-content check applies. `provider`/`showId` in the query are
    // only a cache-key namespace for the title-match memoization inside
    // IntroDbService, not a provider dispatch target.
    router.get("/intro-segments", async (req, res, next) => {
        try {
            const params = readIntroDbParams(req.query);
            if (!params) {
                return res.status(400).json({ error: "Missing or invalid id/title params" });
            }

            const data = await introDb.lookup(params);
            res.json({ data });
        } catch (err) {
            next(err);
        }
    });

    router.post("/episodes/:episodeId/video", async (req, res, next) => {
        try {
            const server = readServerFromBody(req.body);

            if (!server) {
                return res.status(400).json({
                    error: "Missing server"
                });
            }

            const { provider, allowed, ctx } = await gate(req);
            const { episodeId } = req.params;
            const contentType = readContentType(req.query.contentType);

            const gated = allowed
                ? null
                : await playableBlockedGate(provider, episodeId, ctx);
            if (gated) {
                return res.status(403).json(adultDisabled(gated));
            }

            // The posted `server` has to be one this episode actually offers.
            //
            // Nothing downstream reads `:episodeId` — `resolveVideo` is handed
            // the body and nothing else — so without this the id in the path
            // and the thing that gets resolved are unrelated, and every check
            // made against the path id guards a value the request never uses.
            // The gate above is the one that matters: it would otherwise clear
            // a harmless episode while the body named a file from a title it
            // had just refused.
            //
            // Matching on `src` rather than the whole object: that is the field
            // providers resolve from, and a client is free to relabel the rest.
            // Both clients and the Cast receiver POST an entry taken verbatim
            // from `GET /episodes/:id/servers` for this same id, so this asks
            // nothing new of them.
            const listed = await platformHandler.getServers(
                provider,
                episodeId,
                contentType
            );
            const offered: { src?: unknown }[] = Array.isArray(listed) ? listed : [];
            const src = typeof (server as { src?: unknown }).src === "string"
                ? ((server as { src: string }).src).trim()
                : "";

            if (!src || !offered.some((entry) => entry?.src === src)) {
                return res.status(400).json({ error: "Unknown server for this episode" });
            }

            try {
                await assertObjectFetchable(server);
            } catch (err) {
                if (err instanceof BlockedUrlError) {
                    // Deliberately vague: the reason names what the host
                    // resolved to, which is exactly the answer the request was
                    // fishing for.
                    return res.status(400).json({ error: "Unsupported server URL" });
                }
                if (err instanceof HostResolutionError) {
                    return res.status(502).json({ error: "Could not reach the stream host" });
                }
                throw err;
            }

            // `fresh=1` bypasses the cached resolve — the client sends it
            // after a playback failure, so a retry doesn't just hand back
            // the same broken cached URL for the rest of the TTL window.
            const fresh = req.query.fresh === "1";
            const data = await platformHandler.resolveVideo(provider, server, fresh);

            res.json({
                data
            });
        } catch (err) {
            next(err);
        }
    });

    router.get("/cast-proxy", async (req, res, next) => {
        const rawUrl = typeof req.query.url === "string" ? req.query.url : "";
        if (!rawUrl) return res.status(400).send("Missing url");

        // This endpoint fetches an arbitrary caller-supplied URL and relays the
        // body back, so it is only a stream proxy and not a request-forgery
        // proxy because of this check: http(s) only, and no address the
        // container can reach but the internet cannot (cloud metadata,
        // localhost, the compose network). `safeFetch` below re-checks after
        // every redirect — a permitted host that 302s to 169.254.169.254 would
        // otherwise sail past this one.
        let target: URL;
        try {
            target = parseHttpUrl(rawUrl);
        } catch {
            return res.status(400).send("Invalid url");
        }

        // Direct (non-cast) playback has no fixed public domain — the same
        // install is reachable through any tunnel/host — so child URIs are
        // rewritten *relative to this manifest's own URL* and resolve against
        // whatever origin and path actually served it. The Chromecast receiver
        // has no page origin to resolve against, so it keeps the fixed
        // absolute base instead.
        //
        // Relative, NOT root-relative ("/api/cast-proxy?..."): on a
        // path-prefixed install (APP_URL = https://host/streamio) a leading
        // slash drops the prefix, so every child resolves to
        // https://host/api/cast-proxy?... and 404s while the master manifest
        // loads fine. This manifest is always served from ".../api/cast-proxy",
        // so a bare "cast-proxy?..." re-resolves correctly under both
        // "https://host/streamio/api/" and a bare "https://tunnel/api/".
        //
        // The "direct=1" flag must be threaded through so a multi-level
        // manifest (master → variant playlist → segments) keeps resolving
        // this way at every level, not just the first.
        // Some CDNs check the Referer against the *player* host and refuse the
        // default below (their own origin). The resolver already knows the
        // right value and puts it in the payload's `headers`, so the client
        // can pass it here; it is threaded into the child prefix for the same
        // reason `direct` is, or a master manifest would load and every
        // segment 403.
        const refOverride =
            typeof req.query.ref === "string" && /^https?:\/\//i.test(req.query.ref)
                ? req.query.ref
                : "";

        const refParam = refOverride
            ? `ref=${encodeURIComponent(refOverride)}&`
            : "";

        const childProxyPrefix =
            req.query.direct === "1"
                ? `cast-proxy?direct=1&${refParam}url=`
                : `${CAST_PUBLIC_BASE}/api/cast-proxy?${refParam}url=`;

        // Flaky CDN edges are the common failure here, and they fail in two
        // ways: a connection that never answers, and a body that dies part
        // way through ("terminated"). Both used to reach the player as-is, and
        // the Cast receiver gives up on a segment after a handful of those
        // (error 301) — even though a fresh connection to the same edge
        // usually works at once. So the proxy retries upstream itself:
        //
        // - Time-to-first-byte is bounded *per attempt* (UPSTREAM_TTFB_MS), and
        //   a stalled or 5xx attempt is retried on a new request. Only the
        //   first byte is bounded, never the body: a large fragment arriving
        //   over a slow tunnel is transferring fine and must not be cut off.
        //   All attempts together stay under the client's own TTFB budget
        //   (`fragLoadPolicy` in public/scripts/watch.js, 30s), so a truly
        //   dead upstream still surfaces as an explicit 504 it can retry from.
        // - A segment body that dies mid-transfer is resumed with a Range
        //   request from the first byte not yet sent, and spliced onto the
        //   same response — the player sees one slightly slower download
        //   instead of a truncated one.
        //
        // The client hanging up (seek, next episode, its own retry) aborts
        // whichever attempt is in flight and stops all of this.
        let clientGone = false;
        let inFlight: AbortController | null = null;
        res.on("close", () => {
            clientGone = true;
            inFlight?.abort();
        });

        // Referer defaults to the media host's own origin; `ref` overrides it
        // (and adds Origin). The three sec-fetch-* headers are there because
        // some CDNs 403 anything that doesn't look like a cross-origin XHR
        // from a player page, and want all three of them — any two still
        // fail. A real browser always sends them, so their *absence* is the
        // anomaly and no upstream can be broken by having them.
        const upstreamHeaders = upstreamHeadersFor(target, refOverride);

        /** One request, headers only; the timer is cleared once they arrive. */
        const fetchOnce = async (range: string | undefined, ttfbMs: number) => {
            const controller = new AbortController();
            inFlight = controller;
            const timer = setTimeout(() => controller.abort(), ttfbMs);
            try {
                return await safeFetch(target, {
                    signal: controller.signal,
                    headers: { ...upstreamHeaders, ...(range ? { Range: range } : {}) },
                });
            } finally {
                clearTimeout(timer);
            }
        };

        /**
         * `fetchOnce`, retried while the failure looks transient: a stall, a
         * dropped connection, a 5xx. A 4xx is the upstream's answer and is
         * returned as-is; a blocked or unresolvable URL throws straight out.
         */
        const fetchWithRetry = async (range: string | undefined) => {
            for (let attempt = 1; ; attempt++) {
                if (clientGone) throw Object.assign(new Error("client gone"), { name: "AbortError" });
                const last = attempt >= UPSTREAM_ATTEMPTS;
                try {
                    const result = await fetchOnce(range, attempt === 1 ? UPSTREAM_FIRST_TTFB_MS : UPSTREAM_TTFB_MS);
                    if (result.response.status < 500 || last) return result;
                    recordCastProxyRetry("upstream-5xx");
                    console.warn("[CAST-PROXY] upstream", result.response.status, "retrying", logSafeUrl(result.url));
                    await result.response.arrayBuffer().catch(() => {});
                } catch (err) {
                    if (clientGone || last || !isTransientUpstreamError(err)) throw err;
                    recordCastProxyRetry((err as any)?.name === "AbortError" ? "timeout" : "failed");
                    console.warn(
                        "[CAST-PROXY] upstream",
                        (err as any)?.name === "AbortError" ? "timeout" : "failed",
                        `(attempt ${attempt}), retrying`,
                        logSafeUrl(target),
                    );
                }
                await new Promise((r) => setTimeout(r, UPSTREAM_RETRY_DELAY_MS));
            }
        };

        // A child playlist fetched ahead by its master (see manifestPrefetch).
        const prefetched = req.headers.range ? null : takePrefetched(target, refOverride);
        if (prefetched) {
            const hit = await prefetched;
            if (hit && !clientGone) {
                res.set("Access-Control-Allow-Origin", "*");
                res.set("Access-Control-Allow-Headers", "*");
                res.set("Content-Type", "application/vnd.apple.mpegurl");
                return res.send(rewriteHlsManifest(hit.text, hit.servedFrom, childProxyPrefix));
            }
            if (clientGone) return;
        }

        try {
            // Forward Range so the Chromecast can seek inside media segments.
            const range = req.headers.range;
            let { response: upstream, url: servedFrom } = await fetchWithRetry(range);

            res.set("Access-Control-Allow-Origin", "*");
            res.set("Access-Control-Allow-Headers", "*");

            // 206 Partial Content is a success for ranged segment requests.
            if (!upstream.ok && upstream.status !== 206) {
                console.warn("[CAST-PROXY] upstream", upstream.status, logSafeUrl(servedFrom));
                return res.status(upstream.status).send("Upstream error");
            }

            // Relative URIs inside a manifest resolve against the URL that
            // actually *served* it, not the one we asked for — the two differ
            // whenever the upstream redirects. A source whose playlist entries
            // are redirectors into some other host's stitcher is the case that
            // breaks: resolving a relative child ("1539795/playlist.m3u8?…")
            // against the redirector rather than against what answered gives a
            // master manifest that loads perfectly and every child 404ing.
            // `servedFrom` is the last hop safeFetch actually fetched — with
            // redirects chased by hand, `upstream.url` is only ever the URL of
            // the request that produced this response's *headers*, so it can't
            // stand in here.
            const contentType = upstream.headers.get("content-type") ?? "";
            const isManifest =
                contentType.includes("mpegurl") ||
                servedFrom.pathname.endsWith(".m3u8") ||
                target.pathname.endsWith(".m3u8") ||
                servedFrom.search.includes("type=audio") ||      // e.g. an audio-only rendition playlist
                servedFrom.search.includes("type=video") ||      // e.g. a video-only rendition playlist
                servedFrom.search.includes("type=subtitle");     // e.g. a subtitle rendition playlist

            if (isManifest) {
                // Nothing has been sent yet, so a body that dies here is
                // simply fetched again.
                let text: string | null = null;
                for (let attempt = 1; text === null; attempt++) {
                    try {
                        text = await upstream.text();
                    } catch (err) {
                        if (clientGone || attempt >= UPSTREAM_ATTEMPTS) throw err;
                        recordCastProxyRetry("manifest");
                        console.warn("[CAST-PROXY] manifest body failed, retrying", logSafeUrl(target));
                        ({ response: upstream, url: servedFrom } = await fetchWithRetry(range));
                        if (!upstream.ok) {
                            return res.status(upstream.status).send("Upstream error");
                        }
                    }
                }
                prefetchChildPlaylists(text, servedFrom, refOverride);
                res.set("Content-Type", "application/vnd.apple.mpegurl");
                return res.send(rewriteHlsManifest(text, servedFrom, childProxyPrefix));
            }

            // Binary passthrough (media segments, AES keys, VTT, ...). Mirror
            // the upstream status and range-related headers so seeking works.
            for (const header of [
                "content-type",
                "content-length",
                "content-range",
                "accept-ranges",
            ]) {
                const value = upstream.headers.get(header);
                if (value) res.set(header, value);
            }
            // Sideloaded subtitle tracks: CAF refuses a text track that isn't
            // served as text/vtt, and upstreams routinely send octet-stream (or
            // nothing at all) for .vtt files.
            const upstreamType = upstream.headers.get("content-type") ?? "";
            if (
                target.pathname.toLowerCase().endsWith(".vtt") &&
                (!upstreamType || upstreamType.includes("octet-stream"))
            ) {
                res.set("Content-Type", "text/vtt; charset=utf-8");
            } else if (!upstreamType) {
                res.set("Content-Type", "application/octet-stream");
            }

            res.status(upstream.status);

            // Stream segments/keys/subtitles through as they arrive instead
            // of buffering the whole body in memory first — buffering here
            // added a full upstream-download's worth of latency to every
            // fragment, which is enough to starve hls.js's buffer under
            // normal playback (it never gets ahead of real-time).
            if (!upstream.body) {
                return res.end();
            }

            // Where the bytes we are relaying start, so a resume can ask for
            // "from here on". Only a plain single range (or none) can be
            // resumed; anything fancier is relayed once, as before.
            const requested = parseSingleRange(range);
            let sent = 0;
            let body = upstream.body;
            let skip = 0;
            for (let resumes = 0; ; resumes++) {
                try {
                    for await (const chunk of Readable.fromWeb(body as any)) {
                        let buf = chunk as Buffer;
                        // An upstream that ignored our Range and answered 200
                        // starts from byte 0 again; drop what was already sent.
                        if (skip > 0) {
                            const drop = Math.min(skip, buf.length);
                            skip -= drop;
                            buf = buf.subarray(drop);
                            if (!buf.length) continue;
                        }
                        sent += buf.length;
                        if (!res.write(buf)) {
                            // "close" too: a client gone mid-wait never drains.
                            await new Promise<void>((resolve) => {
                                const done = () => {
                                    res.off("drain", done);
                                    res.off("close", done);
                                    resolve();
                                };
                                res.on("drain", done);
                                res.on("close", done);
                            });
                            if (clientGone) return;
                        }
                    }
                    return res.end();
                } catch (err) {
                    if (clientGone) return;
                    if (!requested || resumes >= UPSTREAM_BODY_RESUMES) throw err;
                    console.warn(
                        "[CAST-PROXY] body failed at",
                        sent,
                        "bytes, resuming",
                        logSafeUrl(target),
                        String((err as any)?.message ?? err),
                    );
                    const from = requested.start + sent;
                    const resumeRange = `bytes=${from}-${requested.end ?? ""}`;
                    const resumed = (await fetchWithRetry(resumeRange)).response;
                    if (resumed.status === 206 && contentRangeStart(resumed) === from && resumed.body) {
                        body = resumed.body;
                        skip = 0;
                    } else if (resumed.status === 200 && !range && resumed.body) {
                        body = resumed.body;
                        skip = sent;
                    } else {
                        await resumed.arrayBuffer().catch(() => {});
                        throw err;
                    }
                }
            }
        } catch (err) {
            if ((err as any)?.name === "AbortError") {
                // The same abort fires when the client hangs up (res "close"),
                // which is routine — only a timeout with the client still
                // waiting is worth a line.
                if (!clientGone && !res.headersSent) {
                    console.warn("[CAST-PROXY] upstream timeout, giving up", logSafeUrl(target));
                    res.status(504).send("Upstream timeout");
                }
                return;
            }
            // A redirect into a private address, or a URL that was fine on the
            // way in and resolved somewhere it shouldn't. Never a 5xx: nothing
            // is wrong with this server.
            if (err instanceof BlockedUrlError) {
                console.warn("[CAST-PROXY] blocked", logSafeUrl(target), String(err.message));
                if (!res.headersSent) res.status(400).send("Blocked url");
                return;
            }
            // The resolver failed even after retrying. Unlike a block this is
            // transient, so it must look transient to the player: a 4xx is a
            // final answer for a segment (the Cast receiver gives up with
            // error 301), a 502 is one it retries.
            const resolution =
                err instanceof HostResolutionError ? err
                : (err as any)?.cause instanceof HostResolutionError ? (err as any).cause
                : null;
            if (resolution) {
                console.warn("[CAST-PROXY] dns", logSafeUrl(target), String(resolution.message));
                if (!res.headersSent) res.status(502).send("Upstream unresolvable");
                return;
            }
            if (clientGone) return;
            if (res.headersSent) {
                // Mid-body and out of resumes. Destroying the socket makes the
                // player see a network error it retries, rather than a short
                // body it would take for a complete (corrupt) segment.
                console.warn("[CAST-PROXY] body failed", logSafeUrl(target), String((err as any)?.message ?? err));
                res.destroy();
                return;
            }
            if (isTransientUpstreamError(err)) {
                console.warn("[CAST-PROXY] upstream failed", logSafeUrl(target), String((err as any)?.message ?? err));
                res.status(502).send("Upstream error");
                return;
            }
            next(err);
        }
    });

    router.get("/cast-config", (req, res) => {
        res.json({
            castProxyBase: CAST_PROXY_PREFIX,
            castReceiverAppId: CAST_RECEIVER_APP_ID
        });
    });

    router.get("/cast-log", (req, res) => {
        res.set({
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, OPTIONS"
        });

        const { ts, msg } = req.query ?? {};

        console.log("[CAST-RECEIVER]", {
            ts,
            msg: typeof msg === "string" ? decodeURIComponent(msg) : ""
        });

        res.sendStatus(204);
    });
    
    return router;
}