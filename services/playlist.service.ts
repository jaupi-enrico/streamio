// playlist.service.ts
//
// A user's private, ordered playlists. Items are {provider, show_id} like the
// watchlist's rows — the title is resolved by the client — so a playlist can
// mix sources. Every query is scoped by `user_id`: a playlist that isn't the
// caller's is indistinguishable from one that doesn't exist.
import type { Database } from "../database/db.js";

export const MAX_PLAYLISTS_PER_USER = 50;
export const MAX_ITEMS_PER_PLAYLIST = 500;

export interface PlaylistSummary {
  id: string;
  name: string;
  description: string | null;
  item_count: number;
  updated_at: string;
}

export interface PlaylistItem {
  provider: string;
  show_id: string;
  position: number;
  added_at: string;
}

export type AddResult = "added" | "exists" | "full" | "not-found";

export class PlaylistService {
  constructor(private db: Database) {}

  async list(userId: string): Promise<PlaylistSummary[]> {
    return this.db.all<PlaylistSummary>(
      `SELECT p.id, p.name, p.description, p.updated_at,
              (SELECT COUNT(*)::int FROM playlist_items i WHERE i.playlist_id = p.id) AS item_count
         FROM playlists p
        WHERE p.user_id = $1
        ORDER BY p.updated_at DESC`,
      [userId],
    );
  }

  /** `null` when the user is at the playlist limit. */
  async create(userId: string, name: string, description: string | null): Promise<PlaylistSummary | null> {
    const count = await this.db.one<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM playlists WHERE user_id = $1`,
      [userId],
    );
    if ((count?.n ?? 0) >= MAX_PLAYLISTS_PER_USER) return null;
    const row = await this.db.one<PlaylistSummary>(
      `INSERT INTO playlists (user_id, name, description) VALUES ($1, $2, $3)
       RETURNING id, name, description, updated_at, 0 AS item_count`,
      [userId, name, description],
    );
    return row;
  }

  async get(
    userId: string,
    id: string,
  ): Promise<{ playlist: PlaylistSummary; items: PlaylistItem[] } | null> {
    const playlist = await this.db.one<PlaylistSummary>(
      `SELECT p.id, p.name, p.description, p.updated_at,
              (SELECT COUNT(*)::int FROM playlist_items i WHERE i.playlist_id = p.id) AS item_count
         FROM playlists p WHERE p.id = $1 AND p.user_id = $2`,
      [id, userId],
    );
    if (!playlist) return null;
    const items = await this.db.all<PlaylistItem>(
      `SELECT provider, show_id, position, added_at FROM playlist_items
        WHERE playlist_id = $1 ORDER BY position, added_at`,
      [id],
    );
    return { playlist, items };
  }

  async update(
    userId: string,
    id: string,
    fields: { name?: string; description?: string | null },
  ): Promise<boolean> {
    const rows = await this.db.all(
      `UPDATE playlists
          SET name = COALESCE($3, name),
              description = CASE WHEN $4::boolean THEN $5 ELSE description END,
              updated_at = now()
        WHERE id = $1 AND user_id = $2
        RETURNING id`,
      [id, userId, fields.name ?? null, fields.description !== undefined, fields.description ?? null],
    );
    return rows.length > 0;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const rows = await this.db.all(`DELETE FROM playlists WHERE id = $1 AND user_id = $2 RETURNING id`, [id, userId]);
    return rows.length > 0;
  }

  async addItem(userId: string, id: string, provider: string, showId: string): Promise<AddResult> {
    const owned = await this.db.one(`SELECT 1 FROM playlists WHERE id = $1 AND user_id = $2`, [id, userId]);
    if (!owned) return "not-found";

    const count = await this.db.one<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM playlist_items WHERE playlist_id = $1`,
      [id],
    );
    if ((count?.n ?? 0) >= MAX_ITEMS_PER_PLAYLIST) return "full";

    const rows = await this.db.all(
      `INSERT INTO playlist_items (playlist_id, provider, show_id, position)
       VALUES ($1, $2, $3, COALESCE((SELECT MAX(position) + 1 FROM playlist_items WHERE playlist_id = $1), 0))
       ON CONFLICT DO NOTHING
       RETURNING show_id`,
      [id, provider, showId],
    );
    if (!rows.length) return "exists";
    await this.db.query(`UPDATE playlists SET updated_at = now() WHERE id = $1`, [id]);
    return "added";
  }

  async removeItem(userId: string, id: string, provider: string, showId: string): Promise<boolean> {
    const rows = await this.db.all(
      `DELETE FROM playlist_items i
        USING playlists p
        WHERE i.playlist_id = p.id AND p.id = $1 AND p.user_id = $2
          AND i.provider = $3 AND i.show_id = $4
        RETURNING i.show_id`,
      [id, userId, provider, showId],
    );
    if (rows.length) await this.db.query(`UPDATE playlists SET updated_at = now() WHERE id = $1`, [id]);
    return rows.length > 0;
  }

  /**
   * Replaces the order with `items` (first = position 0). Items the playlist
   * doesn't hold are ignored, and any it holds that the list omits keep their
   * relative order after the listed ones — a stale client can reorder but can
   * never delete by leaving something out.
   */
  async reorder(
    userId: string,
    id: string,
    items: { provider: string; show_id: string }[],
  ): Promise<boolean> {
    const owned = await this.db.one(`SELECT 1 FROM playlists WHERE id = $1 AND user_id = $2`, [id, userId]);
    if (!owned) return false;

    const current = await this.db.all<{ provider: string; show_id: string }>(
      `SELECT provider, show_id FROM playlist_items WHERE playlist_id = $1 ORDER BY position, added_at`,
      [id],
    );
    const key = (i: { provider: string; show_id: string }) => `${i.provider}\u0000${i.show_id}`;
    const held = new Set(current.map(key));
    const seen = new Set<string>();
    const ordered: { provider: string; show_id: string }[] = [];
    for (const i of items) {
      if (held.has(key(i)) && !seen.has(key(i))) {
        seen.add(key(i));
        ordered.push(i);
      }
    }
    for (const i of current) if (!seen.has(key(i))) ordered.push(i);

    await this.db.query(
      `UPDATE playlist_items i SET position = v.pos
         FROM (SELECT * FROM unnest($2::text[], $3::text[], $4::int[]) AS t(provider, show_id, pos)) v
        WHERE i.playlist_id = $1 AND i.provider = v.provider AND i.show_id = v.show_id`,
      [id, ordered.map((o) => o.provider), ordered.map((o) => o.show_id), ordered.map((_, n) => n)],
    );
    await this.db.query(`UPDATE playlists SET updated_at = now() WHERE id = $1`, [id]);
    return true;
  }

  /** Which of the user's playlists already hold this title — drives the
   *  checkboxes in the "Add to playlist" menu. */
  async containing(userId: string, provider: string, showId: string): Promise<string[]> {
    const rows = await this.db.all<{ playlist_id: string }>(
      `SELECT i.playlist_id FROM playlist_items i
         JOIN playlists p ON p.id = i.playlist_id
        WHERE p.user_id = $1 AND i.provider = $2 AND i.show_id = $3`,
      [userId, provider, showId],
    );
    return rows.map((r) => r.playlist_id);
  }
}
