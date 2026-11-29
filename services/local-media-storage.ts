// local-media-storage.ts
//
// Where locally-uploaded videos live on disk, mirroring apk-storage.ts's
// convention. Two separate roots, deliberately not nested one inside the
// other:
//
//   - ORIGINALS_DIR holds the raw upload handed to ffmpeg. Never served —
//     an admin's original file (whatever container/codec it happens to be)
//     has no reason to be reachable by URL.
//   - HLS_DIR holds ffmpeg's output (master.m3u8 plus one `<rung>/` directory
//     of index.m3u8 + segments per ABR rung) and is the one
//     directory mounted as `express.static` (see server.ts), at
//     `/api/local-media` — under /api because a reverse proxy in front of an
//     install may only proxy that prefix and 302-redirect everything else,
//     and a redirect carries no CORS header for the player to follow. Segment/manifest
//     filenames are ffmpeg-generated, not user-controlled, so
//     express.static's own traversal protection is enough — no custom
//     range-serving code is needed the way a raw progressive-file provider
//     would have needed one.
import fs from "node:fs";
import path from "node:path";

const LOCAL_MEDIA_DIR = path.join(process.cwd(), "uploads", "local-media");
export const ORIGINALS_DIR = path.join(LOCAL_MEDIA_DIR, "originals");
export const HLS_DIR = path.join(LOCAL_MEDIA_DIR, "hls");

/** Called once at server startup so a missing/broken volume mount fails
 *  loudly at boot rather than on an admin's first upload. */
export function ensureLocalMediaDirs(): void {
  fs.mkdirSync(ORIGINALS_DIR, { recursive: true });
  fs.mkdirSync(HLS_DIR, { recursive: true });
}

export function originalDirFor(fileId: string): string {
  return path.join(ORIGINALS_DIR, fileId);
}

export function hlsDirFor(fileId: string): string {
  return path.join(HLS_DIR, fileId);
}

export function masterPlaylistPathFor(fileId: string): string {
  return path.join(hlsDirFor(fileId), "master.m3u8");
}

/** ffmpeg's own master, kept untouched: `master.m3u8` is rebuilt from it plus
 *  the file's subtitle rows every time a track is added or removed. */
export function baseMasterPathFor(fileId: string): string {
  return path.join(hlsDirFor(fileId), "master.base.m3u8");
}

/** WebVTT files and their one-segment playlists, one pair per subtitle row. */
export function subsDirFor(fileId: string): string {
  return path.join(hlsDirFor(fileId), "subs");
}

/** Seek-bar sprite sheets and their `thumbs.vtt` index. */
export function thumbsDirFor(fileId: string): string {
  return path.join(hlsDirFor(fileId), "thumbs");
}

/** Best-effort recursive removal — used when a title/episode/file is
 *  deleted. Never throws: a leftover directory on disk is a cleanup nit, not
 *  a reason to fail the delete the admin actually asked for. */
export async function removeMediaFiles(fileId: string): Promise<void> {
  await fs.promises.rm(originalDirFor(fileId), { recursive: true, force: true }).catch(() => {});
  await fs.promises.rm(hlsDirFor(fileId), { recursive: true, force: true }).catch(() => {});
}

async function walkSize(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await walkSize(full);
    else if (entry.isFile()) total += await fs.promises.stat(full).then((s) => s.size).catch(() => 0);
  }
  return total;
}

const SIZE_TTL_MS = 60_000;
let sizeCache: { at: number; hls: number; originals: number } | null = null;

/**
 * Bytes on disk for the served HLS output and for originals still waiting to be
 * encoded. A walk over every segment of a large library isn't free, and the
 * admin page asks on every refresh, so the answer is kept for a minute.
 */
export async function mediaDiskUsage(): Promise<{ hlsBytes: number; originalsBytes: number }> {
  if (!sizeCache || Date.now() - sizeCache.at > SIZE_TTL_MS) {
    const [hls, originals] = await Promise.all([walkSize(HLS_DIR), walkSize(ORIGINALS_DIR)]);
    sizeCache = { at: Date.now(), hls, originals };
  }
  return { hlsBytes: sizeCache.hls, originalsBytes: sizeCache.originals };
}

/** Free/total bytes of the volume holding the media, or null where the
 *  platform can't say. */
export async function mediaVolumeSpace(): Promise<{ freeBytes: number; totalBytes: number } | null> {
  try {
    const st = await fs.promises.statfs(LOCAL_MEDIA_DIR);
    return { freeBytes: Number(st.bavail) * Number(st.bsize), totalBytes: Number(st.blocks) * Number(st.bsize) };
  } catch {
    return null;
  }
}
