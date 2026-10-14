/**
 * Tile maps on the client (docs/HEX_WORLD.md §6.9): an LRU of TILE_MAP_CACHE maps; the map of the room
 * the player is in is never evicted. A neighbour is prepared ahead of time — when a tile is chosen in the
 * lobby, at an open gate closer than GATE.PREFETCH_PX, and at the latest at the channel start — so the
 * hop's `switchRoom` finds it built. Maps come from MapWorker (map-worker.ts; the main thread when the
 * iframe gives no worker). `hashOf` is the mapHash C2S.GATE carries (computed once per map).
 *
 * The shared `generateMap` keeps every map it ever built (fine for one Steppe, not for a session of hops),
 * so tile maps go through this cache instead; Steppe ids still use generateMap.
 */
import { mapHash, type MapData } from "@extract/shared";
import { generateTileMap } from "./map-worker";

/** Maps kept (HW §6.9: three; the current one counts and is never evicted). */
export const TILE_MAP_CACHE = 3;

export type MapGen = (mapId: string) => Promise<MapData>;

export class MapCache {
  private readonly maps = new Map<string, MapData>();
  private readonly hashes = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<MapData>>();
  private current: string | null = null;
  /** Bumped by clear(): a build that started before it does not refill the cache. */
  private epoch = 0;

  constructor(
    private readonly gen: MapGen = generateTileMap,
    readonly cap = TILE_MAP_CACHE,
  ) {}

  /** The map of the room the player is in now (pinned against eviction). */
  setCurrent(mapId: string | null): void {
    this.current = mapId;
    if (mapId) this.touch(mapId);
  }

  currentId(): string | null {
    return this.current;
  }

  /** A built map, or null (marks it recently used). */
  get(mapId: string): MapData | null {
    const m = this.maps.get(mapId) ?? null;
    if (m) this.touch(mapId);
    return m;
  }

  has(mapId: string): boolean {
    return this.maps.has(mapId);
  }

  /** mapHash of a built map (null while it is not built). */
  hashOf(mapId: string): string | null {
    const m = this.maps.get(mapId);
    if (!m) return null;
    let h = this.hashes.get(mapId);
    if (!h) {
      h = mapHash(m);
      this.hashes.set(mapId, h);
    }
    return h;
  }

  /**
   * The mapHash a join or a hop sends (HW §6.9, §7.6): the hash of the map THIS client built, built now when
   * nothing prepared it ahead (Auto, a guest, a newcomer: the lobby builds only a chosen tile). Never the
   * server's own hash echoed back: the room's check (WP-7 `map_mismatch`) exists to refuse a drifting
   * generator. Rejects when this page cannot build the map.
   */
  async ownHash(mapId: string): Promise<string> {
    const m = await this.load(mapId);
    // From the map this call got, not from the cache: other builds finishing in the same tick (prefetches of
    // the gates near the player) may already have evicted it, and a hop must not fail on that.
    return this.hashOf(mapId) ?? mapHash(m);
  }

  /** Build in the background (no-op when built or in flight). */
  prefetch(mapId: string): void {
    void this.load(mapId).catch(() => {
      /* a failed prefetch is retried by the next load */
    });
  }

  /** The map, built once; concurrent calls share one build. */
  load(mapId: string): Promise<MapData> {
    const have = this.get(mapId);
    if (have) return Promise.resolve(have);
    let p = this.inflight.get(mapId);
    if (!p) {
      const epoch = this.epoch;
      p = this.gen(mapId).then(
        (m) => {
          if (epoch !== this.epoch) return m;
          this.inflight.delete(mapId);
          this.put(mapId, m);
          return m;
        },
        (err) => {
          if (epoch === this.epoch) this.inflight.delete(mapId);
          throw err;
        },
      );
      this.inflight.set(mapId, p);
    }
    return p;
  }

  /** Store a map built elsewhere (the renderer's own build of the current map). */
  put(mapId: string, m: MapData): void {
    // A new object for the id: its hash is computed again from it (never the previous object's).
    if (this.maps.get(mapId) !== m) this.hashes.delete(mapId);
    this.maps.delete(mapId);
    this.maps.set(mapId, m);
    this.evict();
  }

  /** Keys oldest → newest (tests). */
  keys(): string[] {
    return [...this.maps.keys()];
  }

  clear(): void {
    this.maps.clear();
    this.hashes.clear();
    this.inflight.clear();
    this.current = null;
    this.epoch++;
  }

  private touch(mapId: string): void {
    const m = this.maps.get(mapId);
    if (!m) return;
    this.maps.delete(mapId);
    this.maps.set(mapId, m);
  }

  private evict(): void {
    while (this.maps.size > this.cap) {
      let victim: string | null = null;
      for (const k of this.maps.keys()) {
        if (k !== this.current) {
          victim = k;
          break;
        }
      }
      if (victim === null) return;
      this.maps.delete(victim);
      this.hashes.delete(victim);
    }
  }
}

/** The page's tile map cache (one per tab; it outlives a room switch, not a page load). */
export const mapCache = new MapCache();
