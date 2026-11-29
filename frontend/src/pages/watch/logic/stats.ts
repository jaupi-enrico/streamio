/**
 * The "playback stats" overlay: what is actually being played and how healthy
 * the connection is. Pure — it reads small structural views of the <video> and
 * the hls.js instance, so it is testable without either.
 */

export interface StatsVideo {
  videoWidth: number;
  videoHeight: number;
  currentTime: number;
  playbackRate: number;
  buffered: { length: number; start(i: number): number; end(i: number): number };
  getVideoPlaybackQuality?: () => { droppedVideoFrames: number; totalVideoFrames: number };
}

export interface StatsHls {
  levels: { width?: number; height?: number; bitrate?: number; name?: string }[];
  currentLevel: number;
  /** -1 while hls.js chooses (Auto). */
  loadLevel?: number;
  autoLevelEnabled: boolean;
  bandwidthEstimate: number;
  audioTrack: number;
  audioTracks: { name?: string; lang?: string }[];
  subtitleTrack: number;
  subtitleTracks: { name?: string; lang?: string }[];
}

export interface StatsInput {
  video: StatsVideo;
  hls: StatsHls | null;
  /** Streamed through this server's proxy rather than straight from the source. */
  viaProxy: boolean;
}

export type StatsRow = [label: string, value: string];

/** 2_800_000 → "2.8 Mb/s"; unknown → "—". */
export function formatBitrate(bitsPerSecond: number | null | undefined): string {
  if (!bitsPerSecond || !Number.isFinite(bitsPerSecond) || bitsPerSecond <= 0) return "—";
  if (bitsPerSecond >= 1_000_000) return `${(bitsPerSecond / 1_000_000).toFixed(1)} Mb/s`;
  return `${Math.round(bitsPerSecond / 1000)} kb/s`;
}

/** Seconds of video already buffered ahead of `currentTime` (0 outside any range). */
export function bufferAhead(buffered: StatsVideo["buffered"], currentTime: number): number {
  for (let i = 0; i < buffered.length; i++) {
    if (currentTime >= buffered.start(i) - 0.05 && currentTime <= buffered.end(i)) {
      return Math.max(0, buffered.end(i) - currentTime);
    }
  }
  return 0;
}

const trackName = (t: { name?: string; lang?: string } | undefined): string => t?.name || t?.lang || "—";

export function collectStats({ video, hls, viaProxy }: StatsInput): StatsRow[] {
  const rows: StatsRow[] = [];

  rows.push([
    "Resolution",
    video.videoWidth && video.videoHeight ? `${video.videoWidth}×${video.videoHeight}` : "—",
  ]);

  if (hls) {
    const playing = hls.levels[hls.currentLevel];
    rows.push(["Quality", `${playing?.height ? `${playing.height}p` : "—"}${hls.autoLevelEnabled ? " (auto)" : " (manual)"}`]);
    rows.push(["Stream bitrate", formatBitrate(playing?.bitrate)]);
    rows.push(["Connection", formatBitrate(hls.bandwidthEstimate)]);
  } else {
    rows.push(["Stream", "single file (no quality levels)"]);
  }

  rows.push(["Buffer", `${bufferAhead(video.buffered, video.currentTime).toFixed(1)} s`]);

  const quality = video.getVideoPlaybackQuality?.();
  if (quality) rows.push(["Dropped frames", `${quality.droppedVideoFrames} / ${quality.totalVideoFrames}`]);

  if (hls && hls.audioTracks.length) rows.push(["Audio", trackName(hls.audioTracks[hls.audioTrack])]);
  if (hls && hls.subtitleTracks.length) {
    rows.push(["Subtitles", hls.subtitleTrack >= 0 ? trackName(hls.subtitleTracks[hls.subtitleTrack]) : "off"]);
  }

  rows.push(["Speed", `${video.playbackRate}×`]);
  rows.push(["Delivery", viaProxy ? "via server proxy" : "direct"]);
  return rows;
}
