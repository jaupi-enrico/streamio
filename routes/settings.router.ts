import { FallbackConfigError, type IssueFilter } from "../services/provider-fallback.service.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { SettingsService } from "../services/settings.service.js";
import { RegistrationService } from "../services/registration.service.js";
import { AuditService, auditMutations } from "../services/audit.service.js";
import { metricsSummary } from "../services/metrics.service.js";
import { isRegistrationMode } from "../auth/invites.js";
import { requireAuth, createRequireAdmin } from "../auth/middleware.js";
import { adminLimiter } from "../auth/rateLimit.js";
import type { Redis } from "../database/redis.js";
import { APK_DIR, APK_PATH } from "../services/apk-storage.js";
import { appBaseUrl } from "../version.js";
import type { Database } from "../database/db.js";
import type { IdleShutdownService } from "../services/idle-shutdown.service.js";
import type { UpdateService } from "../services/update.service.js";
import type { WebPlatformHandler } from "../PlatformHandler.js";

export function createSettingsRouter(
  db: Database,
  redis: Redis,
  idleShutdownService: IdleShutdownService,
  updateService: UpdateService,
  platformHandler: WebPlatformHandler,
): Router {
  const router = Router();
  const service = new SettingsService(db);
  const registration = new RegistrationService(db);
  const audit = new AuditService(db);

  // All settings routes are server-wide config — admin only. Admin means an
  // ADMIN_EMAILS address whose *verification* has been completed; see
  // createRequireAdmin.
  router.use(requireAuth, createRequireAdmin(db), adminLimiter(redis));
  router.use(auditMutations(audit, "settings"));

  // ── Audit log and metrics (read-only views for the admin page) ──

  router.get("/audit", async (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 50;
    const before = req.query.before === undefined ? undefined : Number(req.query.before);
    if (before !== undefined && !Number.isSafeInteger(before)) {
      res.status(400).json({ error: "before must be an entry id." });
      return;
    }
    const prefix = typeof req.query.action === "string" && /^[a-z0-9_.-]{1,40}$/i.test(req.query.action) ? req.query.action : undefined;
    res.json(await audit.list({ limit, before, actionPrefix: prefix }));
  });

  router.get("/metrics/summary", async (_req: Request, res: Response) => {
    res.json({ ...(await metricsSummary()), scrapeEnabled: Boolean(process.env.METRICS_TOKEN?.trim()) });
  });

  // ── Registration policy and invites ─────────────────────────

  router.get("/registration", async (_req: Request, res: Response) => {
    res.json({ mode: await registration.getMode() });
  });

  router.put("/registration", async (req: Request, res: Response) => {
    if (!isRegistrationMode(req.body?.mode)) {
      res.status(400).json({ error: "mode must be one of open, invite, closed." });
      return;
    }
    await registration.setMode(req.body.mode);
    res.json({ mode: req.body.mode });
  });

  router.get("/invites", async (_req: Request, res: Response) => {
    res.json(await registration.listInvites());
  });

  router.post("/invites", async (req: Request, res: Response) => {
    const maxUses = req.body?.maxUses === undefined ? 1 : Number(req.body.maxUses);
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) {
      res.status(400).json({ error: "maxUses must be a whole number from 1 to 1000." });
      return;
    }
    const days = req.body?.expiresInDays;
    const expiresInDays = days === undefined || days === null || days === "" ? null : Number(days);
    if (expiresInDays !== null && (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 3650)) {
      res.status(400).json({ error: "expiresInDays must be a whole number from 1 to 3650, or left empty." });
      return;
    }
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 120) || null : null;
    const invite = await registration.createInvite(req.user!.email, { maxUses, expiresInDays, note });
    res.status(201).json(invite);
  });

  router.delete("/invites/:id", async (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0]! : req.params.id!;
    if (!/^[0-9a-f-]{36}$/i.test(id) || !(await registration.revokeInvite(id))) {
      res.status(404).json({ error: "Invite not found." });
      return;
    }
    res.json({ message: "Invite revoked." });
  });

  // ── Hosting points ─────────────────────────────────────────

  router.get("/hosting-points", async (_req: Request, res: Response) => {
    const points = await service.listHostingPoints();
    res.json(points);
  });

  router.post("/hosting-points", async (req: Request, res: Response) => {
    const { name, url, shared_secret } = req.body;
    if (!name || !url) {
      res.status(400).json({ error: "name and url are required." });
      return;
    }
    const point = await service.addHostingPoint(name, url, shared_secret);
    res.status(201).json(point);
  });

  router.put("/hosting-points/:id", async (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0]! : req.params.id!;
    const { name, url, shared_secret, enabled } = req.body;
    const point = await service.updateHostingPoint(id, {
      name,
      url,
      sharedSecret: shared_secret,
      enabled,
    });
    if (!point) {
      res.status(404).json({ error: "Hosting point not found." });
      return;
    }
    res.json(point);
  });

  router.delete("/hosting-points/:id", async (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0]! : req.params.id!;
    await service.removeHostingPoint(id);
    res.json({ message: "Hosting point removed." });
  });

  // ── Sync settings ──────────────────────────────────────────

  router.get("/sync", async (_req: Request, res: Response) => {
    const settings = await service.getSyncSettings();
    res.json(settings);
  });

  router.put("/sync", async (req: Request, res: Response) => {
    const { enabled, interval_minutes } = req.body;
    const settings = await service.setSyncSettings({
      enabled,
      intervalMinutes: interval_minutes,
    });
    res.json(settings);
  });

  // ── Power / auto-shutdown ──────────────────────────────────

  router.get("/power", async (_req: Request, res: Response) => {
    const settings = await service.getPowerSettings();
    res.json(settings);
  });

  router.put("/power", async (req: Request, res: Response) => {
    const { enabled, idle_minutes, min_uptime_minutes } = req.body;
    const settings = await service.setPowerSettings({
      enabled,
      idleMinutes: idle_minutes,
      minUptimeMinutes: min_uptime_minutes,
    });
    res.json(settings);
  });

  router.get("/power/status", async (_req: Request, res: Response) => {
    const status = await idleShutdownService.getStatus();
    res.json(status);
  });

  // Requests a shutdown — the app itself can't power off the host (it runs
  // in a container), it only flags the request for the host-side
  // power-controller to pick up and act on.
  router.post("/power/shutdown", async (req: Request, res: Response) => {
    await idleShutdownService.requestManualShutdown(req.user!.email);
    res.json({ message: "Shutdown requested." });
  });

  router.post("/power/shutdown/cancel", async (_req: Request, res: Response) => {
    await idleShutdownService.cancelManualShutdown();
    res.json({ message: "Shutdown request cancelled." });
  });

  // ── Client version policy ──────────────────────────────────
  // What /api/version reports to native clients, and the floor the
  // client-version gate enforces.

  router.get("/client-version", async (_req: Request, res: Response) => {
    res.json(await service.getClientVersionSettings());
  });

  router.put("/client-version", async (req: Request, res: Response) => {
    const { latest, min_supported, download_url, notes, enforce } = req.body ?? {};
    res.json(
      await service.setClientVersionSettings({
        latest,
        minSupported: min_supported,
        downloadUrl: download_url,
        notes,
        enforce,
      }),
    );
  });

  // Uploads the APK itself, so `downloadUrl` can point at this server
  // instead of an admin-pasted external link. Writes to a temp file first
  // and renames into place atomically — a download already in flight when a
  // new upload lands must finish reading the *old* file's bytes, not a mix
  // of old and new (a direct overwrite, especially with Range requests,
  // could tear).
  const apkUpload = multer({
    storage: multer.diskStorage({
      destination: APK_DIR,
      filename: (_req, _file, cb) => cb(null, `.tmp-${crypto.randomUUID()}.apk`),
    }),
    limits: { fileSize: 300 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => cb(null, file.originalname.toLowerCase().endsWith(".apk")),
  });

  router.post("/client-version/apk", (req: Request, res: Response, next: NextFunction) => {
    apkUpload.single("apk")(req, res, async (err: unknown) => {
      if (err) {
        const message =
          err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE"
            ? "File is too large (max 300MB)."
            : "Upload rejected.";
        res.status(400).json({ error: message });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: "No file uploaded, or it wasn't a .apk file." });
        return;
      }
      // multer wrote the upload under a name generated right above, but it
      // comes back through `req.file` — i.e. through the request. Rebuilding
      // the path from APK_DIR and a bare basename is what makes the rename and
      // the cleanup below provably confined to the upload directory, whatever
      // the request managed to put in there.
      const tmpPath = path.join(APK_DIR, path.basename(req.file.filename));
      try {
        await fs.promises.rename(tmpPath, APK_PATH);
        const current = await service.getClientVersionSettings();
        const updated = await service.setClientVersionSettings({
          downloadUrl: `${appBaseUrl()}/api/version/download`,
          apkUploadedAt: new Date().toISOString(),
          apkVersion: current.latest,
        });
        res.json(updated);
      } catch (renameErr) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        next(renameErr);
      }
    });
  });

  // ── Providers ────────────────────────────────────────────────
  // Per-variant enable/disable + cache management. Disabled state is
  // enforced from Core's in-memory registry (platformHandler), persisted to
  // app_settings for it to survive a restart.

  router.get("/providers", async (_req: Request, res: Response) => {
    const backups = platformHandler.fallback.configured();
    res.json(
      platformHandler
        .getAdminProviderCatalog()
        .map((p) => ({ ...p, backup: backups[p.name] ?? null })),
    );
  });

  router.put("/providers/:slug", async (req: Request, res: Response) => {
    const slug = Array.isArray(req.params.slug) ? req.params.slug[0]! : req.params.slug!;
    if (!platformHandler.getProviderByName(slug)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    const disabled = Boolean(req.body?.disabled);
    await service.setProviderDisabled(slug, disabled, req.user!.email);
    platformHandler.setProviderDisabled(slug, disabled);
    res.json({ slug, disabled });
  });

  // Backup provider: while `:slug` is disabled, its titles are served from
  // the backup, found by name (services/provider-fallback.service.ts).
  router.put("/providers/:slug/backup", async (req: Request, res: Response) => {
    const slug = Array.isArray(req.params.slug) ? req.params.slug[0]! : req.params.slug!;
    const raw = req.body?.backup;
    if (raw !== null && raw !== undefined && typeof raw !== "string") {
      res.status(400).json({ error: "backup must be a provider slug or null" });
      return;
    }
    const backup = typeof raw === "string" && raw.trim() ? raw.trim() : null;
    try {
      await platformHandler.fallback.set(slug, backup);
    } catch (err) {
      if (err instanceof FallbackConfigError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
    // Remember the library's titles while the source may still answer; the
    // admin doesn't wait on it.
    if (backup) platformHandler.fallback.startCapture(slug);
    res.json({ slug, backup });
  });

  // Reads the name of every library title of this source from the source
  // itself — even while it is disabled — so a backup can search by name.
  router.post("/providers/:slug/capture-titles", async (req: Request, res: Response) => {
    const slug = Array.isArray(req.params.slug) ? req.params.slug[0]! : req.params.slug!;
    if (!platformHandler.getProviderByName(slug)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    const started = platformHandler.fallback.startCapture(slug);
    res.status(started ? 202 : 200).json({ slug, started, capture: platformHandler.fallback.captureState(slug) });
  });

  router.get("/providers/:slug/backup/status", async (req: Request, res: Response) => {
    const slug = Array.isArray(req.params.slug) ? req.params.slug[0]! : req.params.slug!;
    if (!platformHandler.getProviderByName(slug)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    res.json({
      slug,
      backup: platformHandler.fallback.configuredBackup(slug),
      active: platformHandler.fallback.backupFor(slug) !== null,
      ...(await platformHandler.fallback.status(slug)),
    });
  });

  // Fixing inconsistencies: list titles whose stand-in needs a look, search
  // the backup, pin or reset a match by hand.
  const param = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0]! : (v ?? ""));
  const fallbackErr = (res: Response, err: unknown): void => {
    if (err instanceof FallbackConfigError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  };

  router.get("/providers/:slug/backup/issues", async (req: Request, res: Response) => {
    const slug = param(req.params.slug);
    if (!platformHandler.getProviderByName(slug)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    const filter = String(req.query.filter ?? "unmatched") as IssueFilter;
    try {
      res.json(
        await platformHandler.fallback.listIssues(slug, {
          filter,
          page: Number(req.query.page) || 1,
          q: typeof req.query.q === "string" ? req.query.q : "",
        }),
      );
    } catch (err) {
      fallbackErr(res, err);
    }
  });

  router.get("/providers/:slug/backup/search", async (req: Request, res: Response) => {
    const slug = param(req.params.slug);
    if (!platformHandler.getProviderByName(slug)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    try {
      const results = await platformHandler.fallback.searchBackup(
        slug,
        typeof req.query.q === "string" ? req.query.q : "",
        typeof req.query.showId === "string" ? req.query.showId : undefined,
      );
      res.json({ results });
    } catch (err) {
      fallbackErr(res, err);
    }
  });

  router.put("/providers/:slug/backup/map", async (req: Request, res: Response) => {
    const slug = param(req.params.slug);
    if (!platformHandler.getProviderByName(slug)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    const { showId, backupShowId } = req.body ?? {};
    if (typeof showId !== "string" || !showId) {
      res.status(400).json({ error: "showId is required" });
      return;
    }
    if (backupShowId !== null && typeof backupShowId !== "string") {
      res.status(400).json({ error: "backupShowId must be a string or null" });
      return;
    }
    try {
      await platformHandler.fallback.setMapping(slug, showId, backupShowId || null);
      res.json({ slug, showId, backupShowId: backupShowId || null });
    } catch (err) {
      fallbackErr(res, err);
    }
  });

  router.delete("/providers/:slug/backup/map/:showId", async (req: Request, res: Response) => {
    const slug = param(req.params.slug);
    if (!platformHandler.getProviderByName(slug)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    try {
      await platformHandler.fallback.clearMapping(slug, param(req.params.showId));
      res.json({ slug, showId: param(req.params.showId) });
    } catch (err) {
      fallbackErr(res, err);
    }
  });

  router.post("/providers/:slug/clear-cache", async (req: Request, res: Response) => {
    const slug = Array.isArray(req.params.slug) ? req.params.slug[0]! : req.params.slug!;
    if (!platformHandler.getProviderByName(slug)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    const keysDeleted = await platformHandler.clearProviderCache(slug);
    res.json({ slug, keysDeleted });
  });

  // ── Server self-update ─────────────────────────────────────
  // Policy only — the host-side updater/ process does the actual rebuild.

  router.get("/update", async (_req: Request, res: Response) => {
    res.json(await updateService.getStatus());
  });

  router.put("/update", async (req: Request, res: Response) => {
    const { enabled, auto_apply, repo } = req.body ?? {};
    res.json(await updateService.setSettings({ enabled, autoApply: auto_apply, repo }));
  });

  // Bypasses the release cache — this is the "check now" button.
  router.post("/update/check", async (_req: Request, res: Response) => {
    res.json(await updateService.getStatus(true));
  });

  router.post("/update/apply", async (req: Request, res: Response) => {
    const status = await updateService.requestUpdate(req.user!.email);
    if (!status.updateAvailable) {
      res.status(409).json({
        error: status.enabled
          ? "Already running the latest release."
          : "Updates are not enabled on this server.",
        status,
      });
      return;
    }
    res.json({ message: "Update requested.", status });
  });

  router.post("/update/cancel", async (_req: Request, res: Response) => {
    await updateService.cancelUpdate();
    res.json({ message: "Update request cancelled." });
  });

  router.get("/update/history", async (_req: Request, res: Response) => {
    res.json(await updateService.listHistory());
  });

  return router;
}
