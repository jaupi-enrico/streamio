import { Router, type Request, type Response } from "express";
import type { UsageService } from "../services/usage.service.js";
import { secretMatches } from "../auth/secrets.js";

// Polled by server-up's `http-usage` integration (format `serverup`) with the
// shared secret in `X-Usage-Secret`. Not user auth: nothing here is a user.
// Unconfigured or failing answers are non-200 on purpose — server-up reads
// those as "unknown", which never counts as idle.
export function createUsageRouter(usage: UsageService): Router {
  const router = Router();

  router.get("/", (req: Request, res: Response) => {
    const expected = process.env.USAGE_SECRET;
    if (!expected) {
      res.status(503).json({ error: "Usage reporting not configured on this server." });
      return;
    }
    if (!secretMatches(req.header("X-Usage-Secret"), expected)) {
      res.status(401).json({ error: "Unauthorized", message: "Missing or invalid X-Usage-Secret header." });
      return;
    }
    try {
      res.set("Cache-Control", "no-store");
      res.json(usage.getUsage());
    } catch (err) {
      console.error("usage report failed:", err);
      res.status(500).json({ error: "Usage unavailable." });
    }
  });

  return router;
}
