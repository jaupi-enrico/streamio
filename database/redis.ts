// db/Redis.ts
import { createClient, RedisClientType } from "redis";

/** See `Redis.incrementWindow`. Plain EXPIRE (not EXPIRE NX) keeps it
 *  working on Redis older than 7. */
const INCREMENT_WINDOW_SCRIPT = `
local count = redis.pcall('INCR', KEYS[1])
if type(count) == 'table' and count.err then
  redis.call('DEL', KEYS[1])
  count = redis.call('INCR', KEYS[1])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

export class Redis {
  private client: RedisClientType;
  private connected: boolean = false;

  constructor(url?: string) {
    this.client = createClient({
      url: url || process.env.REDIS_URL || "redis://redis:6379",
    });

    this.client.on("error", (err) => {
      console.error("Redis error:", err);
    });
  }

  async connect() {
    if (this.connected) return;

    await this.client.connect();
    this.connected = true;
  }

  async get<T = any>(key: string): Promise<T | null> {
    const value = await this.client.get(key);

    if (typeof value !== "string") {
      return null;
    }

    return JSON.parse(value) as T;
  }

  async set(key: string, value: any, ttlSeconds?: number) {
    const serialized = JSON.stringify(value);

    if (ttlSeconds) {
      await this.client.set(key, serialized, {
        EX: ttlSeconds,
      });
    } else {
      await this.client.set(key, serialized);
    }
  }

  async del(key: string) {
    await this.client.del(key);
  }

  async exists(key: string) {
    return (await this.client.exists(key)) === 1;
  }

  async close() {
    await this.client.quit();
  }

  async increment(key: string): Promise<number> {
    return this.client.incr(key);
  }

  /**
   * Fixed-window counter: increments `key` and returns the new count plus the
   * seconds left in its window. The expiry is set only when the window opens
   * (or when the key somehow has none), never refreshed by later hits — so the
   * count really does reset `ttlSeconds` after the first request, however
   * steady the traffic. Refreshing it on every hit turns "N per window" into
   * "N until the caller pauses for a whole window", which a viewer streaming
   * HLS segments every few seconds never does.
   *
   * One script, so INCR and EXPIRE can't be split by a crash between them
   * (a key left without a TTL would never reset). A key holding something INCR
   * can't parse — a counter written by the old JSON-encoded `set` — is
   * replaced by a fresh window rather than failing the request.
   */
  async incrementWindow(key: string, ttlSeconds: number): Promise<{ count: number; ttl: number }> {
    const reply = (await this.client.eval(INCREMENT_WINDOW_SCRIPT, {
      keys: [key],
      arguments: [String(ttlSeconds)],
    })) as [number, number];
    return { count: Number(reply[0]), ttl: Number(reply[1]) };
  }
  async delete(key: string): Promise<void> {
    await this.client.del(key);
  }

  /**
   * Deletes every key matching `pattern` via non-blocking SCAN + batched DEL.
   * Never KEYS — that blocks the whole Redis event loop on a large keyspace.
   * Returns the number of keys actually deleted.
   */
  async deleteByPattern(pattern: string): Promise<number> {
    let deleted = 0;

    // scanIterator already yields keys in COUNT-sized batches per cursor
    // step, so each batch is deleted as it arrives rather than buffered.
    for await (const batch of this.client.scanIterator({ MATCH: pattern, COUNT: 100 })) {
      if (batch.length) {
        deleted += await this.client.del(batch);
      }
    }
    return deleted;
  }
}