// usage.service.ts
//
// Answers one question for server-up (the service that stops idle containers
// and powers the host off): is this install being used right now? Policy lives
// there; this only reports facts, in server-up's native `serverup` usage
// format ({ inUse, activeSessions, lastActivityAt }).
//
// Everything is in memory. A restart forgets it, which is correct: server-up
// measures idle time from the latest of the reported activity, the last start
// and its own worker start, so an empty report after boot never reads as
// "idle for hours".
//
// Rules (docs/integration-guide.md §9): polls by server-up, health checks and
// other infrastructure never count as activity, and anything that cannot be
// determined is the caller's cue to answer non-200 — never `inUse: false`.

/** A player fetches a segment every few seconds; a paused viewer is still a viewer for this long. */
export const PLAYBACK_WINDOW_MS = 90_000;
/** Chunked uploads arrive back to back; a stalled one is abandoned after this. */
export const UPLOAD_WINDOW_MS = 120_000;

export interface UsageReport {
  inUse: boolean;
  activeSessions: number;
  lastActivityAt?: string;
}

export interface UsageSources {
  /** Open watch-party websocket connections. */
  roomConnections: () => number;
  /** An encode is running or queued. */
  transcodeBusy: () => boolean;
}

export class UsageService {
  private lastActivityMs = 0;
  private lastUploadMs = 0;
  /** client key (ip + user agent) → last segment/manifest request. */
  private viewers = new Map<string, number>();

  constructor(
    private readonly sources: UsageSources,
    private readonly now: () => number = Date.now,
  ) {}

  recordActivity(): void {
    this.lastActivityMs = this.now();
  }

  recordPlayback(clientKey: string): void {
    this.viewers.set(clientKey, this.now());
    if (this.viewers.size > 5000) this.prune();
  }

  recordUpload(): void {
    this.lastUploadMs = this.now();
  }

  private prune(): void {
    const cutoff = this.now() - PLAYBACK_WINDOW_MS;
    for (const [key, seen] of this.viewers) if (seen < cutoff) this.viewers.delete(key);
  }

  getUsage(): UsageReport {
    const now = this.now();
    this.prune();
    const viewers = this.viewers.size;
    const rooms = this.sources.roomConnections();
    const encoding = this.sources.transcodeBusy();
    const uploading = now - this.lastUploadMs < UPLOAD_WINDOW_MS && this.lastUploadMs > 0;

    return {
      inUse: viewers > 0 || rooms > 0 || encoding || uploading,
      // Viewers and watch-party sockets overlap (a room member is also a
      // viewer), so report the larger rather than a double count.
      activeSessions: Math.max(viewers, rooms),
      ...(this.lastActivityMs > 0 ? { lastActivityAt: new Date(this.lastActivityMs).toISOString() } : {}),
    };
  }
}
