/**
 * In-memory write throttle of the analytics upserts (pure; one per process): a key passes at most once
 * per `windowMs`. The key carries the UTC day and the platform, so a new day or a platform switch
 * writes at once. A lost map (restart, second instance) only costs one extra upsert per actor.
 */
export class WriteThrottle {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  /** True when the caller should write now (and records it). */
  take(key: string, now = Date.now()): boolean {
    const at = this.last.get(key);
    if (at !== undefined && now - at < this.windowMs) return false;
    this.last.delete(key);
    this.last.set(key, now);
    if (this.last.size > this.maxKeys) {
      // Insertion order = oldest first: drop the stale ones, then the oldest if still too many.
      for (const [k, t] of this.last) {
        if (this.last.size <= this.maxKeys && now - t < this.windowMs) break;
        this.last.delete(k);
      }
    }
    return true;
  }

  get size(): number {
    return this.last.size;
  }
}

/** Activity writes: at most one per actor, day and platform every 5 minutes. */
export const ACTIVITY_WINDOW_MS = 5 * 60_000;
