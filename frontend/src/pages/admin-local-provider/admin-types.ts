import { formatNumber, t } from "../../lib/i18n";

/** Shapes of the admin API's newer endpoints (queue, stats, file details),
 *  plus the formatters the panels share. */

export interface QueueEntry {
  fileId: string;
  name: string;
  sizeBytes: number | null;
  durationSeconds: number | null;
}

export type JobStage = "probing" | "encoding" | "subtitles" | "thumbnails" | "finishing";

export interface QueueResponse {
  running: (QueueEntry & { stage: JobStage; percent: number | null }) | null;
  queued: QueueEntry[];
}

export interface StatsResponse {
  movies: number;
  shows: number;
  files: { ready: number; working: number; failed: number };
  playableSeconds: number;
  hlsBytes: number;
  originalsBytes: number;
  disk: { freeBytes: number; totalBytes: number } | null;
  queue: { running: boolean; waiting: number };
}

export interface AudioTrack {
  codec: string;
  language: string;
  title: string | null;
  label: string;
  channels: number | null;
  default: boolean;
}

export interface SubtitleStream {
  codec: string;
  language: string;
  title: string | null;
  label: string;
  /** False for a bitmap track the server can't convert. */
  text: boolean;
}

export interface MediaInfo {
  container: string | null;
  durationSeconds: number;
  bitrateKbps: number | null;
  video: { codec: string; width: number; height: number; fps: number | null; pixFmt: string | null; bitrateKbps: number | null } | null;
  audio: AudioTrack[];
  subtitles: SubtitleStream[];
}

export interface SubtitleRow {
  id: string;
  lang: string;
  label: string;
  source: "embedded" | "upload";
}

export interface FileDetail {
  id: string;
  original_filename: string;
  status: "pending" | "transcoding" | "ready" | "failed";
  error: string | null;
  duration_seconds: number | null;
  media_info: MediaInfo | null;
  /** pg returns bigint as a string. */
  size_bytes: string | number | null;
  subtitles: SubtitleRow[];
  progress: number | null;
}

export const stageLabel = (stage: JobStage): string => t(`lib.queue.stage.${stage}`);

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (!Number.isFinite(seconds as number) || (seconds ?? 0) <= 0) return "";
  const h = Math.floor((seconds as number) / 3600);
  const m = Math.round(((seconds as number) % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

/** Total playable time: minutes under an hour, hours (one decimal under 10) above. */
export function formatHours(seconds: number): string {
  if (!seconds) return t("lib.stats.minutes", { n: 0 });
  if (seconds < 3600) return t("lib.stats.minutes", { n: Math.max(1, Math.round(seconds / 60)) });
  const h = seconds / 3600;
  return t("lib.stats.hours", { n: h >= 10 ? Math.round(h) : formatNumber(Number(h.toFixed(1))) });
}

/** "2 ch" → "Stereo", "6" → "5.1", else "N ch". */
export function channelLabel(channels: number | null): string {
  if (channels == null) return "";
  if (channels === 1) return "Mono";
  if (channels === 2) return "Stereo";
  if (channels === 6) return "5.1";
  if (channels === 8) return "7.1";
  return `${channels} ch`;
}
