// Pure title matching for the backup-provider fallback: given what a blocked
// source called a title, pick the same title out of the backup's search
// results. No I/O, so it is tested without a database.

export type TitleKind = "movie" | "tv";

/** What we remember about the title we're looking for. */
export interface WantedTitle {
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  kind: TitleKind;
  imdbId?: string | null;
}

/** One search result on the backup source. */
export interface CandidateTitle {
  id: string;
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  kind: TitleKind;
  imdbId?: string | null;
}

/** Below this a result is a different title, not a spelling of this one. */
export const MATCH_THRESHOLD = 0.8;

/**
 * Case, diacritics, "(2019)" / "[ITA]" style annotations, "&", punctuation and
 * a leading article all differ between sites for the very same title.
 */
export function normalizeTitle(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[([{][^)\]}]*[)\]}]/g, " ")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^(the|il|lo|la|le|i|gli|un|una|el|los|las|les|l) (?=\S)/, "")
    .replace(/\s+/g, " ");
}

function bigrams(s: string): Map<string, number> {
  const grams = new Map<string, number>();
  const padded = ` ${s} `;
  for (let i = 0; i < padded.length - 1; i++) {
    const g = padded.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  return grams;
}

/** 0..1. Exact normalized equality is 1; otherwise Dice over character bigrams. */
export function titleSimilarity(a: string, b: string): number {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;

  const gx = bigrams(x);
  const gy = bigrams(y);
  let overlap = 0;
  for (const [g, n] of gx) overlap += Math.min(n, gy.get(g) ?? 0);
  const total = [...gx.values()].reduce((s, n) => s + n, 0) + [...gy.values()].reduce((s, n) => s + n, 0);
  return total ? (2 * overlap) / total : 0;
}

/**
 * 0..1 for one candidate. A different kind (series vs film) or a different
 * IMDb id is disqualifying; a shared IMDb id is a match outright. Otherwise the
 * best title pairing, nudged by release year.
 */
export function scoreCandidate(want: WantedTitle, cand: CandidateTitle): number {
  if (want.kind !== cand.kind) return 0;

  if (want.imdbId && cand.imdbId) {
    return want.imdbId.toLowerCase() === cand.imdbId.toLowerCase() ? 1 : 0;
  }

  const wantTitles = [want.title, want.originalTitle].filter((t): t is string => !!t);
  const candTitles = [cand.title, cand.originalTitle].filter((t): t is string => !!t);
  let sim = 0;
  for (const w of wantTitles) for (const c of candTitles) sim = Math.max(sim, titleSimilarity(w, c));

  if (want.year && cand.year) {
    const gap = Math.abs(want.year - cand.year);
    if (gap === 0) sim += 0.1;
    else if (gap > 1) sim -= 0.3;
  }
  return Math.max(0, Math.min(1, sim));
}

/** The best candidate at or above the threshold, or null. Ties keep the first (the site's own ranking). */
export function bestMatch(
  want: WantedTitle,
  candidates: CandidateTitle[],
  threshold = MATCH_THRESHOLD,
): { candidate: CandidateTitle; score: number } | null {
  let best: { candidate: CandidateTitle; score: number } | null = null;
  for (const candidate of candidates) {
    const score = scoreCandidate(want, candidate);
    if (score >= threshold && (!best || score > best.score)) best = { candidate, score };
  }
  return best;
}
