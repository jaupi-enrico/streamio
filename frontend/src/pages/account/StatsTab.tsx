/**
 * Stats and badges — both private to the account.
 *
 * `GET /api/account/stats` is what *awards* badges server-side, so it is
 * fetched fresh each time the tab opens rather than cached with the rest of
 * the page.
 */
import { useCallback, useEffect, useState, type JSX } from "react";
import { IconAlert } from "../../components/icons/icons";
import { api } from "../../lib/auth";
import { getName as providerLabel } from "../../lib/provider-names";
import { t, useT } from "../../lib/i18n";
import { formatDay, formatWatchTime, relativeDate } from "./format";
import type { AccountStats, Badge } from "./types";

const CATEGORY_KEYS = ["time", "episodes", "movies", "shows", "streak", "library", "ratings", "social", "explorer"];

interface Props {
  /** Bumped by the page each time the tab is opened. */
  openToken: number;
  onBadgeCount: (earned: number) => void;
}

export function StatsTab({ openToken, onBadgeCount }: Props): JSX.Element {
  useT();
  const [stats, setStats] = useState<AccountStats | null>(null);
  const [badges, setBadges] = useState<Badge[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [earnedOnly, setEarnedOnly] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api<{ stats: AccountStats; badges?: Badge[] }>("/api/account/stats");
      setStats(data.stats);
      setBadges(data.badges || []);
      setLoaded(true);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, openToken]);

  const earned = badges.filter((b) => b.earned).length;
  useEffect(() => {
    if (loaded) onBadgeCount(earned);
  }, [earned, loaded, onBadgeCount]);

  const cards = stats ? statCards(stats) : [];
  const visible = earnedOnly ? badges.filter((b) => b.earned) : badges;

  // One section per category, tiers in order — the ladder only reads as a
  // ladder if the next one up sits right after the one you just earned.
  const groups = new Map<string, Badge[]>();
  for (const b of visible) {
    if (!groups.has(b.category)) groups.set(b.category, []);
    groups.get(b.category)?.push(b);
  }

  return (
    <>
      <div className="section-head">
        <div>
          <div className="section-title">{t("stats.title")}</div>
          <div className="section-sub" id="statsSubtitle">
            {failed
              ? t("stats.unavailable")
              : stats
                ? `${t("account.memberSince", { date: formatDay(stats.member_since) })} · ${
                    stats.last_watch_at
                      ? t("stats.lastWatched", { when: relativeDate(stats.last_watch_at) })
                      : t("stats.nothingWatched")
                  }`
                : t("common.loading")}
          </div>
        </div>
      </div>

      <div className="stat-grid" id="statGrid">
        {failed ? null : !loaded ? (
          <div className="stat-card stat-card-loading">{t("common.loading")}</div>
        ) : (
          cards.map((c) => (
            <div className="stat-card" key={c.label}>
              <div className="stat-value">{String(c.value)}</div>
              <div className="stat-label">{c.label}</div>
              {c.hint ? <div className="stat-hint">{c.hint}</div> : null}
            </div>
          ))
        )}
      </div>

      <div className="section-head" style={{ marginTop: 32 }}>
        <div>
          <div className="section-title">{t("stats.badges")}</div>
          <div className="section-sub" id="badgesSubtitle">
            {loaded ? t("stats.earnedOf", { earned, total: badges.length }) : t("stats.earnHint")}
          </div>
        </div>
        <label className="badge-filter">
          <input type="checkbox" id="badgeEarnedOnly" checked={earnedOnly} onChange={(e) => setEarnedOnly(e.target.checked)} /> {t("stats.earnedOnly")}
        </label>
      </div>

      <div id="badgeContent">
        {failed ? (
          <div className="empty">
            <div className="empty-icon">
              <IconAlert />
            </div>
            <h3>{t("stats.couldntLoad")}</h3>
            <p>{t("stats.loadFailed")}</p>
          </div>
        ) : !visible.length ? (
          loaded ? (
            <div className="empty">
              <div className="empty-icon">🏆</div>
              <h3>{t("stats.noBadges")}</h3>
              <p>{t("stats.noBadgesHint")}</p>
            </div>
          ) : null
        ) : (
          [...groups.entries()].map(([category, list]) => (
            <div className="badge-group" key={category}>
              <div className="badge-group-title">{CATEGORY_KEYS.includes(category) ? t(`stats.cat.${category}`) : category}</div>
              <div className="badge-grid">
                {[...list].sort((a, b) => a.tier - b.tier).map((b) => (
                  <BadgeCard badge={b} key={b.slug || b.name} />
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </>
  );
}

/**
 * Grouped the way they'd be read, not the way they're stored: what you
 * watched, what you finished, what you keep, who you watch with.
 */
function statCards(s: AccountStats): { label: string; value: string | number; hint?: string }[] {
  return [
    { label: t("stats.card.watchTime"), value: formatWatchTime(s.total_watch_seconds), hint: t("stats.card.totalPlayback") },
    { label: t("stats.card.episodesDone"), value: s.episodes_completed },
    { label: t("stats.card.moviesDone"), value: s.movies_completed },
    { label: t("stats.card.showsDone"), value: s.shows_completed, hint: t("stats.card.nothingLeft") },
    { label: t("stats.card.started"), value: s.titles_started },
    { label: t("stats.card.inProgress"), value: s.episodes_in_progress, hint: t("stats.card.startedNotFinished") },
    {
      label: t("stats.card.streak"),
      value: t("time.d", { n: s.current_streak_days }),
      hint: t("stats.card.best", { value: t("time.d", { n: s.longest_streak_days }) }),
    },
    { label: t("stats.card.activeDays"), value: s.active_days },
    { label: t("stats.card.watchlist"), value: s.watchlist_count },
    { label: t("stats.card.favorites"), value: s.favorites_count },
    {
      label: t("stats.card.rated"),
      value: s.ratings_count,
      hint: s.average_rating != null ? t("stats.card.avgRating", { value: s.average_rating }) : t("stats.card.noRatings"),
    },
    {
      label: t("stats.card.providers"),
      value: s.providers_used,
      hint: s.top_provider ? t("stats.card.topProvider", { name: providerLabel(s.top_provider) }) : "",
    },
    { label: t("stats.card.followers"), value: s.followers_count, hint: t("stats.card.following", { count: s.following_count }) },
    { label: t("stats.card.sharesSent"), value: s.shares_sent, hint: t("stats.card.reactions", { count: s.reactions_received }) },
  ];
}

function BadgeCard({ badge: b }: { badge: Badge }): JSX.Element {
  useT();
  const pct = b.threshold > 0 ? Math.min(100, Math.round((b.progress / b.threshold) * 100)) : 0;
  const meta = b.earned ? t("stats.earned", { when: relativeDate(b.earned_at) }) : `${b.progress} / ${b.threshold}`;
  return (
    <div className={`badge-card ${b.earned ? "earned" : "locked"}`} title={b.description}>
      <div className="badge-icon">{b.icon}</div>
      <div className="badge-body">
        <div className="badge-name">{b.name}</div>
        <div className="badge-desc">{b.description}</div>
        {b.earned ? null : (
          <div className="badge-bar">
            <span style={{ width: `${pct}%` }} />
          </div>
        )}
        <div className="badge-meta">{meta}</div>
      </div>
    </div>
  );
}
