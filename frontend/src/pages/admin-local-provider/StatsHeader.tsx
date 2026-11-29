/**
 * The library's headline numbers: titles, conversion state, playable hours and
 * how much of the disk the library is using. Read from `/stats`, which the
 * server caches for a minute because summing a library's segments is not free.
 */
import { useQuery } from "@tanstack/react-query";
import type { JSX } from "react";
import { api } from "../../lib/auth";
import { useT } from "../../lib/i18n";
import { BASE } from "./chunked-upload";
import { formatBytes, formatHours, type StatsResponse } from "./admin-types";

export function StatsHeader({ enabled }: { enabled: boolean }): JSX.Element | null {
  const { t } = useT();
  const stats = useQuery<StatsResponse>({
    queryKey: ["local-stats"],
    enabled,
    retry: false,
    refetchInterval: 15_000,
    queryFn: () => api<StatsResponse>(`${BASE}/stats`),
  });

  const s = stats.data;
  if (!s) return null;

  const used = s.hlsBytes + s.originalsBytes;
  const disk = s.disk;
  const usedPct = disk && disk.totalBytes ? Math.min(100, Math.round(((disk.totalBytes - disk.freeBytes) / disk.totalBytes) * 100)) : null;
  const libraryPct = disk && disk.totalBytes ? Math.min(100, (used / disk.totalBytes) * 100) : null;
  const low = disk ? disk.freeBytes < 5 * 1024 ** 3 : false;

  const chips: { num: string | number; label: string; cls?: string }[] = [
    { num: s.movies, label: t("lib.stats.movies", { count: s.movies }) },
    { num: s.shows, label: t("lib.stats.shows", { count: s.shows }) },
    { num: s.files.ready, label: t("lib.stats.ready"), cls: "ok" },
    { num: formatHours(s.playableSeconds), label: t("lib.stats.playable") },
  ];
  if (s.files.working) chips.push({ num: s.files.working, label: t("lib.stats.processing"), cls: "busy" });
  if (s.files.failed) chips.push({ num: s.files.failed, label: t("lib.stats.attention"), cls: "bad" });

  return (
    <div className="stats-block">
      <div className="lib-stats" id="libStats">
        {chips.map((c) => (
          <div className="stat" key={c.label}>
            <span className={`stat-num ${c.cls ?? ""}`}>{c.num}</span>
            <span className="stat-label">{c.label}</span>
          </div>
        ))}
      </div>

      <div className="disk-card" aria-label={t("lib.storage.title")}>
        <div className="disk-head">
          <span className="disk-title">{t("lib.storage.title")}</span>
          <span className={`disk-free${low ? " low" : ""}`}>
            {disk ? t("lib.storage.free", { free: formatBytes(disk.freeBytes), total: formatBytes(disk.totalBytes) }) : t("lib.storage.unknown")}
          </span>
        </div>
        {disk ? (
          <div className="disk-bar" role="img" aria-label={`${usedPct}% of the disk is used`}>
            <div className="disk-bar-other" style={{ width: `${usedPct}%` }}>
              <div className="disk-bar-library" style={{ width: `${libraryPct && usedPct ? Math.min(100, (libraryPct / usedPct) * 100) : 0}%` }} />
            </div>
          </div>
        ) : null}
        <div className="disk-legend">
          <span><i className="dot lib" /> {t("lib.storage.library", { size: formatBytes(s.hlsBytes) })}</span>
          {s.originalsBytes > 0 ? <span><i className="dot orig" /> {t("lib.storage.waiting", { size: formatBytes(s.originalsBytes) })}</span> : null}
        </div>
      </div>
    </div>
  );
}
