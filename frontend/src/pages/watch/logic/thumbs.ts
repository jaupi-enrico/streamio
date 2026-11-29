/**
 * Seek-bar hover previews. The server writes `thumbs/thumbs.vtt` next to a
 * local title's `master.m3u8` (services/transcode.service.ts): a WebVTT file
 * whose cues point at rectangles of sprite sheets. Nothing in the stream
 * payload announces it, so the URL is derived from the manifest URL — and a
 * 404 (a file transcoded before thumbnails existed, or any other source)
 * simply means "no previews".
 */

export interface ThumbCue {
  start: number;
  end: number;
  /** Absolute URL of the sprite sheet. */
  url: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** `…/api/local-media/<id>/master.m3u8` → `…/thumbs/thumbs.vtt`, else null. */
export function thumbsUrlFor(manifestUrl: string | null | undefined): string | null {
  if (!manifestUrl) return null;
  try {
    const u = new URL(manifestUrl);
    if (!/\/api\/local-media\/[^/]+\/master\.m3u8$/.test(u.pathname)) return null;
    u.pathname = u.pathname.replace(/master\.m3u8$/, "thumbs/thumbs.vtt");
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

/** "00:01:02.500" or "01:02.500" → seconds. NaN when malformed. */
function parseTimestamp(raw: string): number {
  const parts = raw.trim().split(":");
  if (parts.length < 2 || parts.length > 3) return NaN;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return NaN;
  return parts.length === 3 ? nums[0]! * 3600 + nums[1]! * 60 + nums[2]! : nums[0]! * 60 + nums[1]!;
}

/** Cues of a thumbnails VTT, image URLs resolved against `vttUrl`. Cues that
 *  don't parse are skipped rather than failing the whole file. */
export function parseThumbsVtt(text: string, vttUrl: string): ThumbCue[] {
  const cues: ThumbCue[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const timing = lines[i]!.match(/^(\S+)\s+-->\s+(\S+)/);
    if (!timing) continue;
    const payload = (lines[i + 1] ?? "").trim();
    const m = payload.match(/^(.+?)#xywh=(\d+),(\d+),(\d+),(\d+)$/);
    const start = parseTimestamp(timing[1]!);
    const end = parseTimestamp(timing[2]!);
    if (!m || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    let url: string;
    try {
      url = new URL(m[1]!, vttUrl).toString();
    } catch {
      continue;
    }
    cues.push({ start, end, url, x: +m[2]!, y: +m[3]!, w: +m[4]!, h: +m[5]! });
  }
  return cues;
}

/** The cue covering `t` (binary search; cues are in time order), clamped to
 *  the last one so hovering the very end of the bar still shows a frame. */
export function cueAt(cues: readonly ThumbCue[], t: number): ThumbCue | null {
  if (!cues.length) return null;
  let lo = 0;
  let hi = cues.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cues[mid]!.start <= t) lo = mid;
    else hi = mid - 1;
  }
  return cues[lo]!;
}

/** Fetches and parses a thumbnails VTT. Never throws: no previews is a normal outcome. */
export async function loadThumbs(vttUrl: string, signal?: AbortSignal): Promise<ThumbCue[]> {
  try {
    const res = await fetch(vttUrl, { signal });
    if (!res.ok) return [];
    return parseThumbsVtt(await res.text(), vttUrl);
  } catch {
    return [];
  }
}
