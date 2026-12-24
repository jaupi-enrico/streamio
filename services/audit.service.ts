// audit.service.ts
//
// The audit log: one row per admin action or account lifecycle event.
//
// `record` is best-effort and never throws. The action it describes has
// already happened (or is about to), and an audit-table hiccup must not turn a
// successful change into a 500 — the cost is a missing line, logged loudly so
// someone notices.
import type { NextFunction, Request, Response } from "express";
import type { Database } from "../database/db.js";

export interface AuditEntry {
  id: string;
  at: string;
  actor_id: string | null;
  actor_email: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip: string | null;
  meta: Record<string, unknown> | null;
}

/** Keys that must never be written to the log, whatever the caller passed. */
const SECRET_KEY_RE = /secret|token|password|passwd|authorization|cookie|api[-_]?key|code$/i;
const MAX_STRING = 300;

/**
 * A copy of `meta` that is safe to store: secret-looking keys are replaced,
 * long strings are cut, and nesting stops at three levels. The point is that a
 * caller passing "the request body" by habit can't leak a shared secret or an
 * invite code into a table that many admins can read.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value !== "object") return value;
  if (depth >= 3) return "[nested]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) ? "[redacted]" : redact(v, depth + 1);
  }
  return out;
}

export class AuditService {
  constructor(private db: Database) {}

  /**
   * @param action  dotted, lowercase: `settings.update`, `library.title.delete`
   * @param actor   a request (the signed-in user and IP are read off it), or an
   *                explicit actor for events with no authenticated request —
   *                a registration has no token yet.
   */
  async record(
    actor: Request | { id?: string | null; email?: string | null; ip?: string | null },
    action: string,
    target?: { type: string; id?: string | null },
    meta?: Record<string, unknown>,
  ): Promise<void> {
    try {
      const fromRequest = "headers" in actor;
      const id = fromRequest ? (actor.user?.sub ?? null) : (actor.id ?? null);
      const email = fromRequest ? (actor.user?.email ?? null) : (actor.email ?? null);
      const ip = fromRequest ? (actor.ip ?? null) : (actor.ip ?? null);
      await this.db.query(
        `INSERT INTO audit_log (actor_id, actor_email, action, target_type, target_id, ip, meta)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, email, action, target?.type ?? null, target?.id ?? null, ip, meta ? JSON.stringify(redact(meta)) : null],
      );
    } catch (err) {
      console.error('[audit] could not record "%s":', action, err instanceof Error ? err.message : err);
    }
  }

  /** Newest first. `before` is the id of the last row already shown. */
  async list(opts: { limit: number; before?: number; actionPrefix?: string }): Promise<{
    entries: AuditEntry[];
    nextBefore: string | null;
  }> {
    const limit = Math.min(Math.max(opts.limit, 1), 200);
    const rows = await this.db.all<AuditEntry>(
      `SELECT id::text, at, actor_id, actor_email, action, target_type, target_id, ip, meta
         FROM audit_log
        WHERE ($1::bigint IS NULL OR id < $1)
          AND ($2::text IS NULL OR starts_with(action, $2))
        ORDER BY id DESC
        LIMIT $3`,
      [opts.before ?? null, opts.actionPrefix ?? null, limit + 1],
    );
    const entries = rows.slice(0, limit);
    return { entries, nextBefore: rows.length > limit ? entries[entries.length - 1]!.id : null };
  }

  /** Deletes rows older than `days`; returns how many. */
  async prune(days: number): Promise<number> {
    const rows = await this.db.all(
      `DELETE FROM audit_log WHERE at < now() - make_interval(days => $1::int) RETURNING id`,
      [days],
    );
    return rows.length;
  }

  /** Daily prune. Unref'd so it never keeps the process alive on its own. */
  startPruner(days: number): void {
    const run = (): void => {
      this.prune(days).then(
        (n) => n && console.log(`[audit] pruned ${n} entries older than ${days} days`),
        (err) => console.error("[audit] prune failed:", err instanceof Error ? err.message : err),
      );
    };
    run();
    setInterval(run, 24 * 60 * 60 * 1000).unref();
  }
}

/** AUDIT_RETENTION_DAYS, default 180; 0 or junk falls back rather than deleting everything. */
export function auditRetentionDays(): number {
  const n = Number(process.env.AUDIT_RETENTION_DAYS);
  return Number.isInteger(n) && n >= 1 ? n : 180;
}

/**
 * Records every *successful* mutating request that passes through a router as
 * `<area>.<method> <route template>` — e.g. `settings.put /hosting-points/:id`
 * — with the request's params and (redacted) body keys as `meta`. Applied to a
 * whole admin router so a new endpoint is audited from the day it exists,
 * instead of depending on someone remembering to add a call.
 *
 * Failed requests (status >= 400) changed nothing and are not logged. Routes
 * matching `skip` are high-volume plumbing (upload chunks) rather than
 * decisions.
 */
export function auditMutations(audit: AuditService, area: string, skip?: RegExp) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
      next();
      return;
    }
    res.on("finish", () => {
      const route = typeof req.route?.path === "string" ? req.route.path : req.path;
      if (res.statusCode >= 400 || skip?.test(route)) return;
      const body = req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? req.body : undefined;
      const idParam = req.params.id ?? req.params.fileId ?? req.params.slug ?? null;
      void audit.record(
        req,
        `${area}.${req.method.toLowerCase()} ${route}`,
        { type: area, id: typeof idParam === "string" ? idParam : null },
        { ...(body ? { body } : {}), ...(Object.keys(req.query).length ? { query: req.query } : {}) },
      );
    });
    next();
  };
}
