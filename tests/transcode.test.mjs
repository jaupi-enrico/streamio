#!/usr/bin/env node
/**
 * End-to-end test of the transcoder's track handling (`services/transcode.service.ts`),
 * run against real ffmpeg with an in-memory stand-in for the database.
 *
 * It builds a short synthetic clip carrying TWO audio tracks (Italian, English)
 * and one text subtitle track. The point here is the part that only
 * fails against a real ffmpeg: whether `-var_stream_map` with an audio group is
 * accepted, whether the master really lists both languages, and whether the
 * subtitle and seek-thumbnail passes leave playable files behind. A pipeline
 * that quietly drops a track still exits 0, which is why this asserts on the
 * output instead of on the exit code.
 *
 * Usage:   npm run test:transcode        (needs ffmpeg + ffprobe on PATH)
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n      ${detail}`}`);
  if (!ok) failures++;
}

for (const bin of ["ffmpeg", "ffprobe"]) {
  if (spawnSync(bin, ["-version"]).status !== 0) {
    console.log(`SKIP  ${bin} not found on PATH`);
    process.exit(0);
  }
}

// The storage module resolves its directories from process.cwd() at import
// time, so move into a scratch dir *before* importing anything from dist.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "streamio-transcode-"));
const repo = process.cwd();
process.chdir(work);

const { TranscodeService } = await import(path.join(repo, "dist/services/transcode.service.js"));
const storage = await import(path.join(repo, "dist/services/local-media-storage.js"));
storage.ensureLocalMediaDirs();

// ── Source clip ──────────────────────────────────────────────
const srt = path.join(work, "in.srt");
fs.writeFileSync(
  srt,
  "1\n00:00:01,000 --> 00:00:03,000\nCiao\n\n2\n00:00:04,000 --> 00:00:06,000\nHello\n",
);
const clip = path.join(work, "clip.mkv");
const make = spawnSync("ffmpeg", [
  "-y", "-v", "error",
  "-f", "lavfi", "-i", "testsrc=duration=25:size=640x360:rate=25",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=25",
  "-f", "lavfi", "-i", "sine=frequency=880:duration=25",
  "-i", srt,
  "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s",
  "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-c:s", "srt",
  "-metadata:s:a:0", "language=ita", "-metadata:s:a:1", "language=eng",
  "-metadata:s:s:0", "language=ita",
  clip,
]);
check("synthetic clip created", make.status === 0, String(make.stderr));

// ── In-memory database ───────────────────────────────────────
const subtitles = [];
const statusLog = []; // [fileId, status, error] for every failed/ready write
let stuckRows = [];
const files = new Map();
let settle;
const done = new Promise((resolve) => (settle = resolve));
const db = {
  async query(sql, params = []) {
    if (/SET status = 'ready'/.test(sql)) {
      files.set("ready", { duration: params[1], info: JSON.parse(params[2]) });
      settle("ready");
    } else if (/SET status = 'failed'/.test(sql)) {
      statusLog.push([params[0], "failed", params[1]]);
      files.set("failed", params[1]);
      settle("failed");
    } else if (/DELETE FROM local_subtitles WHERE id/.test(sql)) {
      const i = subtitles.findIndex((s) => s.id === params[0]);
      if (i >= 0) subtitles.splice(i, 1);
    }
    return { rows: [] };
  },
  async one(sql, params = []) {
    if (/INSERT INTO local_subtitles/.test(sql)) {
      const row = { id: randomUUID(), file_id: params[0], lang: params[1], label: params[2], position: params[3] ?? subtitles.length };
      subtitles.push(row);
      return { id: row.id };
    }
    if (/SELECT duration_seconds FROM local_media_files/.test(sql)) {
      return files.has("ready") ? { duration_seconds: files.get("ready").duration } : null;
    }
    if (/SELECT media_info FROM local_media_files/.test(sql)) {
      return files.has("ready") ? { media_info: files.get("ready").info } : null;
    }
    return null;
  },
  async all(sql, params = []) {
    if (/DELETE FROM local_subtitles WHERE id = \$1 AND file_id/.test(sql)) {
      const i = subtitles.findIndex((x) => x.id === params[0]);
      return i >= 0 ? subtitles.splice(i, 1).map((x) => ({ id: x.id })) : [];
    }
    if (/FROM local_media_files WHERE status IN/.test(sql)) return stuckRows;
    if (/DELETE FROM local_subtitles/.test(sql)) return [];
    if (/SELECT id, lang, label FROM local_subtitles/.test(sql)) return subtitles.slice();
    return [];
  },
};

// ── Run ──────────────────────────────────────────────────────
const fileId = randomUUID();
const service = new TranscodeService(db);
service.enqueue(fileId, clip);
const outcome = await Promise.race([
  done,
  new Promise((r) => setTimeout(() => r("timeout"), 180_000)),
]);
check("transcode reaches ready", outcome === "ready", String(files.get("failed") ?? outcome));

const hls = storage.hlsDirFor(fileId);
const master = fs.existsSync(`${hls}/master.m3u8`) ? fs.readFileSync(`${hls}/master.m3u8`, "utf8") : "";

const audioLines = master.split("\n").filter((l) => l.includes("TYPE=AUDIO"));
check("master lists two audio renditions", audioLines.length === 2, master);
check("audio languages are normalized to two letters",
  audioLines.some((l) => l.includes('LANGUAGE="it"')) && audioLines.some((l) => l.includes('LANGUAGE="en"')),
  audioLines.join("\n"));
check("audio renditions carry real labels, not placeholders",
  audioLines.some((l) => l.includes('NAME="Italian"')) && audioLines.some((l) => l.includes('NAME="English"')),
  audioLines.join("\n"));
check("exactly one audio rendition is the default",
  audioLines.filter((l) => l.includes("DEFAULT=YES")).length === 1, audioLines.join("\n"));
check("every rung references the audio group",
  master.split("\n").filter((l) => l.startsWith("#EXT-X-STREAM-INF")).every((l) => l.includes('AUDIO="group_aud"')), master);

const subLines = master.split("\n").filter((l) => l.includes("TYPE=SUBTITLES"));
check("master lists the extracted subtitle", subLines.length === 1, master);
check("rungs reference the subtitle group",
  master.split("\n").filter((l) => l.startsWith("#EXT-X-STREAM-INF")).every((l) => l.includes('SUBTITLES="subs"')), master);
if (subtitles[0]) {
  const vtt = `${hls}/subs/${subtitles[0].id}.vtt`;
  check("subtitle .vtt holds the cue text", fs.existsSync(vtt) && fs.readFileSync(vtt, "utf8").includes("Ciao"));
  // ffmpeg's TS output starts ~1.4s into the PTS timeline; without this header
  // every subtitle shows that much early.
  const vttText = fs.existsSync(vtt) ? fs.readFileSync(vtt, "utf8") : "";
  const map = vttText.match(/^WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:(\d+),LOCAL:00:00:00\.000\n/);
  check("subtitle .vtt maps its timeline to the stream's PTS start", map && Number(map[1]) > 0, vttText.slice(0, 120));
  check("subtitle playlist exists", fs.existsSync(`${hls}/subs/${subtitles[0].id}.m3u8`));
} else {
  check("a subtitle row was recorded", false);
}

check("thumbs.vtt written", fs.existsSync(`${hls}/thumbs/thumbs.vtt`));
check("first sprite sheet written", fs.existsSync(`${hls}/thumbs/sprite_1.jpg`));
const thumbsVtt = fs.existsSync(`${hls}/thumbs/thumbs.vtt`) ? fs.readFileSync(`${hls}/thumbs/thumbs.vtt`, "utf8") : "";
check("thumbs.vtt cues use #xywh", /sprite_1\.jpg#xywh=0,0,160,\d+/.test(thumbsVtt), thumbsVtt.slice(0, 200));

// Every cell the VTT points at must hold a real frame. A sheet that is mostly
// black still has a valid VTT and a valid JPEG, so only pixels can tell.
{
  const cues = [...thumbsVtt.matchAll(/(sprite_\d+\.jpg)#xywh=(\d+),(\d+),(\d+),(\d+)/g)];
  const brightness = (m) => {
    const r = spawnSync("ffmpeg", [
      "-v", "error", "-i", `${hls}/thumbs/${m[1]}`,
      "-vf", `crop=${m[4]}:${m[5]}:${m[2]}:${m[3]},scale=1:1`,
      "-f", "rawvideo", "-pix_fmt", "gray", "-",
    ]);
    return r.stdout?.[0] ?? -1;
  };
  const blank = cues.filter((m) => brightness(m) < 15).length;
  check("every thumbnail cell shows a frame, not black", cues.length > 0 && blank === 0,
    `${blank} of ${cues.length} cells are black`);
}

const info = files.get("ready")?.info;
check("media_info records both audio tracks", info?.audio?.length === 2, JSON.stringify(info?.audio));
check("media_info records the text subtitle", info?.subtitles?.[0]?.text === true, JSON.stringify(info?.subtitles));

// Every rung's own playlist must really exist and be non-empty.
const variants = fs.readdirSync(hls).filter((d) => fs.existsSync(`${hls}/${d}/index.m3u8`));
check("rung and audio variant playlists were written", variants.length >= 2, variants.join(","));

// ── Sidecar upload + removal rebuild the master ──────────────
if (outcome === "ready") {
  const extra = path.join(work, "extra.srt");
  fs.writeFileSync(extra, "1\n00:00:01,000 --> 00:00:02,000\nBonjour\n");
  const added = await service.addSubtitleFile(fileId, extra, "fra", "French");
  const after = fs.readFileSync(`${hls}/master.m3u8`, "utf8");
  check("uploaded subtitle appears in the master",
    after.includes('NAME="French"') && after.includes('LANGUAGE="fr"'), after);
  check("uploaded subtitle is listed once, not duplicated",
    after.split("\n").filter((l) => l.includes("TYPE=SUBTITLES")).length === 2, after);

  const removed = await service.removeSubtitle(fileId, added.id);
  const final = fs.readFileSync(`${hls}/master.m3u8`, "utf8");
  check("removing it takes it out of the master again", removed && !final.includes("French"), final);
  check("its files are deleted", !fs.existsSync(`${hls}/subs/${added.id}.vtt`));
}

// ── Queue controls ───────────────────────────────────────────
// A longer 720p clip so the encode is still running when we cancel it.
const longClip = path.join(work, "long.mkv");
const makeLong = spawnSync("ffmpeg", [
  "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=300:size=1280x720:rate=25",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=300",
  "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", longClip,
]);
check("long clip created", makeLong.status === 0, String(makeLong.stderr));

const [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
statusLog.length = 0;
service.enqueue(a, longClip);
service.enqueue(a, longClip); // a repeat must not queue it twice
service.enqueue(b, longClip);
service.enqueue(c, longClip);
service.enqueue(d, longClip);

let q = service.getQueue();
check("first file is running, the rest wait", q.running?.fileId === a && q.queued.length === 3,
  JSON.stringify(q));
check("a repeated enqueue is ignored", q.queued.filter((x) => x.fileId === a).length === 0);

check("prioritize moves a queued file to the front", service.prioritize(d) === true &&
  service.getQueue().queued[0].fileId === d);
check("prioritize refuses a file that isn't waiting", service.prioritize(randomUUID()) === false);

check("cancelling a queued file removes it", (await service.cancel(c)) === "queued" &&
  !service.has(c));
check("a cancelled queued file is recorded as cancelled",
  statusLog.some(([id, , err]) => id === c && /Cancelled/.test(err)), JSON.stringify(statusLog));

// Let ffmpeg actually start so there is a process to kill.
await new Promise((r) => setTimeout(r, 2500));
check("the running job reports a stage", ["probing", "encoding"].includes(service.getQueue().running?.stage),
  JSON.stringify(service.getQueue().running));
const t0 = Date.now();
check("cancelling the running job kills it", (await service.cancel(a)) === "running");
check("…and does so promptly, not after the whole encode", Date.now() - t0 < 8000, `${Date.now() - t0}ms`);
check("the killed job is recorded as cancelled, not as an ffmpeg failure",
  statusLog.some(([id, , err]) => id === a && /Cancelled/.test(err) && !/ffmpeg|Error/i.test(err)),
  JSON.stringify(statusLog));

// The queue moves on to the next file once the cancelled one is gone.
await new Promise((r) => setTimeout(r, 500));
check("the queue advances after a cancel", service.getQueue().running?.fileId === d,
  JSON.stringify(service.getQueue()));

// Silent cancel (a title being deleted) must not write to the row.
statusLog.length = 0;
await service.cancel(d, { silent: true });
await service.cancel(b, { silent: true });
check("a silent cancel leaves the row alone", statusLog.length === 0, JSON.stringify(statusLog));
check("nothing is left queued or running", service.getQueue().running === null && service.getQueue().queued.length === 0,
  JSON.stringify(service.getQueue()));

// ── Boot recovery ────────────────────────────────────────────
const orphan = randomUUID();
const alive = randomUUID();
fs.mkdirSync(storage.originalDirFor(alive), { recursive: true });
fs.copyFileSync(clip, `${storage.originalDirFor(alive)}/clip.mkv`);
stuckRows = [{ id: orphan }, { id: alive }];
statusLog.length = 0;
const resumed = await service.resumeStuck();
check("resumeStuck re-enqueues files whose original survives", resumed === 1 && service.has(alive),
  `resumed=${resumed}`);
check("resumeStuck fails files whose original is gone",
  statusLog.some(([id, , err]) => id === orphan && /original upload is gone/.test(err)), JSON.stringify(statusLog));
await service.cancel(alive, { silent: true });

fs.rmSync(work, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
