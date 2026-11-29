// playlist.router.ts — /api/playlists. A user's own private playlists; every
// route is requireAuth and scoped to the token's user (see PlaylistService).
import { Router, type Request, type Response } from "express";
import type { Database } from "../database/db.js";
import type { Redis } from "../database/redis.js";
import { requireAuth } from "../auth/middleware.js";
import { apiLimiter } from "../auth/rateLimit.js";
import {
  MAX_ITEMS_PER_PLAYLIST,
  MAX_PLAYLISTS_PER_USER,
  PlaylistService,
} from "../services/playlist.service.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDER_RE = /^[a-z0-9_-]{1,64}$/i;

const str = (v: unknown): string => (Array.isArray(v) ? String(v[0] ?? "") : String(v ?? ""));

/** A `{provider, show_id}` pair as clients send it, or null if malformed. */
function readItem(v: unknown): { provider: string; show_id: string } | null {
  const o = v as { provider?: unknown; show_id?: unknown } | null;
  if (typeof o?.provider !== "string" || typeof o?.show_id !== "string") return null;
  if (!PROVIDER_RE.test(o.provider) || !o.show_id || o.show_id.length > 200) return null;
  return { provider: o.provider, show_id: o.show_id };
}

export function createPlaylistRouter(db: Database, redis: Redis): Router {
  const router = Router();
  const service = new PlaylistService(db);

  router.use(requireAuth, apiLimiter(redis));

  // The id in the path is checked once, here, so no handler ever hands a
  // malformed value to a `uuid` column (which would be a 500, not a 404).
  router.param("id", (req, res, next, id) => {
    if (!UUID_RE.test(str(id))) {
      res.status(404).json({ error: "Playlist not found." });
      return;
    }
    next();
  });

  router.get("/", async (req: Request, res: Response) => {
    res.json(await service.list(req.user!.sub));
  });

  // Before "/:id" so "containing" isn't read as an id.
  router.get("/containing", async (req: Request, res: Response) => {
    const item = readItem({ provider: req.query.provider, show_id: req.query.show_id });
    if (!item) {
      res.status(400).json({ error: "provider and show_id are required." });
      return;
    }
    res.json({ playlists: await service.containing(req.user!.sub, item.provider, item.show_id) });
  });

  router.post("/", async (req: Request, res: Response) => {
    const name = str(req.body?.name).trim();
    if (!name || name.length > 80) {
      res.status(400).json({ error: "A name of 1–80 characters is required." });
      return;
    }
    const description = str(req.body?.description).trim().slice(0, 300) || null;
    const created = await service.create(req.user!.sub, name, description);
    if (!created) {
      res.status(409).json({ error: `You can have up to ${MAX_PLAYLISTS_PER_USER} playlists.` });
      return;
    }
    res.status(201).json(created);
  });

  router.get("/:id", async (req: Request, res: Response) => {
    const found = await service.get(req.user!.sub, str(req.params.id));
    if (!found) {
      res.status(404).json({ error: "Playlist not found." });
      return;
    }
    res.json(found);
  });

  router.patch("/:id", async (req: Request, res: Response) => {
    const fields: { name?: string; description?: string | null } = {};
    if (req.body?.name !== undefined) {
      const name = str(req.body.name).trim();
      if (!name || name.length > 80) {
        res.status(400).json({ error: "A name of 1–80 characters is required." });
        return;
      }
      fields.name = name;
    }
    if (req.body?.description !== undefined) {
      fields.description = str(req.body.description).trim().slice(0, 300) || null;
    }
    if (!(await service.update(req.user!.sub, str(req.params.id), fields))) {
      res.status(404).json({ error: "Playlist not found." });
      return;
    }
    res.json({ message: "Updated." });
  });

  router.delete("/:id", async (req: Request, res: Response) => {
    if (!(await service.remove(req.user!.sub, str(req.params.id)))) {
      res.status(404).json({ error: "Playlist not found." });
      return;
    }
    res.json({ message: "Playlist deleted." });
  });

  router.post("/:id/items", async (req: Request, res: Response) => {
    const item = readItem(req.body);
    if (!item) {
      res.status(400).json({ error: "provider and show_id are required." });
      return;
    }
    const result = await service.addItem(req.user!.sub, str(req.params.id), item.provider, item.show_id);
    if (result === "not-found") res.status(404).json({ error: "Playlist not found." });
    else if (result === "full") res.status(409).json({ error: `A playlist holds up to ${MAX_ITEMS_PER_PLAYLIST} titles.` });
    else res.status(result === "added" ? 201 : 200).json({ message: result === "added" ? "Added." : "Already in the playlist." });
  });

  router.delete("/:id/items/:provider/:showId", async (req: Request, res: Response) => {
    const item = readItem({ provider: str(req.params.provider), show_id: str(req.params.showId) });
    if (!item || !(await service.removeItem(req.user!.sub, str(req.params.id), item.provider, item.show_id))) {
      res.status(404).json({ error: "That title isn't in the playlist." });
      return;
    }
    res.json({ message: "Removed." });
  });

  router.put("/:id/order", async (req: Request, res: Response) => {
    const raw = req.body?.items;
    if (!Array.isArray(raw) || raw.length > MAX_ITEMS_PER_PLAYLIST) {
      res.status(400).json({ error: "items must be an array of {provider, show_id}." });
      return;
    }
    const items = raw.map(readItem);
    if (items.some((i) => i === null)) {
      res.status(400).json({ error: "items must be an array of {provider, show_id}." });
      return;
    }
    if (!(await service.reorder(req.user!.sub, str(req.params.id), items as { provider: string; show_id: string }[]))) {
      res.status(404).json({ error: "Playlist not found." });
      return;
    }
    res.json({ message: "Order saved." });
  });

  return router;
}
