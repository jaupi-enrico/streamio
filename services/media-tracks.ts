// media-tracks.ts
//
// The pure half of the track/thumbnail work around an HLS package: language
// tags, labels, and the text of the playlists/VTT files the transcoder writes
// next to ffmpeg's own output. Nothing here touches the disk, the database or
// ffmpeg, so `tests/media-tracks.test.mjs` can cover it without any of them.

/** ISO 639-2 (what mkv/mp4 muxers write) → the two-letter tag a browser's
 *  `navigator.language` and our `preferred_lang` preference use. Anything not
 *  listed is passed through unchanged rather than guessed at. */
const LANG_3_TO_2: Record<string, string> = {
  eng: "en", ita: "it", spa: "es", fre: "fr", fra: "fr", ger: "de", deu: "de",
  por: "pt", rus: "ru", jpn: "ja", kor: "ko", chi: "zh", zho: "zh", ara: "ar",
  hin: "hi", tur: "tr", pol: "pl", nld: "nl", dut: "nl", swe: "sv", nor: "no",
  dan: "da", fin: "fi", ell: "el", gre: "el", heb: "he", ces: "cs", cze: "cs",
  hun: "hu", ron: "ro", rum: "ro", ukr: "uk", vie: "vi", tha: "th", ind: "id",
  cat: "ca",
};

/** "und" for an absent or undetermined tag, so a column/attribute is never empty. */
export function normalizeLang(tag: string | null | undefined): string {
  const t = (tag ?? "").trim().toLowerCase();
  if (!t || t === "und" || t === "unk" || t === "mul") return "und";
  return LANG_3_TO_2[t] ?? t;
}

let displayNames: Intl.DisplayNames | null | undefined;
function languageName(lang: string): string | null {
  if (lang === "und") return null;
  if (displayNames === undefined) {
    try {
      displayNames = new Intl.DisplayNames(["en"], { type: "language" });
    } catch {
      displayNames = null;
    }
  }
  try {
    const name = displayNames?.of(lang);
    // DisplayNames echoes an unknown tag back; that is not a name.
    return name && name.toLowerCase() !== lang.toLowerCase() ? name : null;
  } catch {
    return null;
  }
}

/** What a track is called in a player menu: the muxer's title when it says
 *  something the language doesn't ("Commentary"), else the language's name. */
export function trackLabel(
  lang: string,
  title: string | null | undefined,
  fallback: string,
): string {
  const name = languageName(lang);
  const t = (title ?? "").trim();
  if (t && name && !t.toLowerCase().includes(name.toLowerCase())) return `${name} — ${t}`;
  return t || name || fallback;
}

/** Subtitle codecs that are text and so convert to WebVTT. Bitmap formats
 *  (PGS, DVD, DVB) are pictures: showing them needs OCR, which is out of scope,
 *  so they are reported as present-but-not-extracted rather than ignored. */
const TEXT_SUBTITLE_CODECS = new Set([
  "subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text", "subviewer",
  "subviewer1", "microdvd", "sami", "realtext", "jacosub", "mpl2", "stl",
]);
export function isTextSubtitleCodec(codec: string): boolean {
  return TEXT_SUBTITLE_CODECS.has((codec ?? "").toLowerCase());
}

// ── Probe → stored media info ──────────────────────────────────

export interface AudioTrackInfo {
  codec: string;
  language: string;
  title: string | null;
  label: string;
  channels: number | null;
  default: boolean;
}

export interface SubtitleTrackInfo {
  codec: string;
  language: string;
  title: string | null;
  label: string;
  /** False for a bitmap track: listed to the admin, not playable. */
  text: boolean;
}

export interface MediaInfo {
  container: string | null;
  durationSeconds: number;
  bitrateKbps: number | null;
  video: {
    codec: string;
    width: number;
    height: number;
    fps: number | null;
    pixFmt: string | null;
    bitrateKbps: number | null;
  } | null;
  audio: AudioTrackInfo[];
  subtitles: SubtitleTrackInfo[];
}

/** The slice of ffprobe's JSON this module reads. */
export interface ProbeJson {
  format?: { duration?: string; format_name?: string; bit_rate?: string };
  streams?: {
    index?: number;
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
    channels?: number;
    bit_rate?: string;
    avg_frame_rate?: string;
    pix_fmt?: string;
    tags?: { language?: string; title?: string };
    disposition?: { default?: number; attached_pic?: number };
  }[];
}

const MAX_AUDIO_TRACKS = 8;

function kbps(raw: string | undefined): number | null {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n / 1000) : null;
}

function fpsOf(raw: string | undefined): number | null {
  const [a, b] = (raw ?? "").split("/").map(Number);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !b) return null;
  const f = a / b;
  return f > 0 && f < 1000 ? Math.round(f * 100) / 100 : null;
}

/**
 * Reduces ffprobe's output to the stored shape. Streams keep their *relative*
 * order within their own type — the order ffmpeg's `0:a:N` / `0:s:N` map
 * specifiers count in — which is why the arrays here are indexed the same way
 * the encode arguments are.
 *
 * Cover art in an mkv/mp4 is a "video" stream flagged `attached_pic`; it is
 * skipped so a poster is never picked as the film.
 */
export function summarizeProbe(probe: ProbeJson): {
  info: MediaInfo;
  /** `0:v:<n>` for the video the ladder is built from. */
  videoRelIndex: number;
} | null {
  const duration = Number(probe?.format?.duration);
  if (!Number.isFinite(duration)) return null;

  const streams = probe.streams ?? [];
  const videos = streams.filter((s) => s.codec_type === "video");
  const videoRelIndex = Math.max(
    0,
    videos.findIndex((s) => !s.disposition?.attached_pic),
  );
  const video = videos[videoRelIndex];

  const audio: AudioTrackInfo[] = streams
    .filter((s) => s.codec_type === "audio")
    .slice(0, MAX_AUDIO_TRACKS)
    .map((s, i) => {
      const language = normalizeLang(s.tags?.language);
      return {
        codec: s.codec_name ?? "unknown",
        language,
        title: s.tags?.title?.trim() || null,
        label: trackLabel(language, s.tags?.title, `Audio ${i + 1}`),
        channels: s.channels ?? null,
        default: s.disposition?.default === 1,
      };
    });

  const subtitles: SubtitleTrackInfo[] = streams
    .filter((s) => s.codec_type === "subtitle")
    .map((s, i) => {
      const language = normalizeLang(s.tags?.language);
      return {
        codec: s.codec_name ?? "unknown",
        language,
        title: s.tags?.title?.trim() || null,
        label: trackLabel(language, s.tags?.title, `Subtitles ${i + 1}`),
        text: isTextSubtitleCodec(s.codec_name ?? ""),
      };
    });

  return {
    videoRelIndex,
    info: {
      container: probe.format?.format_name?.split(",")[0] ?? null,
      durationSeconds: Math.round(duration),
      bitrateKbps: kbps(probe.format?.bit_rate),
      video: video
        ? {
            codec: video.codec_name ?? "unknown",
            // 1080 when the source doesn't report a height — see the ladder's
            // own `min(H,ih)` scale expression in transcode.service.ts.
            width: Number(video.width) || 0,
            height: Number(video.height) || 1080,
            fps: fpsOf(video.avg_frame_rate),
            pixFmt: video.pix_fmt ?? null,
            bitrateKbps: kbps(video.bit_rate),
          }
        : null,
      audio,
      subtitles,
    },
  };
}

/** Which audio track starts selected: the source's own flag, else the first. */
export function defaultAudioIndex(audio: AudioTrackInfo[]): number {
  const flagged = audio.findIndex((a) => a.default);
  return flagged >= 0 ? flagged : 0;
}

// ── ffmpeg `-var_stream_map` ───────────────────────────────────

/**
 * Video rungs and audio renditions as *separate* variants sharing one audio
 * group: every rung points at the same audio, so audio is encoded once rather
 * than once per rung, and a player can switch audio without changing quality.
 * Each audio rendition's directory is `audio_<j>`; `buildMaster` swaps the
 * placeholder NAME that comes with it for the track's real label.
 */
export function buildVarStreamMap(
  rungNames: string[],
  audio: AudioTrackInfo[],
): string {
  if (!audio.length) return rungNames.map((name, i) => `v:${i},name:${name}`).join(" ");

  const parts = rungNames.map((name, i) => `v:${i},agroup:aud,name:${name}`);
  const def = defaultAudioIndex(audio);
  audio.forEach((a, j) => {
    parts.push(
      `a:${j},agroup:aud,name:audio_${j},language:${a.language},default:${j === def ? "yes" : "no"}`,
    );
  });
  return parts.join(" ");
}

// ── Master playlist ────────────────────────────────────────────

export interface MasterSubtitle {
  id: string;
  lang: string;
  label: string;
}

const attr = (v: string): string => v.replace(/["\r\n]/g, "'");

/**
 * ffmpeg's master, plus the subtitle renditions and real audio labels.
 * Idempotent: any subtitle entries already present are removed first, so
 * adding or deleting a track just calls this again on the same base.
 */
export function buildMaster(
  base: string,
  opts: { subtitles: MasterSubtitle[]; audioLabels: string[] },
): string {
  const lines = base.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let audioSeen = 0;
  let injected = false;

  const mediaLines = opts.subtitles.map(
    (s) =>
      `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${attr(s.label)}",` +
      `LANGUAGE="${attr(s.lang)}",DEFAULT=NO,AUTOSELECT=YES,FORCED=NO,URI="subs/${s.id}.m3u8"`,
  );

  for (let line of lines) {
    if (line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=SUBTITLES")) continue;

    if (line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=AUDIO")) {
      const label = opts.audioLabels[audioSeen++];
      if (label) line = line.replace(/NAME="[^"]*"/, `NAME="${attr(label)}"`);
    }

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      if (!injected) {
        out.push(...mediaLines);
        injected = true;
      }
      line = line.replace(/,SUBTITLES="[^"]*"/, "");
      if (opts.subtitles.length) line += `,SUBTITLES="subs"`;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** A one-segment VOD playlist wrapping a whole `.vtt` — the usual way to list
 *  a subtitle file as an HLS rendition. */
export function buildSubtitlePlaylist(vttFile: string, durationSeconds: number): string {
  const d = Math.max(1, Math.ceil(durationSeconds));
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${d}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXTINF:${d}.000,`,
    vttFile,
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
}

// ── Seek thumbnails ────────────────────────────────────────────

export const THUMB_WIDTH = 160;
export const THUMB_COLS = 10;
export const THUMB_ROWS = 10;

/** Seconds between thumbnails: 10 for a feature, tighter for a short clip so
 *  the seek bar still has something under the cursor. */
export function thumbInterval(durationSeconds: number): number {
  return Math.max(1, Math.min(10, Math.floor(durationSeconds / 20)));
}

/** Even pixel height for `THUMB_WIDTH`-wide frames of a source `w`×`h`. */
export function thumbHeight(w: number, h: number): number {
  if (!w || !h) return 90;
  return Math.max(2, Math.round((THUMB_WIDTH * h) / w / 2) * 2);
}

function vttTime(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const pad = (n: number, l = 2) => String(n).padStart(l, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
}

/** The WebVTT index over the sprite sheets: one cue per interval, each
 *  pointing at a rectangle (`#xywh=`) of `sprite_<n>.jpg`. */
export function buildThumbsVtt(o: {
  durationSeconds: number;
  interval: number;
  thumbH: number;
}): { vtt: string; sheets: number; count: number } {
  const count = Math.max(1, Math.ceil(o.durationSeconds / o.interval));
  const perSheet = THUMB_COLS * THUMB_ROWS;
  const lines = ["WEBVTT", ""];
  for (let i = 0; i < count; i++) {
    const sheet = Math.floor(i / perSheet) + 1;
    const inSheet = i % perSheet;
    const x = (inSheet % THUMB_COLS) * THUMB_WIDTH;
    const y = Math.floor(inSheet / THUMB_COLS) * o.thumbH;
    lines.push(
      `${vttTime(i * o.interval)} --> ${vttTime(Math.min((i + 1) * o.interval, o.durationSeconds))}`,
      `sprite_${sheet}.jpg#xywh=${x},${y},${THUMB_WIDTH},${o.thumbH}`,
      "",
    );
  }
  return { vtt: lines.join("\n"), sheets: Math.ceil(count / perSheet), count };
}
