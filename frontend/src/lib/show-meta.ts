/**
 * What a title's metadata *is* — a port of public/scripts/show-meta.js. The
 * pages only own the markup (<MetaLine>, <FactList>).
 *
 *  - **Never invent a placeholder.** An item with nothing to say gets [] /
 *    "", and the caller drops the element rather than printing a dash.
 *  - Absence in `details` means "this source doesn't publish it", never a
 *    default, so every read is guarded.
 *  - Cards are narrow. At most three parts, most identifying first.
 *
 * `frontend/src/lib/parity.test.ts` checks the output against the vanilla
 * module while both frontends are live.
 */
import { formatNumber as formatNumberIntl, intlTag, t } from "./i18n";
import type { ShowDetails } from "./types";

/**
 * The fields read here, structurally: listing items, full Movie/TvShow and
 * library rows all satisfy it, whatever else they carry.
 */
export interface MetaItem {
  seasons?: unknown;
  released?: string | null;
  runtime?: number | null;
  quality?: string | null;
  genres?: { name?: string | null }[] | null;
  details?: ShowDetails | null;
}

/** Only a TvShow serializes a `seasons` array; Movie has no such field. */
export function isSeries(item: MetaItem | null | undefined): boolean {
  return Array.isArray(item?.seasons);
}

/** Four-digit year out of an ISO date, a Date string, or a bare year. */
function year(value: unknown): string | null {
  if (!value) return null;
  const match = String(value).match(/\b(\d{4})\b/);
  return match ? (match[1] ?? null) : null;
}

/**
 * The format label, as the source published it; only when none did, the
 * structural guess.
 */
function kindLabel(item: MetaItem): string {
  const published = item?.details?.contentType;
  if (published) return published;
  return isSeries(item) ? t("meta.kind.series") : t("meta.kind.film");
}

/** Parts in priority order, deduped and capped. */
export function showMetaParts(item: MetaItem | null | undefined, limit = 3): string[] {
  if (!item) return [];
  const d: ShowDetails = item.details || {};
  const parts: unknown[] = [];

  parts.push(kindLabel(item));

  const released = year(d.releaseDate) || year(item.released);
  if (released) parts.push(released);

  // Episode counters only mean something for a series, and the most recent
  // episode is the more useful of the two on a "latest episodes" rail.
  if (d.latestEpisode) {
    parts.push(t("meta.episodeShort", { n: d.latestEpisode }));
  } else if (d.episodeCount) {
    parts.push(t("meta.episodesCount", { count: d.episodeCount }));
  } else if (d.seasonCount) {
    parts.push(t("meta.seasonsCount", { count: d.seasonCount }));
  }

  if (item.runtime) parts.push(t("meta.minutes", { n: item.runtime }));
  if (item.quality) parts.push(item.quality);
  if (d.status) parts.push(d.status);
  if (d.studio) parts.push(d.studio);
  if (item.genres?.[0]?.name) parts.push(item.genres[0].name);

  return [...new Set(parts.filter(Boolean).map(String))].slice(0, limit);
}

/** Ready-to-print meta line, or "" when the item carries nothing. */
export function showMeta(item: MetaItem | null | undefined, limit = 3): string {
  return showMetaParts(item, limit).join(" · ");
}

// ── Facts (watch + details) ─────────────────────────────────
// The two pages render the same facts in different markup — a chip strip on
// the watch page, a table on the details page.

const AUDIO_KEYS = ["dubIta", "subIta", "original"] as const;

/** Looked up on use, not at import, so they follow the language. */
export function statLabels(): Record<"views" | "dailyViews" | "favorites" | "members" | "votes", string> {
  return {
    views: t("meta.stat.views"),
    dailyViews: t("meta.stat.dailyViews"),
    favorites: t("meta.stat.favorites"),
    members: t("meta.stat.members"),
    votes: t("meta.stat.votes"),
  };
}

export function formatNumber(n: unknown): string | null {
  return typeof n === "number" && Number.isFinite(n) ? formatNumberIntl(n) : null;
}

/**
 * Only a full ISO day is reformatted; a bare year or already-formatted text
 * is printed as published rather than guessed at.
 */
export function formatDate(value: unknown): string | null {
  if (!value) return null;
  const iso = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!iso) return String(value);
  const d = new Date(`${iso[0]}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString(intlTag(), {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** Maturity rating as a label: a number is an age, a string a certificate. */
export function ageLabel(ageRating: unknown): string | null {
  if (ageRating == null || ageRating === "") return null;
  return typeof ageRating === "number" ? `${ageRating}+` : String(ageRating);
}

/** The audio/subtitle tracks a source claims, as one line. */
export function audioLabel(details: ShowDetails = {}): string | null {
  const audio = details.audio as Record<string, unknown> | undefined;
  const tracks: string[] = AUDIO_KEYS.filter((key) => audio?.[key]).map((key) => t(`meta.audio.${key}`));
  if (audio?.language) tracks.push(String(audio.language));
  return tracks.join(" · ") || null;
}

export interface Fact {
  label: string;
  value: string;
}

/**
 * Ordered facts, skipping everything the source didn't publish. Plain
 * strings only — anything needing markup stays with the page.
 */
export function showFacts(item: MetaItem | null | undefined): Fact[] {
  if (!item) return [];
  const d: ShowDetails = item.details || {};

  const released = formatDate(d.releaseDate) || formatDate(String(item.released || "").slice(0, 10));

  const facts: [string, unknown][] = [
    [t("meta.fact.original_title"), d.originalTitle],
    [t("meta.fact.type"), d.contentType],
    [t("meta.fact.status"), d.status],
    [t("meta.fact.release"), released],
    [t("meta.fact.last_episode_date"), formatDate(d.lastAirDate)],
    [t("meta.fact.season"), d.seasonLabel],
    [t("meta.fact.airs"), d.airDay],
    [t("meta.fact.episodes"), formatNumber(d.episodeCount)],
    [t("meta.fact.latest_episode"), d.latestEpisode ? t("meta.episodeShort", { n: String(d.latestEpisode) }) : null],
    [t("meta.fact.seasons"), formatNumber(d.seasonCount)],
    [t("meta.fact.runtime"), item.runtime ? t("meta.minutes", { n: item.runtime }) : null],
    // Per-episode runtime only earns a row when it isn't already `runtime`.
    [t("meta.fact.episode_runtime"), d.episodeRuntime && d.episodeRuntime !== item.runtime ? t("meta.minutes", { n: d.episodeRuntime }) : null],
    [t("meta.fact.studio"), d.studio],
    [t("meta.fact.original_language"), d.originalLanguage],
    [t("meta.fact.audio"), audioLabel(d)],
    [t("meta.fact.age"), ageLabel(d.ageRating)],
    [t("meta.fact.quality"), item.quality],
  ];

  return facts
    .filter(([, value]) => value != null && value !== "")
    .map(([label, value]) => ({ label, value: String(value) }));
}
