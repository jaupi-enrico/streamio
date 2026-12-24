// transcode.service.ts
//
// Turns one uploaded video (whatever container/codec it happens to be) into a
// multi-bitrate HLS package (`master.m3u8` + one variant playlist per rung of
// LADDER) that the existing hls.js / libmpv path can play and, crucially, can
// *adapt* down on: a single 1080p rendition left every client pinned to the
// top bitrate no matter what its link or its decoder could actually sustain.
//
// A single in-process FIFO queue, one job at a time: this app runs as one
// instance (RoomHub already makes the same single-instance assumption), and
// running more than one ffmpeg encode at once on likely-modest hardware would
// just make both slower. The queue itself lives in memory, but a job does not
// get lost with it: `resumeStuck()` (called once at boot, after migrations)
// re-enqueues every file still marked pending/transcoding whose original
// upload is on disk, so a restart or crash mid-encode picks the work back up
// instead of leaving the file spinning until an admin hits "retry".
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import type { Database } from "../database/db.js";
import {
  baseMasterPathFor,
  hlsDirFor,
  masterPlaylistPathFor,
  originalDirFor,
  subsDirFor,
  thumbsDirFor,
} from "./local-media-storage.js";
import {
  THUMB_COLS,
  THUMB_ROWS,
  THUMB_WIDTH,
  buildMaster,
  buildSubtitlePlaylist,
  buildThumbsVtt,
  buildVarStreamMap,
  normalizeLang,
  summarizeProbe,
  thumbHeight,
  thumbInterval,
  trackLabel,
  type MediaInfo,
  type ProbeJson,
} from "./media-tracks.js";

interface Job {
  fileId: string;
  inputPath: string;
}

/** What the job in flight is doing, for the admin page's queue panel. */
export type JobStage = "probing" | "encoding" | "subtitles" | "thumbnails" | "finishing";

export interface QueueSnapshot {
  running: { fileId: string; stage: JobStage; percent: number | null } | null;
  queued: { fileId: string }[];
}

class CancelledError extends Error {
  constructor() {
    super("Cancelled by an admin.");
  }
}

/** Runs `cmd` and resolves with its captured output; rejects with the stderr
 *  tail on a non-zero exit. stdout and stderr are kept apart because both are
 *  read for different things: ffprobe's JSON and ffmpeg's `-progress` blocks
 *  come down stdout, while only stderr is worth storing in
 *  `local_media_files.error`. */
function run(
  cmd: string,
  args: string[],
  onStdout?: (chunk: string) => void,
  onChild?: (child: ChildProcess) => void,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args);
    onChild?.(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      const chunk = d.toString();
      if (onStdout) onStdout(chunk);
      else stdout += chunk;
    });
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else {
        reject(
          new Error(
            stderr.slice(-4000) || stdout.slice(-4000) || `${cmd} exited with code ${code}`,
          ),
        );
      }
    });
  });
}

interface Probe {
  durationSeconds: number;
  /** Source height, used to cut ladder rungs a source can't fill — encoding a
   *  720p upload at "1080p" would cost a third of the encode time to produce
   *  an upscale nobody benefits from. */
  height: number;
  /** `0:v:<n>` of the stream the ladder is built from. Not always 0: an mkv
   *  with embedded cover art lists the poster (a "video" stream) first. */
  videoRelIndex: number;
  /** Everything ffprobe reported, reduced to what the admin page shows and the
   *  track maps are built from. `info.audio` is empty on a silent clip, which
   *  the ABR ladder has to know up front: a `-var_stream_map` naming an audio
   *  stream that doesn't exist is a hard error. */
  info: MediaInfo;
}

/** One ffprobe call for everything the encode needs before its argument list
 *  can be built: duration, the video to use, and every audio/subtitle track. */
async function probeInput(
  inputPath: string,
  onChild?: (child: ChildProcess) => void,
): Promise<Probe | null> {
  try {
    const { stdout } = await run("ffprobe", [
      "-v", "error",
      "-show_entries",
      "format=duration,format_name,bit_rate" +
        ":stream=index,codec_type,codec_name,width,height,channels,bit_rate,avg_frame_rate,pix_fmt" +
        ":stream_tags=language,title:stream_disposition=default,attached_pic",
      "-of", "json",
      inputPath,
    ], undefined, onChild);
    const summary = summarizeProbe(JSON.parse(stdout) as ProbeJson);
    if (!summary) return null;
    return {
      durationSeconds: summary.info.durationSeconds,
      height: summary.info.video?.height ?? 1080,
      videoRelIndex: summary.videoRelIndex,
      info: summary.info,
    };
  } catch {
    return null;
  }
}

/**
 * Segment length, seconds.
 *
 * `-hls_time` alone is only a *request*: the HLS muxer can only cut on a
 * keyframe, so with libx264's default 250-frame GOP the old `-hls_time 6`
 * silently produced 10s segments (verified: `#EXT-X-TARGETDURATION:10`).
 * A client cannot render a single frame of a segment it hasn't finished
 * downloading, so a 10s segment means ~6 MB has to land before playback
 * starts or resumes after a stall, and hls.js's throughput estimate only
 * updates once per segment — far too coarse to react. The keyframe cadence
 * below is forced to match this, which is what makes the number real.
 */
const SEGMENT_SECONDS = 4;

interface Rung {
  /** Also the `%v` directory name and the variant's `name:` in the stream map. */
  name: string;
  height: number;
  /** Quality target. The `maxrate`/`bufsize` pair is what actually bounds the
   *  rung: CRF alone is unbounded, and a high-motion film peaks far above its
   *  average, which is exactly when a marginal client falls over. */
  crf: number;
  maxrateK: number;
  /**
   * H.264 profile and level, pinned rather than left to libx264's defaults.
   *
   * Android's MediaCodec advertises a maximum level, and a stream above it is
   * refused outright — libmpv then falls back to *software* decoding, which a
   * tablet SoC cannot sustain at 1080p. Every rung here stays inside the
   * level every H.264 decoder shipped in the last decade supports.
   */
  profile: "high" | "main";
  level: string;
}

/**
 * Ordered top-first. Rungs above the source's own height are dropped (see
 * `rungsFor`), so a 720p upload costs two encodes rather than three.
 *
 * Three rungs is the point of the whole change: hls.js and libmpv both pick a
 * variant from measured throughput, so 480p/720p exist to be *chosen* by a
 * client that cannot hold 1080p — over the tunnel hop, on hotel wifi, or on a
 * tablet whose decoder is the bottleneck.
 */
const LADDER: Rung[] = [
  { name: "1080p", height: 1080, crf: 21, maxrateK: 5000, profile: "high", level: "4.0" },
  { name: "720p",  height: 720,  crf: 22, maxrateK: 2800, profile: "high", level: "3.1" },
  { name: "480p",  height: 480,  crf: 23, maxrateK: 1200,  profile: "main", level: "3.0" },
];

/** The rungs worth encoding for a source of `sourceHeight` pixels. Never
 *  empty: a sub-480p source still gets the bottom rung, whose `min(H,ih)`
 *  scale expression leaves it at its own size rather than upscaling it. */
function rungsFor(sourceHeight: number): Rung[] {
  const usable = LADDER.filter((r) => r.height <= sourceHeight);
  return usable.length ? usable : [LADDER[LADDER.length - 1]];
}

/**
 * The `-filter_complex` graph: decode once, `split` to one scaled output per
 * rung. Decoding a two-hour source three times over would cost more than the
 * extra encodes do.
 *
 * `trunc(min(H,ih)/2)*2` caps at the rung's height without upscaling a smaller
 * source, and keeps the result even — H.264 4:2:0 cannot represent an odd
 * dimension, and an odd-height source (rare, but rips are cropped) would
 * otherwise fail the encode outright. `-2` does the same for width, preserving
 * the source's aspect ratio.
 */
function filterGraph(rungs: Rung[], videoRelIndex: number): string {
  const labels = rungs.map((_, i) => `[v${i}]`).join("");
  const split = `[0:v:${videoRelIndex}]split=${rungs.length}${labels}`;
  const scales = rungs.map(
    (r, i) => `[v${i}]scale=-2:'trunc(min(${r.height},ih)/2)*2'[v${i}o]`,
  );
  return [split, ...scales].join(";");
}

/** Seconds encoded so far, read out of one `-progress pipe:1` block. ffmpeg
 *  emits `out_time_us` (microseconds) plus a formatted `out_time`; the latter
 *  is the fallback because `out_time_us` reads `N/A` in the first block or
 *  two, before any frame has been written. */
function parseProgressSeconds(chunk: string): number | null {
  const micros = chunk.match(/out_time_us=(\d+)/);
  if (micros) return Number(micros[1]) / 1_000_000;

  const clock = chunk.match(/out_time=(\d+):(\d{2}):(\d{2})\.(\d+)/);
  if (clock) {
    return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  }
  return null;
}

/** The single upload kept for `fileId` (see `originalDirFor`), if it's there. */
async function findOriginal(fileId: string): Promise<string | null> {
  try {
    const dir = originalDirFor(fileId);
    const entries = await fs.promises.readdir(dir);
    return entries.length ? `${dir}/${entries[0]}` : null;
  } catch {
    return null;
  }
}

/** AAC bitrate for every audio rendition. One rate, since the audio is no
 *  longer tied to a rung. */
const AUDIO_KBPS = 128;

async function removeSubtitleFiles(dir: string, id: string): Promise<void> {
  await fs.promises.rm(`${dir}/${id}.vtt`, { force: true }).catch(() => {});
  await fs.promises.rm(`${dir}/${id}.m3u8`, { force: true }).catch(() => {});
}

/**
 * Where the package's timeline starts, in the 90 kHz units of an MPEG-TS PTS.
 *
 * ffmpeg's TS muxer begins every stream ~1.4s into the PTS timeline, so video
 * time 0 is PTS 126000, not 0. A WebVTT rendition with no `X-TIMESTAMP-MAP` is
 * read as "cue time == PTS", which put every subtitle about a second and a half
 * early. Measured from the first segment of the first variant rather than
 * hard-coded, since it depends on the ffmpeg build.
 */
async function timelineStart90k(fileId: string): Promise<number> {
  try {
    const base = await fs.promises.readFile(baseMasterPathFor(fileId), "utf8");
    const lines = base.split("\n");
    const at = lines.findIndex((l) => l.startsWith("#EXT-X-STREAM-INF:"));
    const uri = at >= 0 ? lines[at + 1]?.trim() : undefined;
    if (!uri) return 0;
    const segment = `${hlsDirFor(fileId)}/${uri.replace(/[^/]+$/, "")}seg_00000.ts`;
    const { stdout } = await run("ffprobe", [
      "-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0", segment,
    ]);
    const seconds = Number(stdout.trim());
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 90_000) : 0;
  } catch {
    return 0;
  }
}

/** Converts whatever subtitle input `inputArgs` describes to `<dir>/<id>.vtt`
 *  and writes the playlist that lists it. `pts90k` is `timelineStart90k`. */
async function writeVtt(
  dir: string,
  id: string,
  inputArgs: string[],
  durationSeconds: number,
  pts90k: number,
  onChild?: (child: ChildProcess) => void,
): Promise<void> {
  const vtt = `${dir}/${id}.vtt`;
  await run("ffmpeg", ["-y", "-nostats", ...inputArgs, "-c:s", "webvtt", vtt], undefined, onChild);
  const text = await fs.promises.readFile(vtt, "utf8");
  if (text.length < 10) throw new Error("subtitle conversion produced an empty file");
  await fs.promises.writeFile(
    vtt,
    text.replace(/^WEBVTT[^\n]*\n/, (head) => `${head}X-TIMESTAMP-MAP=MPEGTS:${pts90k},LOCAL:00:00:00.000\n`),
  );
  await fs.promises.writeFile(
    `${dir}/${id}.m3u8`,
    buildSubtitlePlaylist(`${id}.vtt`, durationSeconds),
  );
}

export class TranscodeService {
  private queue: Job[] = [];
  private running = false;
  /**
   * fileId → 0-100, live for the job currently encoding. In memory rather
   * than a DB column on purpose: it changes several times a second, it is
   * only meaningful while this process is the one running ffmpeg, and a
   * restart loses the job it describes anyway (see the file header).
   */
  private progress = new Map<string, number>();
  /** Probe results for the job in flight, so `rebuildMaster` can label audio
   *  tracks before the row's `media_info` has been written. */
  private pendingInfo = new Map<string, MediaInfo>();
  /** The running job: its file, its stage and whichever ffmpeg/ffprobe process
   *  is alive for it right now (the target of a cancel). */
  private current: { fileId: string; stage: JobStage; child: ChildProcess | null } | null = null;
  /** Files whose job was cancelled while running; read by the job's own catch
   *  so a killed ffmpeg is reported as a cancel, not as an encode failure. */
  private cancelled = new Set<string>();
  /** Cancels that must not touch the row (it is being deleted). */
  private silentCancel = new Set<string>();
  /** Settles when the running job has fully wound down (process dead, row
   *  updated) — what a cancel waits on before the caller deletes files. */
  private currentDone: Promise<void> = Promise.resolve();

  constructor(private db: Database) {}

  enqueue(fileId: string, inputPath: string): void {
    if (this.has(fileId)) return;
    this.queue.push({ fileId, inputPath });
    void this.pump();
  }

  /** A file already queued or running is not queued twice: a double-clicked
   *  retry would otherwise encode it twice, back to back. */
  has(fileId: string): boolean {
    return this.current?.fileId === fileId || this.queue.some((j) => j.fileId === fileId);
  }

  /** An encode is running or waiting (reported to server-up as "in use"). */
  isBusy(): boolean {
    return this.current !== null || this.queue.length > 0;
  }

  getQueue(): QueueSnapshot {
    return {
      running: this.current
        ? {
            fileId: this.current.fileId,
            stage: this.current.stage,
            percent: this.progress.get(this.current.fileId) ?? null,
          }
        : null,
      queued: this.queue.map((j) => ({ fileId: j.fileId })),
    };
  }

  /**
   * Stops a file's job: a queued one is dropped, the running one has its
   * process killed. Either way the row ends `failed` with "Cancelled by an
   * admin." and the original stays on disk, so Retry works. Also what a
   * deleted title/episode calls so ffmpeg doesn't keep writing into a
   * directory whose row is gone (`silent`, no row to update).
   */
  async cancel(fileId: string, opts: { silent?: boolean } = {}): Promise<"running" | "queued" | "none"> {
    const idx = this.queue.findIndex((j) => j.fileId === fileId);
    if (idx >= 0) {
      this.queue.splice(idx, 1);
      if (!opts.silent) {
        await this.db.query(
          `UPDATE local_media_files SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`,
          [fileId, new CancelledError().message],
        );
      }
      return "queued";
    }
    if (this.current?.fileId === fileId) {
      this.cancelled.add(fileId);
      if (opts.silent) this.silentCancel.add(fileId);
      this.current.child?.kill("SIGTERM");
      // Wait for the job to wind down: a caller deleting this file's
      // directory next must not race an ffmpeg that is still flushing into it.
      await Promise.race([
        this.currentDone,
        new Promise((resolve) => setTimeout(resolve, 10_000)),
      ]);
      return "running";
    }
    return "none";
  }

  /** Moves a queued file to the front, behind only the job already running. */
  prioritize(fileId: string): boolean {
    const idx = this.queue.findIndex((j) => j.fileId === fileId);
    if (idx < 0) return false;
    const [job] = this.queue.splice(idx, 1);
    this.queue.unshift(job!);
    return true;
  }

  /**
   * Boot recovery: re-enqueue every file left pending/transcoding by a
   * process that died, if its original is still on disk. One whose original is
   * gone can never finish, so it is failed rather than left spinning.
   */
  async resumeStuck(): Promise<number> {
    const rows = await this.db.all<{ id: string }>(
      `SELECT id FROM local_media_files WHERE status IN ('pending', 'transcoding') ORDER BY created_at`,
    );
    let resumed = 0;
    for (const { id } of rows) {
      const input = await findOriginal(id);
      if (input) {
        this.enqueue(id, input);
        resumed++;
      } else {
        await this.db.query(
          `UPDATE local_media_files SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`,
          [id, "Interrupted by a restart and the original upload is gone — upload the file again."],
        );
      }
    }
    return resumed;
  }

  /** Percent complete for a file currently being encoded, else null (queued,
   *  finished, failed, or transcoded by an earlier run of this process). */
  getProgress(fileId: string): number | null {
    return this.progress.get(fileId) ?? null;
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) return;

    this.running = true;
    try {
      this.currentDone = this.runJob(job);
      await this.currentDone;
    } finally {
      this.running = false;
      void this.pump();
    }
  }

  // ── Tracks ────────────────────────────────────────────────

  /**
   * Text subtitle streams of the upload → `subs/<rowId>.vtt` + a one-segment
   * playlist each. The row is inserted first so its id names the files; a
   * stream that fails to convert is dropped (row and all) and the rest go on.
   * Replaces earlier `embedded` rows, so a retry doesn't stack duplicates and
   * leaves sidecar uploads alone.
   */
  private async extractSubtitles(
    fileId: string,
    inputPath: string,
    info: MediaInfo,
    onChild?: (child: ChildProcess) => void,
  ): Promise<void> {
    const dir = subsDirFor(fileId);
    const old = await this.db.all<{ id: string }>(
      `DELETE FROM local_subtitles WHERE file_id = $1 AND source = 'embedded' RETURNING id`,
      [fileId],
    );
    for (const { id } of old) await removeSubtitleFiles(dir, id);

    const wanted = info.subtitles
      .map((track, rel) => ({ track, rel }))
      .filter(({ track }) => track.text);
    if (!wanted.length) return;
    fs.mkdirSync(dir, { recursive: true });
    const pts90k = await timelineStart90k(fileId);

    for (const [position, { track, rel }] of wanted.entries()) {
      const row = await this.db.one<{ id: string }>(
        `INSERT INTO local_subtitles (file_id, lang, label, source, position)
         VALUES ($1, $2, $3, 'embedded', $4) RETURNING id`,
        [fileId, track.language, track.label, position],
      );
      if (!row) continue;
      try {
        await writeVtt(dir, row.id, ["-i", inputPath, "-map", `0:s:${rel}`], info.durationSeconds, pts90k, onChild);
      } catch (err) {
        console.warn(
          `local-provider: subtitle stream ${rel} of ${fileId} not extracted:`,
          err instanceof Error ? err.message.slice(-200) : err,
        );
        await this.db.query(`DELETE FROM local_subtitles WHERE id = $1`, [row.id]);
        await removeSubtitleFiles(dir, row.id);
      }
    }
  }

  /** An admin-attached sidecar (`.srt`/`.vtt`/`.ass`, already on disk at
   *  `sourcePath`) → a new subtitle row and a rebuilt master. */
  async addSubtitleFile(
    fileId: string,
    sourcePath: string,
    lang: string,
    label: string,
  ): Promise<{ id: string }> {
    const file = await this.db.one<{ duration_seconds: number | null }>(
      `SELECT duration_seconds FROM local_media_files WHERE id = $1 AND status = 'ready'`,
      [fileId],
    );
    if (!file) throw new Error("File is not ready — wait for the conversion to finish.");

    const language = normalizeLang(lang);
    const row = await this.db.one<{ id: string }>(
      `INSERT INTO local_subtitles (file_id, lang, label, source, position)
       VALUES ($1, $2, $3, 'upload',
               COALESCE((SELECT MAX(position) + 1 FROM local_subtitles WHERE file_id = $1), 0))
       RETURNING id`,
      [fileId, language, label.trim() || trackLabel(language, null, "Subtitles")],
    );
    if (!row) throw new Error("Could not create the subtitle row.");

    const dir = subsDirFor(fileId);
    try {
      fs.mkdirSync(dir, { recursive: true });
      await writeVtt(dir, row.id, ["-i", sourcePath], file.duration_seconds ?? 0, await timelineStart90k(fileId));
      await this.rebuildMaster(fileId);
    } catch (err) {
      await this.db.query(`DELETE FROM local_subtitles WHERE id = $1`, [row.id]);
      await removeSubtitleFiles(dir, row.id);
      throw err;
    }
    return row;
  }

  async removeSubtitle(fileId: string, subtitleId: string): Promise<boolean> {
    const gone = await this.db.all<{ id: string }>(
      `DELETE FROM local_subtitles WHERE id = $1 AND file_id = $2 RETURNING id`,
      [subtitleId, fileId],
    );
    if (!gone.length) return false;
    await removeSubtitleFiles(subsDirFor(fileId), subtitleId);
    await this.rebuildMaster(fileId);
    return true;
  }

  /**
   * Writes `master.m3u8` from ffmpeg's own `master.base.m3u8` plus whatever
   * subtitle rows the file has now, with the audio renditions' placeholder
   * names swapped for their real labels. A file transcoded before tracks
   * existed has no base: its current master *is* the base, so it is copied
   * aside once before the first rewrite.
   */
  async rebuildMaster(fileId: string): Promise<void> {
    const masterPath = masterPlaylistPathFor(fileId);
    const basePath = baseMasterPathFor(fileId);
    if (!fs.existsSync(basePath)) {
      if (!fs.existsSync(masterPath)) return;
      await fs.promises.copyFile(masterPath, basePath);
    }

    const [base, subs, mediaRow] = await Promise.all([
      fs.promises.readFile(basePath, "utf8"),
      this.db.all<{ id: string; lang: string; label: string }>(
        `SELECT id, lang, label FROM local_subtitles WHERE file_id = $1 ORDER BY position, created_at`,
        [fileId],
      ),
      this.db.one<{ media_info: MediaInfo | null }>(
        `SELECT media_info FROM local_media_files WHERE id = $1`,
        [fileId],
      ),
    ]);

    // During the encode itself `media_info` isn't stored yet; the labels for
    // that first build come from the probe, passed through `pendingInfo`.
    const info = this.pendingInfo.get(fileId) ?? mediaRow?.media_info ?? null;
    const text = buildMaster(base, {
      subtitles: subs,
      audioLabels: (info?.audio ?? []).map((a) => a.label),
    });

    // Write-then-rename so a player fetching the manifest mid-rebuild gets the
    // old one or the new one, never half of either.
    const tmp = `${masterPath}.tmp`;
    await fs.promises.writeFile(tmp, text);
    await fs.promises.rename(tmp, masterPath);
  }

  // ── Thumbnails ────────────────────────────────────────────

  /**
   * Sprite sheets (10×10 frames of 160px) plus `thumbs.vtt` indexing them, for
   * the seek bar's hover preview. Every frame is decoded: keyframe-only
   * decoding (`-skip_frame nokey`) is much faster but starves the `fps` filter
   * on sources with a long GOP, which left most of the sheet black — a preview
   * that is wrong is worse than the extra minutes this costs on a long film.
   */
  private async generateThumbnails(
    fileId: string,
    inputPath: string,
    info: MediaInfo,
    onChild?: (child: ChildProcess) => void,
  ): Promise<void> {
    if (!info.video || info.durationSeconds < 5) return;

    const dir = thumbsDirFor(fileId);
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    fs.mkdirSync(dir, { recursive: true });

    const interval = thumbInterval(info.durationSeconds);
    const thumbH = thumbHeight(info.video.width, info.video.height);

    await run("ffmpeg", [
      "-y", "-nostats",
      "-i", inputPath,
      "-an", "-sn",
      "-vf", `fps=1/${interval},scale=${THUMB_WIDTH}:${thumbH},tile=${THUMB_COLS}x${THUMB_ROWS}`,
      "-qscale:v", "6",
      `${dir}/sprite_%d.jpg`,
    ], undefined, onChild);

    const { vtt, sheets } = buildThumbsVtt({
      durationSeconds: info.durationSeconds,
      interval,
      thumbH,
    });
    if (!fs.existsSync(`${dir}/sprite_${sheets}.jpg`) && !fs.existsSync(`${dir}/sprite_1.jpg`)) {
      throw new Error("ffmpeg wrote no sprite sheet");
    }
    await fs.promises.writeFile(`${dir}/thumbs.vtt`, vtt);
  }

  private async runJob(job: Job): Promise<void> {
    const { fileId, inputPath } = job;

    this.current = { fileId, stage: "probing", child: null };
    const track = (child: ChildProcess): void => {
      if (this.current?.fileId === fileId) this.current.child = child;
    };
    const stage = (next: JobStage): void => {
      if (this.current?.fileId === fileId) this.current.stage = next;
    };
    // A kill ends the process with a non-zero exit, which `run` reports as an
    // error; the flag is what tells a cancel from a genuine failure.
    const checkCancelled = (): void => {
      if (this.cancelled.has(fileId)) throw new CancelledError();
    };

    await this.db.query(
      `UPDATE local_media_files SET status = 'transcoding', error = NULL, updated_at = now() WHERE id = $1`,
      [fileId],
    );

    try {
      // Fails fast on a non-media file before any encode work starts, and
      // gives us `duration_seconds` plus the two facts the ladder is built
      // from for free.
      const probe = await probeInput(inputPath, track);
      checkCancelled();
      if (probe === null) {
        throw new Error("ffprobe could not read a duration — is this a valid video file?");
      }
      const { durationSeconds, info } = probe;
      const audio = info.audio;
      this.pendingInfo.set(fileId, info);

      const outDir = hlsDirFor(fileId);
      // A retry re-encodes into the same directory. The rung set depends on
      // the source's height, so a previous run may have written variant
      // directories this one won't — left alone they'd stay listed in nothing
      // but still occupy disk, and a half-written segment from a crashed run
      // would sit alongside the new ones under the same name.
      await fs.promises.rm(outDir, { recursive: true, force: true }).catch(() => {});
      fs.mkdirSync(outDir, { recursive: true });
      const masterPath = masterPlaylistPathFor(fileId);
      const basePath = baseMasterPathFor(fileId);

      const rungs = rungsFor(probe.height);

      // Always transcodes (never stream-copies) for MVP robustness — detecting
      // "already H.264+AAC, safe to copy" is a later optimization, and a
      // stream copy could not produce a ladder anyway. Everything else here is
      // about accepting *whatever ffmpeg can decode* — an upload is not just
      // mp4/H.264, it's routinely an mkv rip carrying HEVC, VP9, multiple
      // audio tracks and a subtitle stream — and turning all of that into one
      // predictable output rather than failing on the first file that isn't a
      // "plain" mp4:
      //   - The `-filter_complex` graph maps only `0:v:0`, and the audio maps
      //     below only `0:a:0`. Without an explicit map, a file with
      //     commentary tracks or embedded subtitles (mkv routinely has both)
      //     can make ffmpeg's automatic stream selection feed the hls muxer a
      //     stream it can't take at all. Audio is mapped from the probed track
      //     list rather than an optional `0:a:0?`: a `-var_stream_map` naming
      //     an audio stream that doesn't exist is a hard error, so a silent
      //     source is detected up front and mapped video-only instead.
      //   - Every audio track (up to 8) is encoded ONCE and published as an
      //     alternate-audio rendition shared by every rung, not re-encoded per
      //     rung: that is what lets a viewer pick a language without changing
      //     quality, and it removes two of three AAC encodes.
      //   - `-pix_fmt yuv420p` normalizes whatever the source decodes to.
      //     10-bit HEVC ("Main10") and VP9 profile 2 rips are common, and
      //     libx264's default build only encodes 8-bit 4:2:0 — left alone,
      //     these fail at the *encode* step with a codec that looks
      //     perfectly fine to ffprobe, which is the single most common
      //     "some files just don't work" report for a pipeline like this.
      //   - `-ac 2` downmixes anything wider than stereo (5.1/7.1 AC3, DTS,
      //     TrueHD...). ffmpeg's native `aac` encoder is unreliable above
      //     stereo and can reject uncommon channel layouts outright; this
      //     trades surround sound for "encodes successfully everywhere".
      //   - `-fflags +genpts` regenerates presentation timestamps for
      //     sources with broken/missing PTS, which shows up more often in
      //     older AVI/re-muxed files than in "clean" mp4s.
      //   - `-max_muxing_queue_size 1024` avoids a spurious "Too many
      //     packets buffered for output stream" abort that a handful of
      //     legitimately-decodable files trigger. Raised from the previous
      //     value's single output to cover several muxers at once.
      //
      // The ladder's own arguments, per rung `i`:
      //   - `-force_key_frames expr:gte(t,n_forced*SEGMENT_SECONDS)` plus
      //     `-sc_threshold 0` is what makes `-hls_time` mean anything. The
      //     muxer can only split on a keyframe, so with libx264's default
      //     250-frame GOP the old six-second request produced ten-second
      //     segments. The expression form is used rather than `-g <fps*4>`
      //     because it is frame-rate agnostic and survives a variable-frame-
      //     rate source, where a fixed GOP count drifts. `-sc_threshold 0`
      //     stops scene-cut detection inserting *extra* keyframes, which
      //     would leave the rungs cut at different points — a client
      //     switching variants mid-stream needs the segment boundaries to
      //     line up.
      //   - `-maxrate`/`-bufsize` bound each rung. CRF on its own is
      //     unbounded: a high-motion scene at CRF 21 peaks far above its
      //     average, and that peak is exactly when a marginal client stalls.
      //     `bufsize` = 2x `maxrate` is the usual VBV window — a second of
      //     slack, enough that the cap doesn't visibly flatten quality.
      //   - `-profile:v`/`-level` keep every rung inside what a hardware
      //     decoder will accept (see `Rung`).
      const args: string[] = [
        "-y",
        // Machine-readable progress on stdout instead of the human stats
        // line on stderr: this is what drives the admin page's "Processing
        // 42%" bar, and it leaves stderr holding nothing but real errors.
        "-progress", "pipe:1",
        "-nostats",
        "-fflags", "+genpts",
        "-i", inputPath,
        "-filter_complex", filterGraph(rungs, probe.videoRelIndex),
      ];

      for (let i = 0; i < rungs.length; i++) args.push("-map", `[v${i}o]`);
      for (let j = 0; j < audio.length; j++) args.push("-map", `0:a:${j}`);

      args.push(
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-pix_fmt", "yuv420p",
        "-sc_threshold", "0",
        "-force_key_frames", `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
      );

      rungs.forEach((rung, i) => {
        args.push(
          `-crf:v:${i}`, String(rung.crf),
          `-maxrate:v:${i}`, `${rung.maxrateK}k`,
          `-bufsize:v:${i}`, `${rung.maxrateK * 2}k`,
          `-profile:v:${i}`, rung.profile,
          `-level:v:${i}`, rung.level,
        );
      });

      if (audio.length) args.push("-c:a", "aac", "-ac", "2", "-b:a", `${AUDIO_KBPS}k`);

      // `%v` in both output paths expands to each variant's `name:` from the
      // stream map, so a rung lands in its own `<outDir>/1080p/` directory and
      // the master playlist that references them stays at `<outDir>/
      // master.m3u8` — the exact path `LocalProvider.getVideo` already hands
      // out, so the URL a client plays is unchanged by this.
      args.push(
        "-max_muxing_queue_size", "1024",
        "-f", "hls",
        "-hls_time", String(SEGMENT_SECONDS),
        "-hls_playlist_type", "vod",
        "-hls_list_size", "0",
        // Tells a player every segment can be decoded without the one before
        // it, which is what lets it switch rungs at any boundary rather than
        // only at the start.
        "-hls_flags", "independent_segments",
        "-hls_segment_filename", `${outDir}/%v/seg_%05d.ts`,
        "-master_pl_name", "master.base.m3u8",
        "-var_stream_map",
        buildVarStreamMap(rungs.map((r) => r.name), audio),
        `${outDir}/%v/index.m3u8`,
      );

      stage("encoding");
      await run("ffmpeg", args, (chunk) => {
        const seconds = parseProgressSeconds(chunk);
        if (seconds !== null && durationSeconds > 0) {
          const percent = Math.min(99, Math.round((seconds / durationSeconds) * 100));
          this.progress.set(fileId, percent);
        }
      }, track);
      checkCancelled();

      // ffmpeg exits 0 having written variant playlists but no master if the
      // stream map is degenerate, and `getVideo` hands out `master.m3u8` — a
      // missing file there would surface to a viewer as a manifest 404 rather
      // than as a failed transcode the admin page can show.
      if (!fs.existsSync(basePath)) {
        throw new Error("ffmpeg finished without writing a master playlist");
      }

      // Best-effort extras: a broken subtitle stream or a source ffmpeg can't
      // thumbnail must never cost the admin an otherwise good encode.
      stage("subtitles");
      await this.extractSubtitles(fileId, inputPath, info, track).catch((err) =>
        console.warn(`local-provider subtitles skipped for ${fileId}:`, err?.message ?? err),
      );
      checkCancelled();
      stage("thumbnails");
      await this.generateThumbnails(fileId, inputPath, info, track).catch((err) =>
        console.warn(`local-provider thumbnails skipped for ${fileId}:`, err?.message ?? err),
      );
      checkCancelled();
      stage("finishing");
      await this.rebuildMaster(fileId);

      const sizeBytes = await fs.promises.stat(inputPath).then((st) => st.size).catch(() => null);
      await this.db.query(
        `UPDATE local_media_files
            SET status = 'ready', duration_seconds = $2, error = NULL,
                media_info = $3, size_bytes = COALESCE(size_bytes, $4), updated_at = now()
          WHERE id = $1`,
        [fileId, durationSeconds, JSON.stringify(info), sizeBytes],
      );

      // Only needed for this one encode once it has succeeded — keeping it
      // around would be an ever-growing copy of every upload on top of its
      // HLS output. Kept on failure (see catch below) so "retry" has
      // something to re-encode.
      await fs.promises.rm(originalDirFor(fileId), { recursive: true, force: true }).catch(() => {});
    } catch (err) {
      const wasCancelled = this.cancelled.has(fileId);
      const message = wasCancelled
        ? new CancelledError().message
        : err instanceof Error ? err.message : String(err);
      if (!wasCancelled) console.error(`local-provider transcode failed for file ${fileId}:`, message);
      // A silent cancel means the row is being deleted; nothing to record.
      if (!this.silentCancel.has(fileId)) {
        await this.db.query(
          `UPDATE local_media_files SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`,
          [fileId, message.slice(0, 2000)],
        );
      }
    } finally {
      this.current = null;
      this.cancelled.delete(fileId);
      this.silentCancel.delete(fileId);
      // The row's `status` is the durable answer from here on; a stale 87%
      // left in the map would keep the admin page drawing a progress bar
      // over a file that is already ready or failed.
      this.progress.delete(fileId);
      this.pendingInfo.delete(fileId);
    }
  }
}
