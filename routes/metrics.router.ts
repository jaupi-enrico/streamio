// metrics.router.ts — /internal/metrics, the Prometheus scrape endpoint.
//
// Off unless METRICS_TOKEN is set, and then bearer-gated with a constant-time
// compare, like the other /internal routes. When it is off the route answers
// 404 rather than 401: an install that never asked for metrics shouldn't
// advertise that the endpoint exists.
import { Router, type Request, type Response } from "express";
import { secretMatches } from "../auth/secrets.js";
import { renderMetrics } from "../services/metrics.service.js";

export function createMetricsRouter(): Router {
  const router = Router();

  router.get("/", async (req: Request, res: Response) => {
    const expected = process.env.METRICS_TOKEN?.trim();
    if (!expected) {
      res.status(404).end();
      return;
    }
    const bearer = req.get("authorization")?.replace(/^Bearer\s+/i, "");
    const supplied = bearer || req.get("x-metrics-token");
    if (!secretMatches(supplied, expected)) {
      res.status(401).json({ error: "Invalid metrics token." });
      return;
    }
    const { contentType, body } = await renderMetrics();
    res.setHeader("Content-Type", contentType);
    res.send(body);
  });

  return router;
}
