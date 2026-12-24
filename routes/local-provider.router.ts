// local-provider.router.ts
//
// Admin-only management API behind the "local" provider (core/providers/LocalProvider.ts):
// create a movie/show, optionally auto-filled from a TMDB id, upload a video
// file per movie/episode, and track it through ffmpeg transcoding. Every id
// this router accepts is a raw `local_*` table row id — not the
// `local-movie-<id>`/`local-tv-<id>#s<n>e<m>` wire scheme `LocalProvider`
// builds for the public content routes. The two are deliberately different
// namespaces: this API is never reached by anything but the admin page.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import express, { Router, type Request, type Response } from "express";
import type { Database } from "../database/db.js";
import { requireAuth, createRequireAdmin } from "../auth/middleware.js";
import { adminLimiter } from "../auth/rateLimit.js";
import type { Redis } from "../database/redis.js";
import type { WebPlatformHandler } from "../PlatformHandler.js";
import { LOCAL_PROVIDER_SLUG } from "../core/providers/LocalProvider.js";
import { AuditService, auditMutations } from "../services/audit.service.js";
import type { TranscodeService } from "../services/transcode.service.js";
import {
  mediaDiskUsage,
  mediaVolumeSpace,
  originalDirFor,
  removeMediaFiles,
} from "../services/local-media-storage.js";
import {
  fetchTmdbMovieSnapshot,
  fetchTmdbTvSnapshot,
  fetchTmdbSeasonSnapshot,
} from "../services/tmdb-import.service.js";

// This is a filename sanity check, not a codec check — ffmpeg decides what
// it can actually decode (see transcode.service.ts), so the goal here is
// only to reject obviously-not-a-video uploads before they hit disk. Kept
// broad on purpose: an admin's mkv rip is at least as likely as an mp4, and
// this list covers the containers ffmpeg's Alpine build (Dockerfile) reads
// day to day, whatever video/audio codec is actually packed inside them.
const VIDEO_EXTENSION_RE =
  /\.(mp4|m4v|mkv|webm|mov|avi|wmv|flv|f4v|ts|m2ts|mts|mpg|mpeg|m2v|3gp|3g2|ogv|vob|asf|rm|rmvb|divx)$/i;
// Generous — this uploads whole movies/episodes, not thumbnails.
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024 * 1024;

/**
 * Uploads arrive in chunks rather than as one multipart POST, because a
 * self-hosted install is often reached through a Cloudflare Tunnel or similar
 * proxy, and Cloudflare resets any request whose body exceeds ~100MB
 * (`net::ERR_CONNECTION_RESET` at the browser, nothing at all in the app's
 * logs — the request never arrives). A movie is never going to fit. 8MB
 * leaves a wide margin under that cap, keeps each request short enough not
 * to bump into proxy read timeouts, and makes a dropped chunk cost 8MB of
 * re-upload instead of the whole file.
 */
const CHUNK_SIZE = 8 * 1024 * 1024;
/** An upload nobody has touched for this long is abandoned; its partial file
 *  is swept so a closed browser tab doesn't strand gigabytes on disk. */
const UPLOAD_SESSION_TTL_MS = 6 * 60 * 60 * 1000;

interface UploadSession {
  fileId: string;
  filename: string;
  size: number;
  received: number;
  targetKind: "movie" | "episode";
  targetId: string;
  destPath: string;
  touchedAt: number;
}

/** Sidecar subtitle uploads are tiny text files; this is a sanity cap, not a
 *  quota. */
const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;
const SUBTITLE_EXTENSIONS = new Set([".srt", ".vtt", ".ass", ".ssa"]);

/**
 * Subtitle files from older releases are very often Windows-1252/Latin-1, not
 * UTF-8, and ffmpeg assumes UTF-8: an Italian "perché" comes out as "perch".
 * A buffer that is valid UTF-8 is used as it is (minus a BOM); anything else is
 * decoded as windows-1252, which covers the Western-European files that make
 * up nearly all of the others.
 */
function toUtf8(buf: Buffer): Buffer {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return Buffer.from(text.replace(/^\uFEFF/, ""), "utf8");
  } catch {
    return Buffer.from(new TextDecoder("windows-1252").decode(buf), "utf8");
  }
}

/** A request's `ids`: 1–200 non-empty strings, or null. Bounded so a bulk
 *  action can't be turned into an unbounded loop of queries. */
function idList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200) return null;
  if (!value.every((v) => typeof v === "string" && v.length > 0 && v.length < 64)) return null;
  return [...new Set(value as string[])];
}

function param(value: unknown): string {
  return Array.isArray(value) ? String(value[0]) : String(value ?? "");
}

/** The single file written for `fileId` — used by the retry endpoint, since
 *  nothing else remembers the exact name. Absent once a successful transcode
 *  has cleaned the original up (see transcode.service.ts). */
async function findOriginalPath(fileId: string): Promise<string | null> {
  const dir = originalDirFor(fileId);
  try {
    const entries = await fs.promises.readdir(dir);
    return entries.length ? path.join(dir, entries[0]) : null;
  } catch {
    return null;
  }
}

export function createLocalProviderRouter(
  db: Database,
  redis: Redis,
  transcodeService: TranscodeService,
  platformHandler: WebPlatformHandler,
): Router {
  const router = Router();

  // Server-wide admin-only management, same gate as settings.router.ts.
  // The limiter comes first: the admin check reads the database.
  router.use(adminLimiter(redis), requireAuth, createRequireAdmin(db));
  // Upload plumbing (opening a session, every 8MB chunk, cancelling) is noise;
  // the decision that matters is the "complete" that puts a file in the library.
  router.use(auditMutations(new AuditService(db), "library", /^\/uploads(\/:id\/chunk)?$|^\/uploads\/:id$/));

  // Every `:id`/`:subId` here is a uuid column; a malformed one is a 404, not
  // a database error surfacing as a 500.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  for (const name of ["id", "subId"]) {
    router.param(name, (_req, res, next, value) => {
      if (UUID_RE.test(String(value))) next();
      else res.status(404).json({ error: "Not found." });
    });
  }

  // In memory, like the transcode queue it feeds: a session only spans one
  // admin's upload, and a restart mid-upload loses the browser's side of it
  // anyway. The sweep below is what stops an abandoned one lingering on disk.
  const uploads = new Map<string, UploadSession>();

  const sweeper = setInterval(() => {
    const cutoff = Date.now() - UPLOAD_SESSION_TTL_MS;
    for (const [id, session] of uploads) {
      if (session.touchedAt < cutoff) {
        uploads.delete(id);
        void removeMediaFiles(session.fileId);
      }
    }
  }, 30 * 60 * 1000);
  sweeper.unref();

  // ── Titles ───────────────────────────────────────────────────

  /**
   * The grid's data. A movie's state is its own file's status; a show has no
   * file of its own, so the lateral rolls its episodes up into counts — that
   * is what lets a show card say "3/12 ready" instead of nothing at all.
   */
  router.get("/titles", async (_req: Request, res: Response) => {
    const rows = await db.all(
      `SELECT t.*,
              f.status AS file_status,
              f.error  AS file_error,
              ep.total   AS episode_count,
              ep.ready   AS episode_ready,
              ep.working AS episode_working,
              ep.failed  AS episode_failed
         FROM local_titles t
         LEFT JOIN local_media_files f ON f.id = t.file_id
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS total,
                  COUNT(*) FILTER (WHERE mf.status = 'ready')::int AS ready,
                  COUNT(*) FILTER (WHERE mf.status IN ('pending','transcoding'))::int AS working,
                  COUNT(*) FILTER (WHERE mf.status = 'failed')::int AS failed
             FROM local_episodes e
             JOIN local_seasons s ON s.id = e.season_id
             LEFT JOIN local_media_files mf ON mf.id = e.file_id
            WHERE s.title_id = t.id
         ) ep ON t.media_type = 'tv'
        ORDER BY t.created_at DESC`,
    );
    res.json(rows);
  });

  router.get("/titles/:id", async (req: Request, res: Response) => {
    const id = param(req.params.id);
    const title = await db.one(
      `SELECT t.*, f.status AS file_status, f.error AS file_error
         FROM local_titles t
         LEFT JOIN local_media_files f ON f.id = t.file_id
        WHERE t.id = $1`,
      [id],
    );
    if (!title) {
      res.status(404).json({ error: "Title not found." });
      return;
    }

    if (title.media_type === "tv") {
      const seasons = await db.all(
        `SELECT * FROM local_seasons WHERE title_id = $1 ORDER BY number ASC`,
        [id],
      );
      for (const season of seasons) {
        season.episodes = await db.all(
          `SELECT e.*, f.status AS file_status, f.error AS file_error
             FROM local_episodes e
             LEFT JOIN local_media_files f ON f.id = e.file_id
            WHERE e.season_id = $1
            ORDER BY e.number ASC`,
          [season.id],
        );
      }
      title.seasons = seasons;
    }

    res.json(title);
  });

  /**
   * Body: `{ mediaType: "movie"|"tv", title?, tmdbId? }`. With `tmdbId`, the
   * title/overview/poster/etc. are snapshotted from TMDB *once*, at creation
   * — not re-fetched live on every read (see tmdb-import.service.ts) — and
   * for a `tv` show every season/episode is pre-created too, so the admin
   * only has to upload a file against each one rather than typing episode
   * metadata by hand.
   */
  router.post("/titles", async (req: Request, res: Response) => {
    const mediaType = req.body?.mediaType === "tv" ? "tv" : req.body?.mediaType === "movie" ? "movie" : null;
    if (!mediaType) {
      res.status(400).json({ error: "mediaType must be 'movie' or 'tv'." });
      return;
    }

    const tmdbIdRaw = req.body?.tmdbId;
    const tmdbId = tmdbIdRaw ? Number(tmdbIdRaw) : null;
    if (tmdbIdRaw && !(Number.isFinite(tmdbId) && tmdbId! > 0)) {
      res.status(400).json({ error: "tmdbId must be a positive number." });
      return;
    }

    let snapshot: Awaited<ReturnType<typeof fetchTmdbMovieSnapshot>> | Awaited<ReturnType<typeof fetchTmdbTvSnapshot>> | null = null;
    if (tmdbId) {
      try {
        snapshot = mediaType === "movie"
          ? await fetchTmdbMovieSnapshot(tmdbId)
          : await fetchTmdbTvSnapshot(tmdbId);
      } catch (err: any) {
        res.status(400).json({ error: err?.message || "TMDB lookup failed." });
        return;
      }
    }

    const title = snapshot?.title || (typeof req.body?.title === "string" ? req.body.title.trim() : "");
    if (!title) {
      res.status(400).json({ error: "title is required (or provide a valid tmdbId)." });
      return;
    }

    const row = await db.one(
      `INSERT INTO local_titles
         (media_type, title, overview, poster, banner, released, runtime, genres, imdb_id, tmdb_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        mediaType,
        title,
        snapshot?.overview ?? null,
        snapshot?.poster ?? null,
        snapshot?.banner ?? null,
        snapshot?.released ?? null,
        mediaType === "movie" ? (snapshot as any)?.runtime ?? null : null,
        JSON.stringify(snapshot?.genres ?? []),
        snapshot?.imdbId ?? null,
        tmdbId,
        req.user!.email,
      ],
    );

    if (mediaType === "tv" && snapshot && "seasonNumbers" in snapshot) {
      for (const seasonNumber of snapshot.seasonNumbers) {
        try {
          const seasonData = await fetchTmdbSeasonSnapshot(tmdbId!, seasonNumber);
          const seasonRow = await db.one(
            `INSERT INTO local_seasons (title_id, number, name, poster) VALUES ($1,$2,$3,$4) RETURNING id`,
            [row.id, seasonNumber, seasonData.name, seasonData.poster],
          );
          for (const ep of seasonData.episodes) {
            await db.query(
              `INSERT INTO local_episodes (season_id, number, title, overview, poster, released)
               VALUES ($1,$2,$3,$4,$5,$6)`,
              [seasonRow.id, ep.number, ep.title, ep.overview, ep.poster, ep.released],
            );
          }
        } catch (err) {
          // One bad season (TMDB hiccup, an empty season) must not sink the
          // whole import — the admin still gets a title back and can add
          // that season manually.
          console.error(`local-provider: failed importing season ${seasonNumber} for tmdb ${tmdbId}:`, err);
        }
      }
    }

    res.status(201).json(row);
  });

  router.delete("/titles/:id", async (req: Request, res: Response) => {
    const id = param(req.params.id);
    const title = await db.one<{ id: string; media_type: string; file_id: string | null }>(
      `SELECT id, media_type, file_id FROM local_titles WHERE id = $1`,
      [id],
    );
    if (!title) {
      res.status(404).json({ error: "Title not found." });
      return;
    }

    const fileIds: string[] = [];
    if (title.file_id) fileIds.push(title.file_id);
    if (title.media_type === "tv") {
      const episodeFiles = await db.all<{ file_id: string }>(
        `SELECT e.file_id
           FROM local_episodes e
           JOIN local_seasons s ON s.id = e.season_id
          WHERE s.title_id = $1 AND e.file_id IS NOT NULL`,
        [id],
      );
      fileIds.push(...episodeFiles.map((r) => r.file_id));
    }

    await deleteTitleRows(id, fileIds);
    res.json({ message: "Title deleted." });
  });

  /** One title's rows and files. Any encode still queued or running for its
   *  files is stopped first — otherwise ffmpeg would keep writing into the
   *  directory this is about to delete, and recreate it. */
  async function deleteTitleRows(titleId: string, fileIds: string[]): Promise<void> {
    for (const fid of fileIds) await transcodeService.cancel(fid, { silent: true });
    // Cascades to local_seasons/local_episodes; local_media_files rows have
    // no FK pointing the other way, so they're cleaned up explicitly.
    await db.query(`DELETE FROM local_titles WHERE id = $1`, [titleId]);
    if (fileIds.length) {
      await db.query(`DELETE FROM local_media_files WHERE id = ANY($1::uuid[])`, [fileIds]);
      await Promise.all(fileIds.map((fid) => removeMediaFiles(fid)));
    }
  }

  /** Every file a title owns: its own (movie) plus its episodes' (show). */
  async function fileIdsOfTitle(id: string): Promise<string[] | null> {
    const title = await db.one<{ media_type: string; file_id: string | null }>(
      `SELECT media_type, file_id FROM local_titles WHERE id = $1`,
      [id],
    );
    if (!title) return null;
    const ids: string[] = title.file_id ? [title.file_id] : [];
    if (title.media_type === "tv") {
      const rows = await db.all<{ file_id: string }>(
        `SELECT e.file_id FROM local_episodes e
           JOIN local_seasons s ON s.id = e.season_id
          WHERE s.title_id = $1 AND e.file_id IS NOT NULL`,
        [id],
      );
      ids.push(...rows.map((r) => r.file_id));
    }
    return ids;
  }

  /** Delete many titles at once. Missing ids are skipped, not an error: the
   *  admin's selection can be stale. */
  router.post("/titles/bulk-delete", async (req: Request, res: Response) => {
    const ids = idList(req.body?.ids);
    if (!ids) {
      res.status(400).json({ error: "ids must be a non-empty array of up to 200 ids." });
      return;
    }
    let deleted = 0;
    for (const id of ids) {
      const fileIds = await fileIdsOfTitle(id);
      if (!fileIds) continue;
      await deleteTitleRows(id, fileIds);
      deleted++;
    }
    res.json({ deleted });
  });

  // ── Seasons / episodes (manual, non-TMDB flow) ─────────────────

  router.post("/titles/:id/seasons", async (req: Request, res: Response) => {
    const titleId = param(req.params.id);
    const title = await db.one<{ id: string; media_type: string }>(
      `SELECT id, media_type FROM local_titles WHERE id = $1`,
      [titleId],
    );
    if (!title || title.media_type !== "tv") {
      res.status(404).json({ error: "Show not found." });
      return;
    }

    const number = Number(req.body?.number);
    if (!Number.isFinite(number) || number < 0) {
      res.status(400).json({ error: "number must be a non-negative integer." });
      return;
    }

    const row = await db.one(
      `INSERT INTO local_seasons (title_id, number, name, poster) VALUES ($1,$2,$3,$4) RETURNING *`,
      [titleId, number, req.body?.name ?? null, req.body?.poster ?? null],
    );
    res.status(201).json(row);
  });

  router.post("/seasons/:id/episodes", async (req: Request, res: Response) => {
    const seasonId = param(req.params.id);
    const season = await db.one<{ id: string }>(`SELECT id FROM local_seasons WHERE id = $1`, [seasonId]);
    if (!season) {
      res.status(404).json({ error: "Season not found." });
      return;
    }

    const number = Number(req.body?.number);
    if (!Number.isFinite(number) || number < 1) {
      res.status(400).json({ error: "number must be a positive integer." });
      return;
    }

    const row = await db.one(
      `INSERT INTO local_episodes (season_id, number, title, overview, poster, released)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [seasonId, number, req.body?.title ?? null, req.body?.overview ?? null, req.body?.poster ?? null, req.body?.released ?? null],
    );
    res.status(201).json(row);
  });

  // ── Uploads (chunked — see CHUNK_SIZE) ────────────────────────
  //
  // Three steps: open a session against a movie/episode, POST the file 8MB
  // at a time, then complete it (which is what creates the
  // `local_media_files` row and starts the transcode). Nothing is linked to
  // the title until the last byte has landed, so an interrupted upload
  // leaves the existing file — if any — playing untouched.

  router.post("/uploads", async (req: Request, res: Response) => {
    const targetKind = req.body?.targetKind === "episode" ? "episode" : req.body?.targetKind === "movie" ? "movie" : null;
    const targetId = typeof req.body?.targetId === "string" ? req.body.targetId : "";
    const filename = typeof req.body?.filename === "string" ? req.body.filename : "";
    const size = Number(req.body?.size);

    if (!targetKind || !targetId) {
      res.status(400).json({ error: "targetKind ('movie'|'episode') and targetId are required." });
      return;
    }
    if (!VIDEO_EXTENSION_RE.test(filename)) {
      res.status(400).json({ error: "That doesn't look like a video file." });
      return;
    }
    if (!Number.isFinite(size) || size <= 0) {
      res.status(400).json({ error: "size must be the file's byte length." });
      return;
    }
    if (size > MAX_UPLOAD_BYTES) {
      res.status(400).json({ error: "File is too large." });
      return;
    }

    const exists = targetKind === "movie"
      ? await db.one<{ id: string }>(
          `SELECT id FROM local_titles WHERE id = $1 AND media_type = 'movie'`,
          [targetId],
        )
      : await db.one<{ id: string }>(`SELECT id FROM local_episodes WHERE id = $1`, [targetId]);
    if (!exists) {
      res.status(404).json({ error: targetKind === "movie" ? "Movie not found." : "Episode not found." });
      return;
    }

    const fileId = crypto.randomUUID();
    const dir = originalDirFor(fileId);
    await fs.promises.mkdir(dir, { recursive: true });
    const destPath = path.join(dir, `original${path.extname(filename).slice(0, 10)}`);

    uploads.set(fileId, {
      fileId,
      filename,
      size,
      received: 0,
      targetKind,
      targetId,
      destPath,
      touchedAt: Date.now(),
    });

    res.status(201).json({ uploadId: fileId, chunkSize: CHUNK_SIZE });
  });

  /**
   * One chunk, sent as a raw body (`application/octet-stream`, which
   * `express.json()` leaves alone) and streamed straight to disk — never
   * buffered whole in memory, so a 20GB upload costs no more RAM than an
   * 8MB one.
   *
   * `?offset=` is checked rather than trusted so a retried chunk can't
   * corrupt the file: a replay of something already written is answered as
   * success (the client's ack was simply lost), and anything else is a 409
   * carrying `received` so the client can resync instead of guessing.
   */
  router.post("/uploads/:id/chunk", async (req: Request, res: Response) => {
    const session = uploads.get(param(req.params.id));
    if (!session) {
      res.status(404).json({ error: "Upload session not found — start the upload again." });
      return;
    }

    const offset = Number(param(req.query.offset));
    if (!Number.isFinite(offset) || offset < 0) {
      res.status(400).json({ error: "offset is required." });
      return;
    }
    const length = Number(req.headers["content-length"] ?? 0);

    if (offset + length <= session.received) {
      res.json({ received: session.received });
      return;
    }
    if (offset !== session.received) {
      res.status(409).json({ error: "Chunk out of order.", received: session.received });
      return;
    }
    if (session.received + length > session.size) {
      res.status(400).json({ error: "Upload is longer than the declared size." });
      return;
    }

    try {
      await pipeline(req, fs.createWriteStream(session.destPath, { flags: "a" }));
    } catch (err) {
      // A dropped connection mid-chunk can leave a partial write, so the
      // authoritative "how much do we actually have" is the file itself,
      // not the byte count we expected.
      const actual = await fs.promises.stat(session.destPath).then((s) => s.size).catch(() => session.received);
      session.received = actual;
      session.touchedAt = Date.now();
      res.status(409).json({ error: "Chunk interrupted.", received: session.received });
      return;
    }

    session.received += length;
    session.touchedAt = Date.now();
    res.json({ received: session.received });
  });

  router.post("/uploads/:id/complete", async (req: Request, res: Response) => {
    const uploadId = param(req.params.id);
    const session = uploads.get(uploadId);
    if (!session) {
      res.status(404).json({ error: "Upload session not found — start the upload again." });
      return;
    }
    if (session.received !== session.size) {
      res.status(409).json({
        error: `Upload is incomplete (${session.received} of ${session.size} bytes).`,
        received: session.received,
      });
      return;
    }

    // Re-read the target now rather than trusting what it looked like when
    // the session opened: a long upload gives an admin plenty of time to
    // delete the title underneath it.
    const target = session.targetKind === "movie"
      ? await db.one<{ id: string; file_id: string | null }>(
          `SELECT id, file_id FROM local_titles WHERE id = $1 AND media_type = 'movie'`,
          [session.targetId],
        )
      : await db.one<{ id: string; file_id: string | null }>(
          `SELECT id, file_id FROM local_episodes WHERE id = $1`,
          [session.targetId],
        );

    uploads.delete(uploadId);

    if (!target) {
      await removeMediaFiles(session.fileId);
      res.status(404).json({ error: "The movie or episode this upload belonged to is gone." });
      return;
    }

    await db.query(
      `INSERT INTO local_media_files (id, original_filename, size_bytes) VALUES ($1, $2, $3)`,
      [session.fileId, session.filename, session.size],
    );
    if (session.targetKind === "movie") {
      await db.query(`UPDATE local_titles SET file_id = $1 WHERE id = $2`, [session.fileId, target.id]);
    } else {
      await db.query(`UPDATE local_episodes SET file_id = $1 WHERE id = $2`, [session.fileId, target.id]);
    }

    transcodeService.enqueue(session.fileId, session.destPath);

    if (target.file_id) {
      await transcodeService.cancel(target.file_id, { silent: true });
      await db.query(`DELETE FROM local_media_files WHERE id = $1`, [target.file_id]);
      await removeMediaFiles(target.file_id);
    }

    res.status(201).json({ fileId: session.fileId, status: "pending" });
  });

  /** Cancelled from the browser (or a file picked by mistake) — drops the
   *  partial file rather than waiting for the sweeper. */
  router.delete("/uploads/:id", async (req: Request, res: Response) => {
    const uploadId = param(req.params.id);
    const session = uploads.get(uploadId);
    if (session) {
      uploads.delete(uploadId);
      await removeMediaFiles(session.fileId);
    }
    res.json({ message: "Upload cancelled." });
  });

  // ── Transcode status / retry ───────────────────────────────────

  router.get("/files/:id/status", async (req: Request, res: Response) => {
    const id = param(req.params.id);
    const file = await db.one(
      `SELECT id, status, error, duration_seconds FROM local_media_files WHERE id = $1`,
      [id],
    );
    if (!file) {
      res.status(404).json({ error: "File not found." });
      return;
    }
    // `progress` is live from the running ffmpeg (null when queued behind
    // another job, or already finished) — the encode is the long part of
    // this flow, so the admin page draws a real bar for it rather than an
    // indeterminate spinner.
    res.json({ ...file, progress: transcodeService.getProgress(id) });
  });

  type RetryOutcome = "queued" | "already-ready" | "missing" | "no-original";

  async function retryFile(id: string): Promise<RetryOutcome> {
    const file = await db.one<{ id: string; status: string }>(
      `SELECT id, status FROM local_media_files WHERE id = $1`,
      [id],
    );
    if (!file) return "missing";
    if (file.status === "ready") return "already-ready";

    const inputPath = await findOriginalPath(id);
    if (!inputPath) return "no-original";

    // Visible as pending right away, rather than "failed" until the queue
    // gets to it.
    await db.query(
      `UPDATE local_media_files SET status = 'pending', error = NULL, updated_at = now() WHERE id = $1`,
      [id],
    );
    transcodeService.enqueue(id, inputPath);
    return "queued";
  }

  router.post("/files/:id/retry", async (req: Request, res: Response) => {
    const outcome = await retryFile(param(req.params.id));
    if (outcome === "missing") res.status(404).json({ error: "File not found." });
    else if (outcome === "already-ready") res.status(409).json({ error: "Already ready; nothing to retry." });
    else if (outcome === "no-original") res.status(409).json({ error: "Original upload is gone — re-upload the file instead." });
    else res.json({ message: "Re-queued." });
  });

  /** Retry every failed file under each selected title. Reports counts
   *  rather than failing on the first file that can't be retried. */
  router.post("/titles/bulk-retry", async (req: Request, res: Response) => {
    const ids = idList(req.body?.ids);
    if (!ids) {
      res.status(400).json({ error: "ids must be a non-empty array of up to 200 ids." });
      return;
    }
    const result = { queued: 0, skipped: 0 };
    for (const id of ids) {
      const fileIds = await fileIdsOfTitle(id);
      if (!fileIds?.length) continue;
      const failed = await db.all<{ id: string }>(
        `SELECT id FROM local_media_files WHERE id = ANY($1::uuid[]) AND status = 'failed'`,
        [fileIds],
      );
      for (const { id: fid } of failed) {
        if ((await retryFile(fid)) === "queued") result.queued++;
        else result.skipped++;
      }
    }
    res.json(result);
  });

  // ── Queue, stats ───────────────────────────────────────────────

  /** What a file is *called* on the admin page: the movie's title, or
   *  "Show S01E02". Queue entries only know a file id. */
  async function labelFiles(
    fileIds: string[],
  ): Promise<Map<string, { name: string; sizeBytes: number | null; durationSeconds: number | null }>> {
    const out = new Map<string, { name: string; sizeBytes: number | null; durationSeconds: number | null }>();
    if (!fileIds.length) return out;
    const rows = await db.all<{
      id: string; original_filename: string; size_bytes: string | null; duration_seconds: number | null;
      movie_title: string | null; show_title: string | null; season_number: number | null;
      episode_number: number | null;
    }>(
      `SELECT f.id, f.original_filename, f.size_bytes, f.duration_seconds,
              mt.title AS movie_title, st.title AS show_title,
              s.number AS season_number, e.number AS episode_number
         FROM local_media_files f
         LEFT JOIN local_titles mt ON mt.file_id = f.id
         LEFT JOIN local_episodes e ON e.file_id = f.id
         LEFT JOIN local_seasons s ON s.id = e.season_id
         LEFT JOIN local_titles st ON st.id = s.title_id
        WHERE f.id = ANY($1::uuid[])`,
      [fileIds],
    );
    for (const r of rows) {
      const pad = (n: number) => String(n).padStart(2, "0");
      const name = r.movie_title
        ?? (r.show_title && r.season_number != null && r.episode_number != null
          ? `${r.show_title} S${pad(r.season_number)}E${pad(r.episode_number)}`
          : r.original_filename);
      out.set(r.id, {
        name,
        sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
        durationSeconds: r.duration_seconds,
      });
    }
    return out;
  }

  router.get("/queue", async (_req: Request, res: Response) => {
    const snap = transcodeService.getQueue();
    const ids = [...(snap.running ? [snap.running.fileId] : []), ...snap.queued.map((q) => q.fileId)];
    const labels = await labelFiles(ids);
    const describe = (fileId: string) => ({
      fileId,
      name: labels.get(fileId)?.name ?? fileId,
      sizeBytes: labels.get(fileId)?.sizeBytes ?? null,
      durationSeconds: labels.get(fileId)?.durationSeconds ?? null,
    });
    res.json({
      running: snap.running ? { ...describe(snap.running.fileId), stage: snap.running.stage, percent: snap.running.percent } : null,
      queued: snap.queued.map((q) => describe(q.fileId)),
    });
  });

  router.post("/queue/:fileId/cancel", async (req: Request, res: Response) => {
    const outcome = await transcodeService.cancel(param(req.params.fileId));
    if (outcome === "none") {
      res.status(404).json({ error: "That file is not in the queue." });
      return;
    }
    res.json({ message: outcome === "running" ? "Cancelled." : "Removed from the queue." });
  });

  router.post("/queue/:fileId/prioritize", (req: Request, res: Response) => {
    if (!transcodeService.prioritize(param(req.params.fileId))) {
      res.status(404).json({ error: "That file is not waiting in the queue." });
      return;
    }
    res.json({ message: "Moved to the front." });
  });

  /** The page's header cards: library size, conversion state, disk. */
  router.get("/stats", async (_req: Request, res: Response) => {
    const [counts, files, usage, space] = await Promise.all([
      db.one<{ movies: number; shows: number }>(
        `SELECT COUNT(*) FILTER (WHERE media_type = 'movie')::int AS movies,
                COUNT(*) FILTER (WHERE media_type = 'tv')::int    AS shows
           FROM local_titles`,
      ),
      db.one<{
        ready: number; working: number; failed: number; seconds: string | null; source_bytes: string | null;
      }>(
        `SELECT COUNT(*) FILTER (WHERE status = 'ready')::int AS ready,
                COUNT(*) FILTER (WHERE status IN ('pending','transcoding'))::int AS working,
                COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
                SUM(duration_seconds) FILTER (WHERE status = 'ready') AS seconds,
                SUM(size_bytes) AS source_bytes
           FROM local_media_files`,
      ),
      mediaDiskUsage(),
      mediaVolumeSpace(),
    ]);
    const queue = transcodeService.getQueue();
    res.json({
      movies: counts?.movies ?? 0,
      shows: counts?.shows ?? 0,
      files: { ready: files?.ready ?? 0, working: files?.working ?? 0, failed: files?.failed ?? 0 },
      playableSeconds: Number(files?.seconds ?? 0),
      hlsBytes: usage.hlsBytes,
      originalsBytes: usage.originalsBytes,
      disk: space,
      queue: { running: queue.running !== null, waiting: queue.queued.length },
    });
  });

  // ── Collections ────────────────────────────────────────────────
  //
  // Admin-curated rows for the home page (see LocalProvider.getHome). Edits
  // are visible to viewers at once: the provider's cached home response is
  // dropped after every change, not left to age out.

  const refreshHome = (): Promise<unknown> => platformHandler.clearProviderCache(LOCAL_PROVIDER_SLUG).catch(() => {});

  router.get("/collections", async (_req: Request, res: Response) => {
    const collections = await db.all<{ id: string; name: string; description: string | null; position: number }>(
      `SELECT id, name, description, position FROM local_collections ORDER BY position, created_at`,
    );
    const items = await db.all<{ collection_id: string; title_id: string; title: string; poster: string | null; media_type: string }>(
      `SELECT ci.collection_id, t.id AS title_id, t.title, t.poster, t.media_type
         FROM local_collection_items ci JOIN local_titles t ON t.id = ci.title_id
        ORDER BY ci.collection_id, ci.position`,
    );
    res.json(collections.map((c) => ({ ...c, items: items.filter((i) => i.collection_id === c.id) })));
  });

  router.post("/collections", async (req: Request, res: Response) => {
    const name = param(req.body?.name).trim();
    if (!name || name.length > 80) {
      res.status(400).json({ error: "A name of 1–80 characters is required." });
      return;
    }
    const description = param(req.body?.description).trim().slice(0, 300) || null;
    const row = await db.one(
      `INSERT INTO local_collections (name, description, position)
       VALUES ($1, $2, COALESCE((SELECT MAX(position) + 1 FROM local_collections), 0))
       RETURNING id, name, description, position`,
      [name, description],
    );
    res.status(201).json({ ...row, items: [] });
  });

  router.patch("/collections/:id", async (req: Request, res: Response) => {
    const name = req.body?.name === undefined ? null : param(req.body.name).trim();
    if (name !== null && (!name || name.length > 80)) {
      res.status(400).json({ error: "A name of 1–80 characters is required." });
      return;
    }
    const hasDescription = req.body?.description !== undefined;
    const rows = await db.all(
      `UPDATE local_collections
          SET name = COALESCE($2, name),
              description = CASE WHEN $3::boolean THEN $4 ELSE description END
        WHERE id = $1 RETURNING id`,
      [param(req.params.id), name, hasDescription, hasDescription ? param(req.body.description).trim().slice(0, 300) || null : null],
    );
    if (!rows.length) {
      res.status(404).json({ error: "Collection not found." });
      return;
    }
    await refreshHome();
    res.json({ message: "Updated." });
  });

  router.delete("/collections/:id", async (req: Request, res: Response) => {
    const rows = await db.all(`DELETE FROM local_collections WHERE id = $1 RETURNING id`, [param(req.params.id)]);
    if (!rows.length) {
      res.status(404).json({ error: "Collection not found." });
      return;
    }
    await refreshHome();
    res.json({ message: "Collection deleted." });
  });

  /** Replaces a collection's titles, in order. Ids that aren't titles are
   *  dropped rather than failing the save. */
  router.put("/collections/:id/items", async (req: Request, res: Response) => {
    const ids = req.body?.titleIds;
    if (!Array.isArray(ids) || ids.length > 500 || !ids.every((v) => typeof v === "string")) {
      res.status(400).json({ error: "titleIds must be an array of title ids." });
      return;
    }
    const collectionId = param(req.params.id);
    if (!(await db.one(`SELECT 1 FROM local_collections WHERE id = $1`, [collectionId]))) {
      res.status(404).json({ error: "Collection not found." });
      return;
    }
    const wanted = [...new Set(ids as string[])];
    // One statement, so a failure can't leave the collection half-replaced.
    await db.query(
      `WITH cleared AS (DELETE FROM local_collection_items WHERE collection_id = $1)
       INSERT INTO local_collection_items (collection_id, title_id, position)
       SELECT $1, t.id, w.ord - 1
         FROM unnest($2::text[]) WITH ORDINALITY AS w(id, ord)
         JOIN local_titles t ON t.id::text = w.id`,
      [collectionId, wanted],
    );
    await refreshHome();
    res.json({ message: "Saved." });
  });

  /** The order collections appear in on the home page. */
  router.put("/collections-order", async (req: Request, res: Response) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length > 200 || !ids.every((v) => typeof v === "string")) {
      res.status(400).json({ error: "ids must be an array of collection ids." });
      return;
    }
    await db.query(
      `UPDATE local_collections c SET position = w.ord - 1
         FROM unnest($1::text[]) WITH ORDINALITY AS w(id, ord) WHERE c.id::text = w.id`,
      [ids],
    );
    await refreshHome();
    res.json({ message: "Order saved." });
  });

  // ── Per-file details and sidecar subtitles ────────────────────

  /** Everything the admin page shows about one file: what ffprobe found in the
   *  upload, and the subtitle tracks the player will be offered. */
  router.get("/files/:id", async (req: Request, res: Response) => {
    const id = param(req.params.id);
    const file = await db.one(
      `SELECT id, original_filename, status, error, duration_seconds, media_info, size_bytes, created_at
         FROM local_media_files WHERE id = $1`,
      [id],
    );
    if (!file) {
      res.status(404).json({ error: "File not found." });
      return;
    }
    const subtitles = await db.all(
      `SELECT id, lang, label, source FROM local_subtitles WHERE file_id = $1 ORDER BY position, created_at`,
      [id],
    );
    res.json({ ...file, subtitles, progress: transcodeService.getProgress(id) });
  });

  /**
   * Attach a `.srt`/`.vtt`/`.ass` to a ready file. The body is the raw file
   * (`Content-Type: text/plain`), the rest is in the query: `filename` (for its
   * extension), `lang`, `label`.
   */
  router.post(
    "/files/:id/subtitles",
    express.raw({ type: () => true, limit: MAX_SUBTITLE_BYTES }),
    async (req: Request, res: Response) => {
      const id = param(req.params.id);
      const ext = path.extname(param(req.query.filename)).toLowerCase();
      if (!SUBTITLE_EXTENSIONS.has(ext)) {
        res.status(400).json({ error: "Subtitles must be a .srt, .vtt, .ass or .ssa file." });
        return;
      }
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({ error: "Empty subtitle file." });
        return;
      }

      const rawLang = param(req.query.lang).trim();
      const lang = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(rawLang) ? rawLang : "und";
      const label = param(req.query.label).trim().slice(0, 60);

      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "streamio-sub-"));
      try {
        const source = path.join(dir, `upload${ext}`);
        await fs.promises.writeFile(source, toUtf8(body));
        const added = await transcodeService.addSubtitleFile(id, source, lang, label);
        res.status(201).json(added);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A "not ready" file is the caller's mistake; a file ffmpeg can't read
        // as subtitles is too. Neither is a server fault.
        res.status(/not ready/i.test(message) ? 409 : 422).json({
          error: /not ready/i.test(message)
            ? message
            : "Could not read that file as subtitles.",
        });
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  router.delete("/files/:id/subtitles/:subId", async (req: Request, res: Response) => {
    const removed = await transcodeService.removeSubtitle(param(req.params.id), param(req.params.subId));
    if (!removed) {
      res.status(404).json({ error: "Subtitle not found." });
      return;
    }
    res.json({ message: "Subtitle removed." });
  });

  return router;
}
