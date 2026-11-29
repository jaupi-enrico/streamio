/**
 * Admin: a few server-health numbers, read from the same counters the
 * Prometheus endpoint exposes. A glance, not a dashboard — anything more
 * belongs in whatever scrapes /internal/metrics.
 */
import { useEffect, useState, type JSX } from "react";
import { api } from "../../lib/auth";
import { formatNumber, useT } from "../../lib/i18n";

interface Summary {
  uptimeSeconds: number;
  memoryBytes: number;
  requests: { total: number; serverErrors: number };
  cache: { hits: number; stale: number; misses: number };
  castProxyRetries: number;
  scrapeEnabled: boolean;
}

function uptime(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

export function MetricsCard(): JSX.Element {
  const { t } = useT();
  const [s, setS] = useState<Summary | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    const read = (): void => {
      api<Summary>("/api/settings/metrics/summary")
        .then((d) => live && (setS(d), setFailed(false)))
        .catch(() => live && setFailed(true));
    };
    read();
    const timer = setInterval(read, 15_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  const lookups = s ? s.cache.hits + s.cache.stale + s.cache.misses : 0;
  const hitRate = s && lookups ? `${Math.round(((s.cache.hits + s.cache.stale) / lookups) * 100)}%` : "—";
  const memory = s ? `${Math.round(s.memoryBytes / 1024 / 1024)} MB` : "—";

  return (
    <div className="card" id="metricsCard">
      <div className="card-title">{t("admin.health.title")}</div>
      {failed && !s ? (
        <div className="field-hint">{t("admin.health.failed")}</div>
      ) : (
        <div className="health-grid">
          <div><span>{t("admin.health.uptime")}</span><b>{s ? uptime(s.uptimeSeconds) : "…"}</b></div>
          <div><span>{t("admin.health.memory")}</span><b>{memory}</b></div>
          <div><span>{t("admin.health.requests")}</span><b>{s ? formatNumber(s.requests.total) : "…"}</b></div>
          <div><span>{t("admin.health.errors")}</span><b className={s && s.requests.serverErrors ? "bad" : ""}>{s ? s.requests.serverErrors : "…"}</b></div>
          <div><span>{t("admin.health.cache")}</span><b>{hitRate}</b></div>
          <div><span>{t("admin.health.retries")}</span><b>{s ? s.castProxyRetries : "…"}</b></div>
        </div>
      )}
      <div className="field-hint" style={{ marginTop: 12 }}>
        {s?.scrapeEnabled ? t("admin.health.scrapeOn") : t("admin.health.scrapeOff")}
      </div>
    </div>
  );
}
