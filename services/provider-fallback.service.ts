// Backup providers.
//
// An admin can name a backup source for any source. While the source is
// disabled ("blocked"), a title saved under it — watchlist, favourites,
// history, a shared link — is looked up by name on the backup and served in
// its place, so the library doesn't go dark.
//
// Library rows stay `{ provider, show_id }` under the original source and are
// resolved on the fly; nothing is rewritten, so re-enabling the source puts
// everything back exactly as it was.
//
// The blocked source can't be asked what a saved title was called, so every
// successful details fetch leaves a snapshot (`snapshot()`) to search the
// backup with. A title never fetched while its source worked has nothing to
// search by and stays unavailable, as it was before this existed.
import type { Database } from "../database/db.js";
import { SettingsService } from "./settings.service.js";
import {
  bestMatch,
  type CandidateTitle,
  type TitleKind,
  type WantedTitle,
} from "./title-match.js";

/** The slice of `WebPlatformHandler` this service needs — keeps the import one-way. */
export interface FallbackHost {
  db: Database;
  getProviderByName(name: string): unknown;
  isProviderDisabled(slug: string): boolean;
  isAdultProvider(name: string): boolean;
  getShowDetails(provider: string, showId: string): Promise<any>;
  /** Read a title from its source even if the source is disabled. Internal only. */
  captureShow(provider: string, showId: string): Promise<any | null>;
  /** Search without logging it as a user query. */
  searchQuiet(provider: string, query: string): Promise<any[]>;
  /** A cached copy of a show, even a stale one, without touching the source. */
  peekShow(provider: string, showId: string): Promise<any | null>;
}

export interface CaptureState {
  running: boolean;
  total: number;
  done: number;
  captured: number;
  failed: number;
  failedIds: string[];
  startedAt: number;
  finishedAt: number | null;
}

export class FallbackConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FallbackConfigError";
  }
}

export interface FallbackResult {
  show: any;
  /** The provider the title was found on — what the client plays it under from here on. */
  provider: string;
  from: { provider: string; showId: string };
  score: number;
}

/** An unmatched title is searched again after this long (a backup's catalogue changes). */
const NEGATIVE_TTL_MS = 10 * 60 * 1000;

function yearOf(value: unknown): number | null {
  if (!value) return null;
  const d = new Date(value as string);
  const y = d.getUTCFullYear();
  return Number.isFinite(y) && y > 1800 ? y : null;
}

function kindOf(item: any): TitleKind {
  return Array.isArray(item?.seasons) ? "tv" : "movie";
}

function toWanted(row: {
  kind: TitleKind;
  title: string;
  original_title: string | null;
  year: number | null;
  imdb_id: string | null;
}): WantedTitle {
  return {
    kind: row.kind,
    title: row.title,
    originalTitle: row.original_title,
    year: row.year,
    imdbId: row.imdb_id,
  };
}

function toCandidate(item: any): CandidateTitle | null {
  if (!item || !item.id || !item.title) return null;
  return {
    id: String(item.id),
    title: String(item.title),
    originalTitle: item.details?.originalTitle ?? null,
    year: yearOf(item.released),
    kind: kindOf(item),
    imdbId: item.imdbId ?? null,
  };
}

export class ProviderFallbackService {
  private readonly settings: SettingsService;
  private backups = new Map<string, string>();
  private readonly captures = new Map<string, CaptureState>();
  private readonly resolving = new Map<string, Promise<FallbackResult | null>>();

  constructor(private readonly host: FallbackHost) {
    this.settings = new SettingsService(host.db);
  }

  /** Boot-time load; called from `WebServer.start()`, after migrations. */
  async load(): Promise<void> {
    const stored = await this.settings.getProviderFallbacks();
    this.backups = new Map(Object.entries(stored));
  }

  /** Every configured pair, enabled or not — the admin view. */
  configured(): Record<string, string> {
    return Object.fromEntries(this.backups);
  }

  /** The configured backup for a source, whether or not it's currently in use. */
  configuredBackup(slug: string): string | null {
    return this.backups.get(slug) ?? null;
  }

  /**
   * The backup to serve *instead of* this source right now: only while the
   * source is disabled, and only if the backup itself is enabled. One hop, so
   * a backup that is itself disabled never chains onward.
   */
  backupFor(slug: string): string | null {
    const backup = this.backups.get(slug);
    if (!backup || backup === slug) return null;
    if (!this.host.isProviderDisabled(slug)) return null;
    if (!this.host.getProviderByName(backup) || this.host.isProviderDisabled(backup)) return null;
    return backup;
  }

  async set(slug: string, backup: string | null): Promise<void> {
    if (!this.host.getProviderByName(slug)) throw new FallbackConfigError(`Unknown provider: ${slug}`);
    if (backup) {
      if (!this.host.getProviderByName(backup)) throw new FallbackConfigError(`Unknown provider: ${backup}`);
      if (backup === slug) throw new FallbackConfigError("A provider cannot be its own backup");
      // An adult source only gets an adult backup, and the reverse: otherwise a
      // backup would hand a gated title to someone who never opened the gate
      // for it, or push an adult title into an all-ages source's library.
      if (this.host.isAdultProvider(slug) !== this.host.isAdultProvider(backup)) {
        throw new FallbackConfigError("Backup must match the source's 18+ classification");
      }
    }
    await this.settings.setProviderFallback(slug, backup);
    if (backup) this.backups.set(slug, backup);
    else this.backups.delete(slug);
  }

  /** Remember what a title is called while its source still answers. Never throws. */
  async snapshot(provider: string, show: any): Promise<void> {
    try {
      if (!show?.id || !show?.title) return;
      await this.host.db.query(
        `INSERT INTO provider_title_snapshots
           (provider, show_id, kind, title, original_title, year, imdb_id, poster, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (provider, show_id) DO UPDATE SET
           kind = EXCLUDED.kind, title = EXCLUDED.title,
           original_title = EXCLUDED.original_title, year = EXCLUDED.year,
           imdb_id = EXCLUDED.imdb_id, poster = EXCLUDED.poster, updated_at = NOW()`,
        [
          provider,
          String(show.id),
          kindOf(show),
          String(show.title),
          show.details?.originalTitle ?? null,
          yearOf(show.released),
          show.imdbId ?? null,
          show.poster ?? null,
        ],
      );
    } catch (err) {
      console.warn("[fallback] snapshot failed", provider, String((err as Error)?.message ?? err));
    }
  }

  private async wanted(provider: string, showId: string): Promise<WantedTitle | null> {
    const row = await this.host.db.one<{
      kind: TitleKind;
      title: string;
      original_title: string | null;
      year: number | null;
      imdb_id: string | null;
    }>(
      `SELECT kind, title, original_title, year, imdb_id
         FROM provider_title_snapshots WHERE provider = $1 AND show_id = $2`,
      [provider, showId],
    );
    if (row) return toWanted(row);

    // No snapshot: a response cached before this feature existed may still hold it.
    const cached = await this.host.peekShow(provider, showId).catch(() => null);
    if (cached?.title) {
      await this.snapshot(provider, { ...cached, id: cached.id ?? showId });
      return {
        kind: kindOf(cached),
        title: String(cached.title),
        originalTitle: cached.details?.originalTitle ?? null,
        year: yearOf(cached.released),
        imdbId: cached.imdbId ?? null,
      };
    }
    return null;
  }

  /** The stand-in for a blocked source's title, or null when there is no backup / no match. */
  resolveShow(provider: string, showId: string): Promise<FallbackResult | null> {
    const key = `${provider}\u0000${showId}`;
    const pending = this.resolving.get(key);
    if (pending) return pending;
    const run = this.doResolve(provider, showId).finally(() => this.resolving.delete(key));
    this.resolving.set(key, run);
    return run;
  }

  private async doResolve(provider: string, showId: string): Promise<FallbackResult | null> {
    const backup = this.backupFor(provider);
    if (!backup) return null;

    const mapped = await this.host.db.one<{
      backup_show_id: string | null;
      score: number | null;
      age_ms: number;
    }>(
      `SELECT backup_show_id, score,
              (EXTRACT(EPOCH FROM (NOW() - matched_at)) * 1000)::float8 AS age_ms
         FROM provider_title_map
        WHERE provider = $1 AND show_id = $2 AND backup_provider = $3`,
      [provider, showId, backup],
    );

    if (mapped?.backup_show_id) {
      try {
        const show = await this.host.getShowDetails(backup, mapped.backup_show_id);
        if (show?.title) {
          return { show, provider: backup, from: { provider, showId }, score: mapped.score ?? 1 };
        }
      } catch {
        // The match went stale (title removed upstream): search again below.
      }
    } else if (mapped && mapped.age_ms < NEGATIVE_TTL_MS) {
      return null;
    }

    const want = await this.wanted(provider, showId);
    if (!want) return null;

    const queries = [want.title, want.originalTitle].filter((q): q is string => !!q);
    let match: ReturnType<typeof bestMatch> = null;
    for (const query of [...new Set(queries)]) {
      let results: any[] = [];
      try {
        results = (await this.host.searchQuiet(backup, query)) ?? [];
      } catch {
        continue;
      }
      const candidates = results.map(toCandidate).filter((c): c is CandidateTitle => c !== null);
      match = bestMatch(want, candidates);
      if (match) break;
    }

    await this.host.db.query(
      `INSERT INTO provider_title_map (provider, show_id, backup_provider, backup_show_id, score, matched_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (provider, show_id, backup_provider) DO UPDATE SET
         backup_show_id = EXCLUDED.backup_show_id, score = EXCLUDED.score, matched_at = NOW()`,
      [provider, showId, backup, match?.candidate.id ?? null, match?.score ?? null],
    );
    if (!match) return null;

    const show = await this.host.getShowDetails(backup, match.candidate.id);
    if (!show?.title) return null;
    return { show, provider: backup, from: { provider, showId }, score: match.score };
  }

  /** Library title ids of `provider` with no saved name yet. */
  private async missingIds(provider: string, exclude: Set<string>, limit: number): Promise<string[]> {
    const rows = await this.host.db.all<{ show_id: string }>(
      `SELECT DISTINCT l.show_id FROM (
          SELECT provider, show_id FROM watchlist
          UNION SELECT provider, show_id FROM favorites
          UNION SELECT provider, show_id FROM ratings
          UNION SELECT provider, show_id FROM watch_history
        ) l
        WHERE l.provider = $1
          AND NOT EXISTS (SELECT 1 FROM provider_title_snapshots s
                           WHERE s.provider = l.provider AND s.show_id = l.show_id)
        ORDER BY l.show_id
        LIMIT $2`,
      [provider, limit + exclude.size],
    );
    return rows.map((r) => r.show_id).filter((id) => !exclude.has(id)).slice(0, limit);
  }

  private async missingCount(provider: string): Promise<number> {
    const row = await this.host.db.one<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM (
          SELECT DISTINCT l.show_id FROM (
            SELECT provider, show_id FROM watchlist
            UNION SELECT provider, show_id FROM favorites
            UNION SELECT provider, show_id FROM ratings
            UNION SELECT provider, show_id FROM watch_history
          ) l
          WHERE l.provider = $1
            AND NOT EXISTS (SELECT 1 FROM provider_title_snapshots s
                             WHERE s.provider = l.provider AND s.show_id = l.show_id)
        ) x`,
      [provider],
    );
    return Number(row?.n ?? 0);
  }

  /** Progress of the most recent (or running) capture for a source, or null. */
  captureState(provider: string): CaptureState | null {
    return this.captures.get(provider) ?? null;
  }

  /**
   * Saves the name of every library title of `provider` that has none, reading
   * each from the source itself — **even while the source is disabled**
   * (`captureShow` bypasses the block for that internal call only; nobody else
   * can reach the source, and the persisted disabled flag is never touched).
   * This is what lets a backup search by name for titles whose source is
   * already blocked. One job per source at a time; returns false if one is
   * already running.
   */
  startCapture(provider: string): boolean {
    if (this.captures.get(provider)?.running) return false;
    const state: CaptureState = { running: true, total: 0, done: 0, captured: 0, failed: 0, failedIds: [], startedAt: Date.now(), finishedAt: null };
    this.captures.set(provider, state);
    void this.runCapture(provider, state)
      .catch((err) => console.warn("[fallback] capture failed", provider, String(err?.message ?? err)))
      .finally(() => {
        state.running = false;
        state.finishedAt = Date.now();
      });
    return true;
  }

  /** Awaitable form of `startCapture`, for the sweep and tests. */
  async capture(provider: string): Promise<CaptureState> {
    if (!this.startCapture(provider)) {
      while (this.captures.get(provider)?.running) await new Promise((r) => setTimeout(r, 20));
    } else {
      while (this.captures.get(provider)?.running) await new Promise((r) => setTimeout(r, 5));
    }
    return this.captures.get(provider)!;
  }

  private async runCapture(provider: string, state: CaptureState): Promise<void> {
    state.total = await this.missingCount(provider);
    const tried = new Set<string>();
    const BATCH = 200;

    for (;;) {
      const batch = await this.missingIds(provider, tried, BATCH);
      if (!batch.length) break;
      for (const id of batch) tried.add(id);

      const queue = [...batch];
      const worker = async () => {
        for (let id = queue.shift(); id; id = queue.shift()) {
          let show: any = null;
          try {
            show = await this.host.captureShow(provider, id);
          } catch {
            show = null;
          }
          // The source didn't answer: a stale cached copy still has the name.
          if (!show?.title) show = await this.host.peekShow(provider, id).catch(() => null);

          state.done++;
          if (show?.title) {
            await this.snapshot(provider, { ...show, id: show.id ?? id });
            state.captured++;
          } else {
            state.failed++;
            if (state.failedIds.length < 20) state.failedIds.push(id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    }
  }

  /**
   * Names for every library title of every *enabled* source, so the next block
   * finds them already saved. Normal reads (no bypass), quiet, never throws.
   */
  async sweepAll(providers: string[]): Promise<void> {
    for (const provider of providers) {
      if (this.host.isProviderDisabled(provider)) continue;
      try {
        await this.capture(provider);
      } catch (err) {
        console.warn("[fallback] sweep failed", provider, String((err as Error)?.message ?? err));
      }
    }
  }

  /** Counts for the admin page. */
  async status(provider: string): Promise<{
    snapshots: number;
    matched: number;
    unmatched: number;
    missing: number;
    capture: CaptureState | null;
  }> {
    const backup = this.configuredBackup(provider);
    const snap = await this.host.db.one<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM provider_title_snapshots WHERE provider = $1`,
      [provider],
    );
    const map = backup
      ? await this.host.db.one<{ matched: string; unmatched: string }>(
          `SELECT COUNT(*) FILTER (WHERE backup_show_id IS NOT NULL)::text AS matched,
                  COUNT(*) FILTER (WHERE backup_show_id IS NULL)::text AS unmatched
             FROM provider_title_map WHERE provider = $1 AND backup_provider = $2`,
          [provider, backup],
        )
      : null;
    return {
      snapshots: Number(snap?.n ?? 0),
      matched: Number(map?.matched ?? 0),
      unmatched: Number(map?.unmatched ?? 0),
      missing: await this.missingCount(provider),
      capture: this.captureState(provider),
    };
  }
}
