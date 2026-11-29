// metrics.service.ts
//
// Prometheus metrics for this server, exposed at /internal/metrics when a
// METRICS_TOKEN is set (routes/metrics.router.ts) and summarised for the admin
// page. Everything here is a *count or a gauge about the server*, never about
// a person: no user ids, emails or title names in a label.
//
// Labels stay low-cardinality on purpose. HTTP is labelled by the route
// *template* ("/api/account/watchlist/:provider/:showId"), never the raw path —
// a label per show id would grow the series set without bound and take the
// scrape down with it.
import type { NextFunction, Request, Response } from "express";
import client from "prom-client";
import type { Database } from "../database/db.js";
import type { TranscodeService } from "./transcode.service.js";

const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: "streamio_" });

const httpRequests = new client.Counter({
  name: "streamio_http_requests_total",
  help: "HTTP requests handled, by method, route template and status.",
  labelNames: ["method", "route", "status"] as const,
  registers: [registry],
});

const httpDuration = new client.Histogram({
  name: "streamio_http_request_duration_seconds",
  help: "HTTP request latency, by method and route template.",
  labelNames: ["method", "route"] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [registry],
});

const cacheResults = new client.Counter({
  name: "streamio_cache_requests_total",
  help: "Response-cache lookups: fresh hit, stale hit (refreshed behind it), or miss.",
  labelNames: ["result"] as const,
  registers: [registry],
});

const castProxyRetries = new client.Counter({
  name: "streamio_cast_proxy_upstream_retries_total",
  help: "Times /api/cast-proxy retried an upstream request, by reason.",
  labelNames: ["reason"] as const,
  registers: [registry],
});

/** The cache and the proxy live far from this file and shouldn't need a handle
 *  on the service to count — plain functions over the shared registry. */
export function recordCacheResult(result: "hit" | "stale" | "miss"): void {
  cacheResults.inc({ result });
}

export function recordCastProxyRetry(reason: "upstream-5xx" | "timeout" | "failed" | "manifest"): void {
  castProxyRetries.inc({ reason });
}

/** Route label for a finished request. Express keeps the matched route on
 *  `req.route` and the router mount on `req.baseUrl`; anything that matched
 *  neither (static files, the SPA shell, a 404) shares one bucket. */
export function routeLabel(req: Pick<Request, "route" | "baseUrl" | "path">): string {
  const path = req.route?.path;
  if (typeof path === "string") return `${req.baseUrl ?? ""}${path === "/" ? "" : path}` || "/";
  return "unmatched";
}

/** Express middleware: counts and times every request once it has finished. */
export function httpMetrics() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      const route = routeLabel(req);
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      httpRequests.inc({ method: req.method, route, status: String(res.statusCode) });
      httpDuration.observe({ method: req.method, route }, seconds);
    });
    next();
  };
}

export interface MetricsSources {
  db: Database;
  transcode: TranscodeService;
  /** Live room websocket connections. */
  roomConnections: () => number;
}

/** Gauges that read the server's current state at scrape time. */
export function bindMetricsSources(src: MetricsSources): void {
  new client.Gauge({
    name: "streamio_db_pool_connections",
    help: "Postgres pool connections, by state.",
    labelNames: ["state"] as const,
    registers: [registry],
    collect() {
      const p = src.db.poolStats();
      this.set({ state: "total" }, p.total);
      this.set({ state: "idle" }, p.idle);
      this.set({ state: "waiting" }, p.waiting);
    },
  });

  new client.Gauge({
    name: "streamio_transcode_jobs",
    help: "Transcode jobs, by state.",
    labelNames: ["state"] as const,
    registers: [registry],
    collect() {
      const q = src.transcode.getQueue();
      this.set({ state: "running" }, q.running ? 1 : 0);
      this.set({ state: "queued" }, q.queued.length);
    },
  });

  new client.Gauge({
    name: "streamio_room_connections",
    help: "Open watch-party websocket connections.",
    registers: [registry],
    collect() {
      this.set(src.roomConnections());
    },
  });

  new client.Gauge({
    name: "streamio_library_files",
    help: "Library files, by conversion status.",
    labelNames: ["status"] as const,
    registers: [registry],
    async collect() {
      const rows = await src.db.all<{ status: string; n: number }>(
        `SELECT status, COUNT(*)::int AS n FROM local_media_files GROUP BY status`,
      );
      this.reset();
      for (const r of rows) this.set({ status: r.status }, r.n);
    },
  });
}

export async function renderMetrics(): Promise<{ contentType: string; body: string }> {
  return { contentType: registry.contentType, body: await registry.metrics() };
}

/** The handful of numbers the admin page shows, read from the same registry. */
export async function metricsSummary(): Promise<{
  uptimeSeconds: number;
  memoryBytes: number;
  requests: { total: number; serverErrors: number };
  cache: { hits: number; stale: number; misses: number };
  castProxyRetries: number;
}> {
  const sum = async (name: string, where: (labels: Record<string, string>) => boolean = () => true): Promise<number> => {
    const metric = await registry.getSingleMetric(name)?.get();
    return (metric?.values ?? []).filter((v) => where(v.labels as Record<string, string>)).reduce((n, v) => n + v.value, 0);
  };
  const cache = (result: string) => sum("streamio_cache_requests_total", (l) => l.result === result);
  return {
    uptimeSeconds: Math.round(process.uptime()),
    memoryBytes: process.memoryUsage().rss,
    requests: {
      total: await sum("streamio_http_requests_total"),
      serverErrors: await sum("streamio_http_requests_total", (l) => Number(l.status) >= 500),
    },
    cache: { hits: await cache("hit"), stale: await cache("stale"), misses: await cache("miss") },
    castProxyRetries: await sum("streamio_cast_proxy_upstream_retries_total"),
  };
}
