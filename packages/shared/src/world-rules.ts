/**
 * Rules book, world part (docs/HEX_WORLD.md §2–§8, §12): every number of the hex world in one place.
 * The web, the game server, the client and /season/rules import these objects; nobody writes a
 * world number by hand (ui-numbers.test.ts). Numbers are starting values until Rules v1.0 freezes
 * them (WORLD_RULES_V, scripts/rules-digest.mjs); a change after the freeze goes through the public
 * changelog from the next season week (GUILD_SEASON_RULES.md §8.7).
 *
 * Only constants and small pure functions live here. Hex math (coords, layout s1a, schedule, inHex)
 * is map/hex/* (WP-4); the generator is WP-5.
 */
import { WORLD } from "./constants.js";
import { PARTY } from "./party.js";

/** Bump on any change of a world rule (with a public changelog line once frozen). */
export const WORLD_RULES_V = "1.0-draft";

/** Tile tier: T1 next to the lobby … T4 on the rim of the world. */
export type TileTier = 1 | 2 | 3 | 4;
/** Tiers that host resource events, bosses and gates priced by stake. */
export type DeepTier = 2 | 3 | 4;
export const TILE_TIERS: readonly TileTier[] = [1, 2, 3, 4];
export const DEEP_TIERS: readonly DeepTier[] = [2, 3, 4];

const MIN = 60_000;
const HOUR = 60 * MIN;

// ---------------------------------------------------------------- §2 tiles, §3 time

/** Edge slot = direction index, the same in the DB, BattleState and the UI (HW §2.2). */
export type EdgeSlot = 0 | 1 | 2 | 3 | 4 | 5;
export const EDGE_SLOTS: readonly EdgeSlot[] = [0, 1, 2, 3, 4, 5];

/** Blocks per side of the tile's square grid (the Steppe keeps WORLD.BLOCKS). */
const HEX_BLOCKS = 16;

export const TILE = {
  /** One layout for every server; a new one only on a season boundary. */
  LAYOUT_ID: "s1a",
  /**
   * Square generator grid: 16 blocks × 1 024 px = 16 384 px; only the inscribed hexagon is playable
   * (Vlad 14.10). The block, the terrain cell and the cycle are the engine's (WORLD), not a second copy.
   */
  BLOCKS: HEX_BLOCKS,
  BLOCK: WORLD.BLOCK,
  SIZE: HEX_BLOCKS * WORLD.BLOCK,
  /**
   * Playable zone: a flat-top hexagon, centre (CX, CY), R to a vertex (vertices x 40 / 16 344 at y 8 192),
   * A to an edge (edges N/S at y 1 132 / 15 252). Membership with integers only: dy ≤ A and
   * 2A·dx + R·dy ≤ 2A·R. Area 165 blocks² = 65 % of the square.
   */
  HEX: { CX: 8_192, CY: 8_192, R: 8_152, A: 7_060 },
  /** Everything outside the hexagon is RIM ground: no walking, no bullets, no loot. */
  RIM: "rim",
  /** Terrain and walk grids cover the whole square; cells whose centre is outside the hexagon are RIM. */
  TERRAIN_CELL: WORLD.TERRAIN_CELL,
  WALK_CELL: 32,
  /** Hex area in blocks² (density per area, TILE_SPOTS / balanceTiers). */
  HEX_AREA_BLOCKS2: 165,
  /**
   * Edge slots (HW §2.2 table): name, axial direction (dq, dr) and the gate centre (middle of the hex
   * edge). Crossing edge e of tile A lands at gate (e + 3) % 6 of A + dir(e).
   */
  EDGES: [
    { slot: 0, name: "N", dq: 0, dr: -1, gateX: 8_192, gateY: 1_132 },
    { slot: 1, name: "NE", dq: 1, dr: -1, gateX: 14_306, gateY: 4_662 },
    { slot: 2, name: "SE", dq: 1, dr: 0, gateX: 14_306, gateY: 11_722 },
    { slot: 3, name: "S", dq: 0, dr: 1, gateX: 8_192, gateY: 15_252 },
    { slot: 4, name: "SW", dq: -1, dr: 1, gateX: 2_078, gateY: 11_722 },
    { slot: 5, name: "NW", dq: -1, dr: 0, gateX: 2_078, gateY: 4_662 },
  ],
  /** Edge kinds: gate (a neighbour), home (the neighbour is the lobby: E0), rim (no neighbour). */
  EDGE_KINDS: ["gate", "home", "rim"],
  /** Map id regex of a hex tile ("hex/<layoutId>/<q>/<r>"), checked in reports. */
  MAP_ID_RE: "^hex/[a-z0-9]{2,8}/-?\\d{1,2}/-?\\d{1,2}$",
  /** Generator version of hex tiles (MAP_GEN_VERSION 5 stays with the Steppe). */
  GEN_VERSION: 1,
  // ---- §3 time
  /** Every tile has its own 45-minute cycle on the engine's UTC grid; one map instance per cycle, no overlapping copies. */
  CYCLE_MS: WORLD.CYCLE_MS,
  /** Phase of a tile: slot(q, r) = mod(PHASE_Q·q + PHASE_R·r, PHASES); phase step 5 min. */
  PHASES: 9,
  PHASE_STEP_MS: 5 * MIN,
  PHASE_Q: 2,
  PHASE_R: 5,
  /** The room is created this long before its cycle starts. */
  PREWARM_MS: 30_000,
  /** Entry from the lobby closes this long before the wipe. */
  LOBBY_ENTRY_CLOSE_MS: 10 * MIN,
  /** Minimum time to the wipe for `Auto`, the first raid and newbies. */
  AUTO_PICK_MIN_LEFT_MS: 20 * MIN,
  /** The room is destroyed this long after its wipe. */
  HARD_STOP_MS: 60_000,
  /** Wipe warning thresholds, seconds (§12.4). */
  WARN_AT_S: [600, 300, 180, 60, 10],
} as const;

// ---------------------------------------------------------------- §4 open part of the world

export type OpenLevel = 0 | 1 | 2 | 3;
export type SectorId = "A" | "B" | "C";

export const OPEN_LEVEL = {
  /**
   * What each level opens. L0 Core is an explicit list (sector A, rings 1–2); L1–L3 open whole
   * sectors in the order A → C → B. `minP75` — p75 of concurrent ACTIVE players over 7 days.
   */
  LEVELS: [
    { level: 0, name: "Core", tiles: ["1,0", "1,-1", "1,-2", "2,-2", "2,-1", "2,0"], sectors: [], minP75: 0 },
    { level: 1, name: "Sector A", tiles: [], sectors: ["A"], minP75: 24 },
    { level: 2, name: "Sectors A + C", tiles: [], sectors: ["A", "C"], minP75: 80 },
    { level: 3, name: "Whole world", tiles: [], sectors: ["A", "B", "C"], minP75: 160 },
  ],
  /** Number of open tiles per level (a layout test checks it). */
  TILE_COUNT: [6, 9, 18, 27],
  /** Recalculated daily at this UTC time in cron economy-daily. */
  RECALC_AT_UTC: "00:05",
  /** A level goes down only when its condition held this many days in a row; up — at once. */
  DOWN_AFTER_DAYS: 2,
  /** Emergency raise: open tiles ≥ 70 % of SEAT.CAP for 10 minutes. */
  RUSH_FILL: 0.7,
  RUSH_HOLD_MS: 10 * MIN,
  /**
   * W writes an openSeatFill sample this often. The window counts only when the samples from the
   * anchor through `now` are at most RUSH_SAMPLE_GAP_MS apart: one missed sample is fine, a stalled
   * sampler (or a stale anchor) raises nothing.
   */
  RUSH_SAMPLE_EVERY_MS: MIN,
  RUSH_SAMPLE_GAP_MS: 2 * MIN,
  /** No manual override in the last days of a season. */
  NO_OVERRIDE_LAST_DAYS: 14,
} as const;

/** Level the p75 of concurrent active players earns (before the DOWN_AFTER_DAYS hysteresis). */
export function openLevelForP75(p75: number): OpenLevel {
  let out: OpenLevel = 0;
  for (const l of OPEN_LEVEL.LEVELS) if (Number.isFinite(p75) && p75 >= l.minP75) out = l.level as OpenLevel;
  return out;
}

// ---------------------------------------------------------------- §5 servers and hosts

export const SERVER = {
  /** Players per server (Vlad). */
  CAPACITY: 500,
  /** Active session: level ≥ 5, stake ≥ 150 ¢ (stakeCentsOf), input within the last 2 minutes. */
  ACTIVE: { MIN_LEVEL: 5, MIN_STAKE_CENTS: 150, INPUT_WITHIN_MS: 2 * MIN },
  /** A new server opens when EVERY server is on L3 and active_fill ≥ 90 % for 10 minutes. */
  NEW_AT_FILL: 0.9,
  NEW_HOLD_MS: 10 * MIN,
  /** A server (not the first) under 10 % active_fill for 6 h goes draining. */
  DRAIN_FILL: 0.1,
  DRAIN_HOLD_MS: 6 * HOUR,
  /** Host processes per server (eu1-h1..h4), ports 127.0.0.1:2571–2574. */
  HOSTS: 4,
  HOST_PORT_BASE: 2_571,
  /** Host polls GET /api/world/assignment this often. */
  ASSIGNMENT_POLL_MS: 2_000,
  HEARTBEAT_MS: 5_000,
  /** A host without heartbeat this long is offline (gate state `offline`). */
  OFFLINE_AFTER_MS: 20_000,
  /** No humans, bodies or hops this long → the room sleeps; asleep it ticks timers at 1 Hz. */
  SLEEP_AFTER_MS: 60_000,
  SLEEP_TICK_HZ: 1,
  /** Rooms without a heartbeat this long are voided. */
  STALE_VOID_MS: 15 * MIN,
} as const;

/** Server picker errors (HW §5.3). */
export type ServerPickError = "in_raid" | "server_full" | "party_elsewhere";

/** Player label of a server picker error; `server` — the server it points to ("EU-1"). */
export function serverPickErrorLabel(code: ServerPickError, server: string): string {
  switch (code) {
    case "in_raid":
      return `Your gear is in a raid on ${server}`;
    case "server_full":
      return `Server is full — try ${server}`;
    case "party_elsewhere":
      return `Your party is on ${server}. Switch?`;
  }
}

/** Server picker footer (HW §12.5) from SERVER.NEW_AT_FILL: "A new server opens when every server is 90% full." */
export function newServerLabel(): string {
  return `A new server opens when every server is ${fmtPct(SERVER.NEW_AT_FILL)} full.`;
}

// ---------------------------------------------------------------- §6 tile generator

export type ZoneSizeClass = "S" | "M" | "L";
export type Biome = "farmland" | "steppe" | "forest" | "badlands" | "industrial";
export const BIOMES: readonly Biome[] = ["farmland", "steppe", "forest", "badlands", "industrial"];
/** Event yard building sets; the index is BattleState.siteKind (0 = idle, no event). */
export type SiteKind = "idle" | "oilfield" | "waterworks" | "scrapyard" | "crash" | "vault" | "lab" | "convoy";
export const SITE_KINDS: readonly SiteKind[] = ["idle", "oilfield", "waterworks", "scrapyard", "crash", "vault", "lab", "convoy"];

/** Boss of a tile tier (the event boss of RES_PLAN.BOSS_KIND and the recipe's boss point). */
export type TileBossKind = "warden" | "foreman" | "commander";

/** One POI zone of a recipe (HW §6.3). */
export interface ZoneRecipe {
  /** Loot tier of the zone. */
  tier: 1 | 2 | 3 | 4;
  /** Largest size, blocks (inside its GEN.ZONE_SIZES class). */
  size: number;
  /** "centre": the T1 L zone in the hex centre; "corner": one of the six hex corners (the seed orders them). */
  at: "centre" | "corner";
  /** The boss point sits next to this zone (exactly one zone on T2–T4, none on T1). */
  boss: boolean;
}
export interface PoiRecipe {
  pois: number;
  /** Zones, each with ITS tier and size (the HW §6.3 table row read zone by zone). */
  zones: readonly ZoneRecipe[];
  boss: TileBossKind | null;
}
const zr = (tier: ZoneRecipe["tier"], size: number, at: ZoneRecipe["at"] = "corner", boss = false): ZoneRecipe => ({ tier, size, at, boss });

export const GEN = {
  /**
   * POI recipe by tile tier (HW §6.3), zone by zone: T1 — the L 4.4 centre is a tier-2 zone, five
   * corners of 3.0 (four tier 1, one tier 2); T2 — the 3.2 zone is tier 3 (Warden next to it), the
   * rest tier 2; T3 — the 3.2 zone is tier 4 (Foreman), three tier-3 zones of 3.0, the 2.6 zone is
   * tier 2; T4 — two tier-4 zones of 3.2 (Commander next to one), two tier-3 zones of 3.0.
   */
  RECIPES: {
    1: { pois: 6, zones: [zr(2, 4.4, "centre"), zr(1, 3.0), zr(1, 3.0), zr(1, 3.0), zr(1, 3.0), zr(2, 3.0)], boss: null },
    2: { pois: 6, zones: [zr(3, 3.2, "corner", true), zr(2, 3.0), zr(2, 3.0), zr(2, 2.6), zr(2, 2.6), zr(2, 2.6)], boss: "warden" },
    3: { pois: 5, zones: [zr(4, 3.2, "corner", true), zr(3, 3.0), zr(3, 3.0), zr(3, 3.0), zr(2, 2.6)], boss: "foreman" },
    4: { pois: 4, zones: [zr(4, 3.2, "corner", true), zr(4, 3.2), zr(3, 3.0), zr(3, 3.0)], boss: "commander" },
  } as Readonly<Record<TileTier, PoiRecipe>>,
  /** Zone size classes, blocks (M narrowed from 3.0–3.6: a hex corner is tighter). L only in the T1 centre. */
  ZONE_SIZES: { S: [2.2, 2.6], M: [2.8, 3.2], L: [4.0, 4.4] },
  /** Zones of tier ≥ 3 are one of these kinds. */
  DEEP_ZONE_KINDS: ["military", "industrial", "rail"],
  /**
   * Locked rooms per tile tier (the locks.ts layer: a barred room opened by key_t2..t4, HW §10.7).
   * Not the "safe" containers: their count is TILE_SPOTS.TIERS[t].safes (HW §6.4, balanceSafes).
   */
  LOCKED_ROOMS: { 1: 0, 2: 1, 3: 2, 4: 2 },
  /** Biomes: forest share, river chance, POI weights for zones of tier ≤ 2. */
  BIOMES: {
    farmland: { forest: 0.25, river: 0.3, poi: { farm: 3, village: 2, gas: 1 } },
    steppe: { forest: 0.4, river: 0.5, poi: { village: 3, farm: 2, gas: 1, checkpoint: 1, lumber: 1 } },
    forest: { forest: 0.62, river: 0.4, poi: { lumber: 3, village: 1, military: 1 } },
    badlands: { forest: 0.15, river: 0, poi: { gas: 2, quarry: 2, checkpoint: 1, military: 1 } },
    industrial: { forest: 0.3, river: 0.3, poi: { industrial: 3, rail: 2, quarry: 1 } },
  },
  /** Zone placement grid and margins, blocks (HW §6.2 step 4). */
  ZONE_GRID_BLOCKS: 0.25,
  ZONE_EDGE_MARGIN_BLOCKS: 0.6,
  ZONE_SITE_MARGIN_BLOCKS: 0.5,
  ZONE_GAP_BLOCKS: 1.0,
  /** A corner zone aims at its hex vertex shifted by the seed at most this far (each axis); zone layouts tried before the recipe comes up short. */
  ZONE_CORNER_JITTER_PX: 900,
  ZONE_ATTEMPTS: 12,
  /** Zones keep this far beyond an extract's radius, and this far off the gate corridors (the rule is «outside»; the pad is the generator's margin). */
  ZONE_EXTRACT_CLEAR_PX: 400,
  ZONE_CORRIDOR_PAD_PX: 128,
  /** Roads: asphalt / dirt width, px; MST + this many extra edges. */
  ROAD_ASPHALT_PX: 256,
  ROAD_DIRT_PX: 160,
  ROAD_EXTRA_EDGES: 1,
  /**
   * NPC road camps per tile, on the gate, home and link roads (validateTile wants exactly this many):
   * first with the Steppe's clearances (NPC.ROAD_CAMP_ZONE_CLEAR_PX from zones, NPC.ROAD_CAMP_SEP_PX
   * apart), the rest with ROAD_CAMP_RELAXED — a hex corner zone leaves little road 1 000 px clear:
   * ZONE_CLEAR_PX from zones, candidates every STEP_PX, apart by SEP_PX, still short — by
   * NPC.POST_MIN_SEP_PX (the spacing of any two posts).
   */
  ROAD_CAMPS: 2,
  ROAD_CAMP_RELAXED: { ZONE_CLEAR_PX: 256, SEP_PX: 2_000, STEP_PX: 128 },
  /** River: at least this many crossings, this far from gates and the yard. */
  RIVER_MIN_CROSSINGS: 2,
  RIVER_CLEAR_PX: 1_500,
  /**
   * River course (HW §6.2 «Как это сделано»): mouths this far apart; the course deeper than
   * RIVER_INNER_DEPTH_PX from the hex edge between them; its centre line this far from zones (bank and
   * 64 px: the Steppe river's half width 210 + bank 96 + 64) and from extracts; searched on a grid of
   * RIVER_CELL_PX, simplified within RIVER_SIMPLIFY_PX; RIVER_PAIRS mouth pairs per zone layout and
   * RIVER_ZONE_REDRAWS layouts before the tile goes without its river.
   */
  RIVER_MIN_SPAN_PX: 4_096,
  RIVER_INNER_DEPTH_PX: 768,
  RIVER_ZONE_CLEAR_PX: 370,
  RIVER_EXTRACT_CLEAR_PX: 900,
  RIVER_CELL_PX: 128,
  RIVER_SIMPLIFY_PX: 192,
  RIVER_PAIRS: 12,
  RIVER_ZONE_REDRAWS: 16,
  /** Fords (SHALLOW squares of this side) keep this far from bridges and from each other. */
  RIVER_FORD_PX: 512,
  RIVER_FORD_SEP_PX: 1_500,
  /** A bridge deck is this much wider than its road on each side near the crossing (a slanted crossing stays walkable). */
  BRIDGE_PAD_PX: 96,
  // ---- §6.6 event yard (T2–T4)
  /** 4 × 4 blocks plus a 512 px field. */
  SITE_BLOCKS: 4,
  SITE_MARGIN_PX: 512,
  /** Yard centre = hex centre shifted by the seed, at most this far. */
  SITE_CENTER_MAX_SHIFT_PX: 512,
  /** Yard field deeper than this from the hex edge; ≥ 3 000 px from spawns; ≥ 2 roads from different gates. */
  SITE_EDGE_DEPTH_PX: 300,
  SITE_SPAWN_CLEAR_PX: 3_000,
  SITE_MIN_ROADS: 2,
  /**
   * Yard base (HW §6.6 `GEN.SITE_BASE`): a fence with 4 passes ≥ 256 px, 6 covers that block
   * SOLID MOVE|SHOT, yard ground GRAVEL / CONCRETE (TERRAIN keys of map/surface.ts) — the gate roads
   * to the yard's hub cross it as ROAD_GROUND (their own DIRT / ASPHALT). The covers stand on a ring
   * COVER_RING_PX from the yard centre; a ring slot a road takes slides along its side up to
   * COVER_SHIFT_MAX_PX (steps of COVER_SHIFT_STEP_PX) and in or out by COVER_RADIAL_PX, then the
   * spare rings COVER_SPARE_RINGS_PX (12 directions) fill up.
   */
  SITE_BASE: {
    FENCE_PASSES: 4, PASS_MIN_PX: 256, COVERS: 6, COVER_FLAGS: ["MOVE", "SHOT"], GROUND: ["GRAVEL", "CONCRETE"], ROAD_GROUND: ["DIRT", "ASPHALT"],
    COVER_RING_PX: 1_300, COVER_SHIFT_MAX_PX: 768, COVER_SHIFT_STEP_PX: 256, COVER_RADIAL_PX: 256, COVER_SPARE_RINGS_PX: [1_000, 1_650],
  },
  /** Convoy start / end anchors: this far in from their gate centres, on the convoy path. */
  SITE_CONVOY_INSET_PX: 320,
  /** Idle set: 6–8 covers. */
  SITE_IDLE_COVERS: [6, 8],
  /** Building sets are islands ≤ 256 px wide with corridors ≥ 256 px. */
  SITE_ISLAND_MAX_PX: 256,
  SITE_CORRIDOR_MIN_PX: 256,
  /** Yard posts in a cycle without an event (part of the garrison). */
  SITE_POSTS: { 2: 8, 3: 10, 4: 12 },
  // ---- §6.8 validateTile
  /** Containers, loot spots, posts, boss and drop points, yard anchors: deeper than this from the hex edge. */
  VALIDATE_EDGE_DEPTH_PX: 64,
  /** p95 of tile generation in Node, and the phone budget (WP-6 measures). */
  GEN_P95_NODE_MS: 250,
  GEN_PHONE_BUDGET_MS: 400,
  /** Property set of validateTile: seeds per tier × every yard set. */
  VALIDATE_SEEDS: 300,
  // ---- §6.9 client
  /** Map LRU of the client (the current map is never evicted). */
  CLIENT_MAP_LRU: 3,
  /** Chunks entirely outside the hexagon (drawn as one rim fill, not baked). */
  RIM_CHUNKS: 68,
} as const;

// ---------------------------------------------------------------- §6.5 NPC per tile

export const NPC_TILE = {
  /**
   * By tile tier: garrison posts (yard posts included), class mix %, reserve for an event or boss,
   * npcCap (alive at once), spawnBudget (spawns per cycle), runtime reserve kept for humans.
   */
  TIERS: {
    1: { garrison: 30, mix: { low: 70, mid: 30 }, eventReserve: 0, npcCap: 30, spawnBudget: 70, humanReserve: 240 },
    2: { garrison: 55, mix: { low: 15, mid: 65, high: 20 }, eventReserve: 15, npcCap: 70, spawnBudget: 110, humanReserve: 168 },
    3: { garrison: 80, mix: { mid: 15, high: 60, top: 25 }, eventReserve: 20, npcCap: 100, spawnBudget: 150, humanReserve: 144 },
    4: { garrison: 105, mix: { high: 30, top: 70 }, eventReserve: 30, npcCap: 135, spawnBudget: 190, humanReserve: 120 },
  },
  /**
   * The generator (HW §6.5 «В коде»): the garrison is the mean of rollNpcSpawns over GARRISON_SEEDS
   * fixed match seeds; validateTile wants it within ± GARRISON_TOL of TIERS[t].garrison (outposts top
   * it up to within a third of that) and each class of the mix within ± MIX_TOL of the garrison
   * (classes outside the mix: none). Outposts stay OUTPOST_ZONE_CLEAR_PX outside zone rects.
   */
  GARRISON_SEEDS: 16,
  GARRISON_TOL: 0.1,
  MIX_TOL: 0.03,
  OUTPOST_ZONE_CLEAR_PX: 256,
  /** Human reserve = this × the largest seat capacity of the tile (SEAT.CAP via gates + RIVAL_EXTRA). */
  HUMAN_RESERVE_PER_SEAT: 6,
  /** Runtime index space of a room and the headroom kept for NPC respawns: 512 − 64 = 448 alive at once. */
  RUNTIMES: 512,
  RUNTIME_HEADROOM: 64,
  /** Respawn: 1 NPC per post after 15 min, only up to npcCap, never closer than 3 600 px to humans. */
  RESPAWN_MS: 15 * MIN,
  RESPAWN_CLEAR_PX: 3_600,
  /** T4 only, the same for everyone: aim sloppiness × 0.88, reaction −100 ms. */
  T4_MOD: { AIM_SLOPPINESS_MULT: 0.88, REACTION_DELTA_MS: -100 },
  /** Dead NPC indices go to the free-list after this quarantine (§7.8). */
  FREE_LIST_QUARANTINE_MS: 10_000,
} as const;

// ---------------------------------------------------------------- §7 gates

/** BattleState.gates `st` codes (HW §7.2). */
export const GATE_STATE = { OPEN: 0, WARN: 1, CLOSED_WIPE: 2, FULL: 3, SEALED: 4, OPENING: 5, OFFLINE: 6, DRAIN: 7 } as const;
export type GateStateCode = (typeof GATE_STATE)[keyof typeof GATE_STATE];
/** Gate labels without a destination (open / warn are built by the client from the layout and the timers). */
export const GATE_STATE_LABEL: Readonly<Record<GateStateCode, string>> = {
  0: "Open",
  1: "Wipe soon",
  2: "Closed — wipe",
  3: "Tile full",
  4: "Sealed",
  5: "Opening…",
  6: "Offline",
  // The draining server sends everyone home: gates only toward the lobby tier (MAINTENANCE, HW §15).
  7: `Maintenance — only toward ${tierName(TILE_TIERS[0]!)}`,
};

/** Reserve refusals (`ev {t:"gate", slot, deny}`), HW §7.2. */
export type GateDeny =
  | "kit_light" | "guild_limit" | "party_no_room" | "tile_full" | "arrivals_limit"
  | "reserve_cooldown" | "in_combat" | "too_late" | "update_required" | "busy"
  // WP-8 (HW §7.3, §7.6, §8.5): W refused the commit (`Gate failed — try again`, the raider stands at the gate again);
  // the personal flags (SelfState.gateFlags) as refusals of a reserve W checked itself.
  | "failed" | "first_raid" | "newbie";
/**
 * Refusal labels as templates (HW §7.2): `{name}` is filled by gateDenyLabel from the rules and the
 * refusal's numbers — `Kit too light for T3 · 240/300`, `Guild limit on this tile 8/8`,
 * `Gate busy — try again in 0:30`. The UI never writes these numbers itself (ui-numbers.test.ts).
 */
export const GATE_DENY_LABEL: Readonly<Record<GateDeny, string>> = {
  kit_light: "Kit too light for T{tier} · {stake}/{need}",
  guild_limit: "Guild limit on this tile {held}/{cap}",
  party_no_room: "No room for your party",
  tile_full: "Tile full",
  arrivals_limit: "You've crossed into this tile too often this wipe",
  reserve_cooldown: "Gate busy — try again in {wait}",
  in_combat: "You're in combat",
  too_late: "Too late — wipe",
  update_required: "Update required",
  busy: "Gate busy — try again",
  failed: "Gate failed — try again",
  // The texts of GATE_FLAG_LABEL (the gate label reads the flags; a refusal from W says the same).
  first_raid: "Finish your first raid to travel",
  newbie: "Too close to wipe for your first trips",
};
/** Labels for a refusal that arrived without its numbers (an older server): no digits, nothing made up. */
export const GATE_DENY_FALLBACK: Readonly<Partial<Record<GateDeny, string>>> = {
  kit_light: "Kit too light for this tile",
  guild_limit: "Guild limit on this tile",
  reserve_cooldown: "Gate busy — try again shortly",
};

/**
 * Numbers of a refusal. W sends them with the refusal (`ev {t:"gate", slot, deny, have?, need?,
 * waitMs?}`); the client adds the destination tier from the layout. kit_light: `stakeCents` (have)
 * against gateKitCents(tier); guild_limit: `held` (have) of `cap` (need; default sideSeatCap(tier));
 * reserve_cooldown: `waitMs` until the next reserve.
 */
export interface GateDenyCtx {
  tier?: TileTier;
  stakeCents?: number;
  held?: number;
  cap?: number;
  waitMs?: number;
}

/** "m:ss" of a countdown (whole seconds rounded up; 0:00 at or below zero): "31:12", "0:14". */
export function fmtCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(Number.isFinite(ms) ? ms / 1000 : 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * Whole number with thousands commas, as the spec labels write them ("any 1,200 BP"), the same on the
 * server and every phone (no locale lookup): 1200 → "1,200". (The menu's own fmtInt in xp-bar.tsx
 * groups with spaces; a rules label uses this one.)
 */
export function fmtThousands(n: number): string {
  const v = Math.trunc(Number.isFinite(n) ? n : 0);
  const s = String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return v < 0 ? `-${s}` : s;
}

/** Share as a whole percent: 0.9 → "90%", 0.1 → "10%". */
export function fmtPct(share: number): string {
  return `${Math.round((Number.isFinite(share) ? share : 0) * 100)}%`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
/** UTC calendar day of a timestamp, as the spec labels write deadlines: "Jan 8" (no locale lookup). */
export function fmtMonthDay(at: number): string {
  const d = new Date(Number.isFinite(at) ? at : 0);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** English ordinal of a place: 1 → "1st", 2 → "2nd", 3 → "3rd", 11 → "11th", 22 → "22nd". */
export function fmtOrdinal(n: number): string {
  const v = Math.trunc(Number.isFinite(n) ? n : 0);
  const t = Math.abs(v) % 100;
  const suffix = t >= 11 && t <= 13 ? "th" : (["th", "st", "nd", "rd"][Math.abs(v) % 10] ?? "th");
  return `${v}${suffix}`;
}

/** Tier name in the UI: "T2". Labels write a tier through this, never as a typed digit. */
export function tierName(tier: TileTier): string {
  return `T${tier}`;
}

const fill = (tpl: string, vars: Readonly<Record<string, string | undefined>>): string | null => {
  let missing = false;
  const out = tpl.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = vars[k];
    if (v === undefined) missing = true;
    return v ?? "";
  });
  return missing ? null : out;
};
const whole = (v: number | undefined): string | undefined => (v !== undefined && Number.isFinite(v) && v >= 0 ? String(Math.floor(v)) : undefined);

/** Player label of a gate refusal with its numbers from the rules (HW §7.2); the fallback when a number is missing. */
export function gateDenyLabel(deny: GateDeny, ctx: GateDenyCtx = {}): string {
  const tpl = GATE_DENY_LABEL[deny];
  if (tpl === undefined) return GATE_DENY_LABEL.busy;
  const need = ctx.tier !== undefined ? gateKitCents(ctx.tier) : 0;
  const cap = ctx.cap ?? (ctx.tier !== undefined && ctx.tier !== 1 ? sideSeatCap(ctx.tier) : undefined);
  const vars: Record<string, string | undefined> = {
    tier: ctx.tier !== undefined ? String(ctx.tier) : undefined,
    stake: whole(ctx.stakeCents),
    need: need > 0 ? String(need) : undefined,
    // A guild_limit refusal means the side is full: without the count it holds `cap`.
    held: whole(ctx.held ?? cap),
    cap: whole(cap),
    wait: ctx.waitMs !== undefined && Number.isFinite(ctx.waitMs) && ctx.waitMs > 0 ? fmtCountdown(ctx.waitMs) : undefined,
  };
  return fill(tpl, vars) ?? GATE_DENY_FALLBACK[deny] ?? tpl;
}

/** SelfState.gateFlags bits (personal gate state, never in the shared `gates` string). */
export const GATE_FLAG = { FIRST_RAID: 1, NEWBIE: 2 } as const;
/** Gate labels of the personal flags (HW §7.2, §8.5). */
export const GATE_FLAG_LABEL: Readonly<Record<keyof typeof GATE_FLAG, string>> = {
  FIRST_RAID: "Finish your first raid to travel",
  NEWBIE: "Too close to wipe for your first trips",
};
/** Personal gate cooldown label from SelfState.gateReadyAt − clockMs: "Gate ready in 0:14". */
export function gateReadyLabel(leftMs: number): string {
  return `Gate ready in ${fmtCountdown(leftMs)}`;
}

export const GATE = {
  /** Half-circle at the middle of the hex edge, room for a party of 4. */
  R: 256,
  /** Corridor in edge coordinates: |u| ≤ 384, v ≤ 1 536; 3 low VAULT|SHOT covers (rect 128 × 48 on N/S, circle r 56 on slanted edges). */
  CORRIDOR: { HALF_U: 384, V: 1_536, COVERS: 3, COVER_RECT: [128, 48], COVER_CIRCLE_R: 56 },
  /** Clearance from a gate centre. */
  CLEAR: { LOOT: 600, ZONES: 1_000, POSTS: 1_800, SPAWNS: 2_000, EVACS: 2_500, SITE: 3_500 },
  /**
   * 16 arrival candidates in v 600–1 800, |u| ≤ 2 000; pairwise ≥ 300 px; each sees ≤ 3 others; the
   * generator tries SCREENS rocks, log piles and crates per gate band.
   */
  ARRIVALS: { COUNT: 16, V_MIN: 600, V_MAX: 1_800, U_MAX: 2_000, MIN_SEP: 300, MAX_VISIBLE: 3, SCREENS: 26 },
  /** An arrival point is free when no human is closer. */
  ARRIVAL_FREE_PX: 400,
  /** A party member through the same gate within 15 s lands 150–300 px from the first. */
  PARTY_JOIN_MS: 15_000,
  PARTY_SPREAD_PX: [150, 300],
  /** Channel (Vlad): visible, killable. */
  CHANNEL_MS: 5_000,
  /** No channel start after human-vs-human damage within this. */
  COMBAT_LOCK_MS: 5_000,
  /** No channel start from tile A later than wipeAt(A) − this. */
  LAST_START_MS: 15_000,
  /** Gate warns this long before the destination wipe and closes this long before it (Vlad). */
  WARN_MS: 10 * MIN,
  CLOSE_MS: 3 * MIN,
  /** After an arrival. */
  COOLDOWN_MS: 20_000,
  /** Arrivals per (session, tile, tile cycle). */
  MAX_ARRIVALS: 4,
  /** Arrival shield: 4 s after READY, never longer than 15 s from arrival; first strike lands 300 ms late. */
  SHIELD_READY_MS: 4_000,
  SHIELD_MAX_MS: 15_000,
  REVEAL_MS: 300,
  /** "Gate watch": a stranger within 1 200 px for 45 s shows on the newcomer's minimap while shielded. */
  WATCH_PX: 1_200,
  WATCH_MS: 45_000,
  /** BattleState.gates is rewritten this often and is stale after STALE_MS. */
  PUBLISH_MS: 2_000,
  STALE_MS: 5_000,
  /** Minimum stake (stakeCentsOf) to pass into a T3 / T4 tile. */
  KIT_CENTS: { 3: 300, 4: 600 } as Readonly<Record<3 | 4, number>>,
  /** The client prepares the neighbour's map within this distance of an open gate. */
  PREFETCH_PX: 2_500,
} as const;

/** Minimum stake to pass a gate into a tile of `tier` (0 = no minimum). */
export function gateKitCents(tier: TileTier): number {
  return tier === 3 || tier === 4 ? GATE.KIT_CENTS[tier] : 0;
}

/**
 * A gate in the maintenance window's `closing` (HW §15 step 3, GATE_STATE.DRAIN): open only into a tile one ring closer
 * to the lobby (`ring` of the layout: T1 ring 1, ring 3 the rim) or T1 ↔ T1, so a raider anywhere walks out through
 * T1 within one cycle — a ring-3 tile borders no T1. Every other gate is `drain`; W refuses its reserve too.
 */
export function drainGateOpen(from: { ring: number; tier: TileTier }, to: { ring: number; tier: TileTier }): boolean {
  return to.ring < from.ring || (from.tier === 1 && to.tier === 1);
}

/** One gate of the BattleState.gates string. */
export interface GateEntry {
  slot: EdgeSlot;
  st: GateStateCode;
  /** Destination wipe in seconds of THIS room's clock ((destWipeAt − startsAt) / 1000). */
  destWipeS: number;
  /** Load bucket 0–4 (§12.1). */
  load: 0 | 1 | 2 | 3 | 4;
}
export interface GatesState {
  /** Publish stamp, seconds of the room clock. */
  stampS: number;
  gates: GateEntry[];
  /** clockMs/1000 − stampS > GATE.STALE_MS: every gate label is "No live gate data". */
  stale: boolean;
}
export const GATES_STALE_LABEL = "No live gate data";

const u32 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(0xffff_ffff, Math.floor(v))) : 0);

/**
 * "<stampS>|<slot>,<st>,<destWipeS>,<load>;…" — one encoder for the server (HW §7.2). It writes only
 * what parseGates reads back: a gate with a bad slot or state is dropped here, a load outside 0–4 or
 * a float is clamped to a bucket, a slot is written once (the first wins) — so a float load never
 * makes a real gate vanish on the client.
 */
export function encodeGates(stampS: number, gates: readonly GateEntry[]): string {
  const seen = new Set<number>();
  const parts: string[] = [];
  for (const g of [...gates].sort((a, b) => a.slot - b.slot)) {
    if (!Number.isInteger(g.slot) || g.slot < 0 || g.slot > 5 || seen.has(g.slot)) continue;
    if (!Number.isInteger(g.st) || g.st < GATE_STATE.OPEN || g.st > GATE_STATE.DRAIN) continue;
    seen.add(g.slot);
    const load = Math.max(0, Math.min(4, Math.floor(Number.isFinite(g.load) ? g.load : 0)));
    parts.push(`${g.slot},${g.st},${u32(g.destWipeS)},${load}`);
  }
  return `${u32(stampS)}|${parts.join(";")}`;
}

/**
 * Parser of BattleState.gates for the client and the tests. Garbage entries are skipped (never
 * throws); a slot appears at most once (the first wins). `clockMs` = BattleState.clockMs: the
 * state is stale when the room clock is more than GATE.STALE_MS past the stamp.
 */
export function parseGates(s: string, clockMs: number): GatesState {
  const out: GatesState = { stampS: 0, gates: [], stale: true };
  if (typeof s !== "string" || s.length === 0 || s.length > 512) return out;
  const bar = s.indexOf("|");
  if (bar <= 0) return out;
  const stamp = s.slice(0, bar);
  if (!/^\d{1,10}$/.test(stamp)) return out;
  out.stampS = Number(stamp);
  const seen = new Set<number>();
  for (const part of s.slice(bar + 1).split(";")) {
    const m = /^([0-5]),([0-7]),(\d{1,10}),([0-4])$/.exec(part);
    if (!m) continue;
    const slot = Number(m[1]) as EdgeSlot;
    if (seen.has(slot)) continue;
    seen.add(slot);
    out.gates.push({ slot, st: Number(m[2]) as GateStateCode, destWipeS: Number(m[3]), load: Number(m[4]) as GateEntry["load"] });
  }
  out.stale = !Number.isFinite(clockMs) || clockMs / 1000 - out.stampS > GATE.STALE_MS / 1000;
  return out;
}

/**
 * Label of one gate for the client (HW §7.2): open `→ Ridgeback · T2 · 31:12`, warn
 * `→ Ridgeback · T2 · wipes in 6:12` (time to the destination wipe on this room's clock), other
 * states GATE_STATE_LABEL, a stale state GATES_STALE_LABEL. `dest` — name and tier of the
 * neighbour from the layout; `clockMs` — BattleState.clockMs.
 */
export function gateLabel(g: GateEntry, dest: { name: string; tier: TileTier }, clockMs: number, stale = false): string {
  if (stale) return GATES_STALE_LABEL;
  if (g.st !== GATE_STATE.OPEN && g.st !== GATE_STATE.WARN) return GATE_STATE_LABEL[g.st] ?? GATE_STATE_LABEL[GATE_STATE.OFFLINE];
  const left = fmtCountdown(g.destWipeS * 1000 - clockMs);
  return `→ ${dest.name} · ${tierName(dest.tier)} · ${g.st === GATE_STATE.WARN ? `wipes in ${left}` : left}`;
}

// ---------------------------------------------------------------- §7.4 seats, §7.6 hops

export const SEAT = {
  /** Seat capacity: T1 lobby entry while < 24 held, gate arrivals while < 40; T2 24; T3 20; T4 16. */
  CAP: { T1_LOBBY: 24, T1_GATE: 40, 2: 24, 3: 20, 4: 16 },
  /** One side holds at most this share of a T2–T4 tile: 12 / 10 / 8. */
  SIDE_SHARE: 0.5,
  /** +4 seats over CAP on an event tile, only for sides with < 4 people on the tile. */
  RIVAL_EXTRA: 4,
  RIVAL_EXTRA_BELOW: 4,
  /** A connected player holds the seat while they gave input within this. */
  INPUT_HOLD_MS: 120_000,
  /** A body without a client holds the seat this long. */
  IDLE_SEAT_MS: WORLD.IDLE_SEAT_MS,
  /** Lobby ticket claim. */
  LOBBY_CLAIM_TTL_MS: 90_000,
  /** A claim lingers after enter / arrive to cover the heartbeat delay. */
  CLAIM_LINGER_MS: 10_000,
  /** W admits a new session only if runtimes_left − claims ≥ this. */
  RUNTIME_SPARE: 16,
} as const;

/** Largest number of seats of a tile: the gate capacity on T1, CAP elsewhere, + RIVAL_EXTRA on an event tile. */
export function tileSeatCap(tier: TileTier, eventTile = false): number {
  const base = tier === 1 ? SEAT.CAP.T1_GATE : SEAT.CAP[tier];
  return base + (eventTile && tier !== 1 ? SEAT.RIVAL_EXTRA : 0);
}

/** Seats one side may hold on a T2–T4 tile (T1: no side limit → CAP). */
export function sideSeatCap(tier: TileTier): number {
  return tier === 1 ? SEAT.CAP.T1_GATE : Math.floor(SEAT.CAP[tier] * SEAT.SIDE_SHARE);
}

export type HopState = "reserved" | "committed" | "arrived" | "aborted" | "expired";
export const HOP_STATES: readonly HopState[] = ["reserved", "committed", "arrived", "aborted", "expired"];

export const HOP = {
  /** Reserve goes out on the 3rd second of the channel. */
  RESERVE_AT_MS: 3_000,
  RESERVE_TTL_MS: 15_000,
  /** After the channel the player waits this long for the reserve answer, in the gate and vulnerable. */
  RESERVE_WAIT_MS: 3_000,
  /** Reserves per minute per session; after 2 aborts in a row — a 30 s pause. */
  RESERVE_PER_MIN: 4,
  ABORT_STREAK: 2,
  ABORT_PAUSE_MS: 30_000,
  /** A without a commit answer this long sends abort and repeats until a clear answer. */
  ABORT_AFTER_MS: 8_000,
  /** Commit retries start at this and double. */
  COMMIT_RETRY_MS: 400,
  /** Commit needs more than this to the wipe of B. */
  COMMIT_MIN_LEFT_MS: 150_000,
  /** One-time transit ticket (nonce = hopId). */
  TICKET_TTL_MS: 60_000,
  /** After commit B takes the arrival itself and places a body without client. */
  ARRIVE_GRACE_MS: 15_000,
  /** The first reserve of a party holds seats for members within 600 px of the same gate for 15 s. */
  PARTY_HOLD_MS: 15_000,
  PARTY_HOLD_PX: 600,
  /** TransitSnapshot format version (a green host reads v and v − 1). */
  SNAPSHOT_V: 1,
  /** Rejoin while a hop is reserved: retry after this. */
  REJOIN_RETRY_MS: 1_000,
} as const;

// ---------------------------------------------------------------- §8 entry, extract, newbies

export const EVAC = {
  /** "Lobby Road": middle of the home edge, 300 px inside, r 150, open until the wipe. */
  E0: { NAME: "Lobby Road", V: 300, R: 150 },
  /** E1 / E2 at the two vertices of the home edge, 600 px from the vertex toward the centre. */
  E12: { VERTEX_INSET_PX: 600 },
  /** E1 / E2 at least this far from gate centres (by geometry 3 800). */
  E12_CLEAR_PX: 2_500,
  /** E1 / E2 and the paid exit close this long before the wipe (E0 stays open until the wipe). */
  EARLY_CLOSE_MS: WORLD.EXTRACT_EARLY_CLOSE_MS,
  /**
   * T2 paid "Smuggler's Exit": ≥ 3 500 px from gate centres, ≥ 3 000 px from the yard, deeper than
   * 600 px from the hex edge; the farthest point from the gates; 15 s channel; its mark shows to the
   * whole tile for 20 s at the channel start; closes EVAC.EARLY_CLOSE_MS before the wipe.
   */
  PAID: { NAME: "Smuggler's Exit", GATE_CLEAR_PX: 3_500, SITE_CLEAR_PX: 3_000, EDGE_DEPTH_PX: 600, CHANNEL_MS: 15_000, REVEAL_MS: 20_000 },
  /** Paid extracts per T2 tile per cycle (shown on the world map). */
  PAID_PER_CYCLE: 4,
  /** A fresh T1 spawn sees extracts farther than this (at least the farthest one); a gate arrival sees all. */
  FAR_PX: 6_000,
  /** Extracts arm 3 min after the session start (the first raid: at once). */
  ARM_MS: WORLD.EXTRACT_ARM_MS,
  /** Extracts on a tile (extractMask stays uint8). */
  MAX_PER_TILE: 3,
  /** T1 spawns: at least this many per tile. */
  T1_SPAWNS_MIN: 24,
  /** T1 spawn band 300–600 px from the hex edge, step 850, ≥ 800 apart; ≥ 3 000 from E0, ≥ 1 000 from porter roads. */
  T1_SPAWN: { BAND_MIN_PX: 300, BAND_MAX_PX: 600, STEP_PX: 850, MIN_SEP_PX: 800, E0_CLEAR_PX: 3_000, PORTER_ROAD_CLEAR_PX: 1_000 },
  /** Extracts by tile tier (Vlad: only T1; one paid on T2; none on T3/T4). */
  BY_TIER: { 1: "free", 2: "paid", 3: "none", 4: "none" } as Readonly<Record<TileTier, "free" | "paid" | "none">>,
  NO_EXTRACT_LABEL: "No extract on this tile — use a gate",
} as const;

export const NEWBIE = {
  /** Counted raids (session ≥ 8 min) before the newbie gate rules stop. */
  RAIDS: 10,
  /** A newbie does not pass into a tile with less than this to its wipe. */
  GATE_MIN_LEFT_MS: 15 * MIN,
  /** The newbie wipe arrow turns on from this threshold, s. */
  ARROW_FROM_S: 600,
  /** `First crossing` step 1: a T2 tile with at least this left; step 2: open this many marked containers. */
  FIRST_CROSSING_MIN_LEFT_MS: TILE.AUTO_PICK_MIN_LEFT_MS,
  FIRST_CROSSING_CONTAINERS: 2,
  /** `First crossing` step 1 goes to a tile of this tier. */
  FIRST_CROSSING_TIER: 2 as TileTier,
} as const;

export const ENTRY = {
  /** Free kit at level ≥ 5: 4 entries per sliding 45 min; no limit for others. Hops never count. */
  FREE_KIT_LIMIT: { MIN_LEVEL: 5, MAX: 4, WINDOW_MS: 45 * MIN },
  /** Late entry on T1: ≥ 2 200 px from humans, else ≥ 1 500, else anywhere. */
  LATE_SPAWN_PX: [WORLD.LATE_SPAWN_MIN_HUMAN_PX, WORLD.LATE_SPAWN_FALLBACK_PX],
  /** Party members on a server: the whole party lands on the leader's server. */
  PARTY_MAX: PARTY.MAX_SIZE,
} as const;

/** `First crossing` quest steps (HW §8.5) from NEWBIE: "Cross a gate to a T2 tile with 20+ min left", … */
export function firstCrossingSteps(): [string, string, string] {
  return [
    `Cross a gate to a ${tierName(NEWBIE.FIRST_CROSSING_TIER)} tile with ${NEWBIE.FIRST_CROSSING_MIN_LEFT_MS / MIN}+ min left`,
    `Open ${NEWBIE.FIRST_CROSSING_CONTAINERS} marked containers`,
    `Come back to a ${tierName(TILE_TIERS[0]!)} tile and extract`,
  ];
}

/** One-time hint at the first gate toward a tier without a free extract (HW §8.5, EVAC.BY_TIER): "T2+ tiles have no free extract. …". */
export function noFreeExtractHint(): string {
  const tier = TILE_TIERS.find((t) => EVAC.BY_TIER[t] !== "free") ?? DEEP_TIERS[0]!;
  return `${tierName(tier)}+ tiles have no free extract. Come back through a gate or use an Evac flare.`;
}

/** Free-kit entry refusal (HW §8.6, ENTRY.FREE_KIT_LIMIT): "Free-kit entries: next in 12:30 — or bring your own gear". */
export function freeKitLimitLabel(waitMs: number): string {
  return `Free-kit entries: next in ${fmtCountdown(waitMs)} — or bring your own gear`;
}

/** Paid extracts left on a T2 tile this cycle, on the world map (HW §8.1, EVAC.PAID_PER_CYCLE): "Evac 2/4". */
export function paidEvacLeftLabel(left: number): string {
  const l = Math.max(0, Math.min(EVAC.PAID_PER_CYCLE, Math.floor(Number.isFinite(left) ? left : 0)));
  return `Evac ${l}/${EVAC.PAID_PER_CYCLE}`;
}

// ---------------------------------------------------------------- §15 maintenance window

/**
 * Maintenance window of a breaking release (HW §15): the banner on /play and in the feed this long
 * before, the lobby entry closes this long before (every tile wipes within one TILE.CYCLE_MS, so
 * the world is empty by the switch); gates lead only toward the lobby tier (GATE_STATE.DRAIN).
 */
export const MAINTENANCE = {
  BANNER_BEFORE_MS: 24 * HOUR,
  LOBBY_CLOSE_BEFORE_MS: TILE.CYCLE_MS + TILE.LOBBY_ENTRY_CLOSE_MS,
} as const;

/** Raid banner of the maintenance window (HW §15): "Maintenance in 45:00 — leave through T1". */
export function maintenanceLabel(leftMs: number): string {
  return `Maintenance in ${fmtCountdown(leftMs)} — leave through ${tierName(TILE_TIERS[0]!)}`;
}

/** UTC "HH:MM" of a timestamp (no locale lookup): "06:00". */
export function fmtUtcClock(at: number): string {
  const d = new Date(Number.isFinite(at) ? at : 0);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

/**
 * Fields of the world feed line of a maintenance window (chat.ts CHAT.FEED.maintenance, HW §11.1, §15 step 1): the UTC
 * day and time of the switch and the time the lobby closes — "Update on Oct 20 at 06:00 UTC: new drops close at 05:05
 * UTC". Absolute times: the line stays in the feed (30 days) and must not go stale like a countdown. A lobby that closes
 * on the UTC day before the switch (a switch at 00:00–00:54 UTC) carries its own day — "Update on Oct 20 at 00:30 UTC:
 * new drops close at Oct 19 23:35 UTC" — never a bare 23:35 that reads as the evening after the update.
 */
export function maintenanceFeedFields(at: number, lobbyCloseAt: number): { day: string; at: string; close: string } {
  const day = fmtMonthDay(at);
  const closeDay = fmtMonthDay(lobbyCloseAt);
  return { day, at: fmtUtcClock(at), close: closeDay === day ? fmtUtcClock(lobbyCloseAt) : `${closeDay} ${fmtUtcClock(lobbyCloseAt)}` };
}

// ---------------------------------------------------------------- §12 world map, wipe warnings

export type LoadBucket = 0 | 1 | 2 | 3 | 4;
export const WORLD_MAP = {
  /** load: 0 empty / < 15 % Quiet / < 40 % Active / < 70 % Busy / else Packed (of the tile's SEAT.CAP). */
  LOAD_BUCKETS: [0.15, 0.4, 0.7],
  LOAD_LABEL: ["Empty", "Quiet", "Active", "Busy", "Packed"],
  /** Event cap left on the map: ceil(5 × (cap − minted) / cap). */
  LEFT_BUCKETS: 5,
  /** /api/world/hex memo in the process and CDN cache, s. */
  HEX_MEMO_MS: 3_000,
  HEX_S_MAXAGE_S: 5,
  /** /api/world/servers cache, s. */
  SERVERS_S_MAXAGE_S: 10,
  /** /api/client-config cache, s. */
  CLIENT_CONFIG_S_MAXAGE_S: 60,
  /** The raid World tab polls /api/world/hex this often (only while open); party icons every 10 s. */
  RAID_HEX_POLL_MS: 15_000,
  PARTY_WHERE_POLL_MS: 10_000,
  /** Red frame on a hex when the wipe is this close; rejoin banner in the lobby too. */
  WIPE_SOON_MS: 5 * MIN,
} as const;

/** Load bucket of a tile from its held seats and its capacity (§12.1). */
export function loadBucket(held: number, cap: number): LoadBucket {
  if (!(held > 0) || !(cap > 0)) return 0;
  const f = held / cap;
  const b = WORLD_MAP.LOAD_BUCKETS;
  return f < b[0] ? 1 : f < b[1] ? 2 : f < b[2] ? 3 : 4;
}

/** Event cap left in buckets for the world map: ceil(5 × (cap − minted) / cap), 0..5. */
export function capLeftBucket(cap: number, minted: number): 0 | 1 | 2 | 3 | 4 | 5 {
  if (!(cap > 0)) return 0;
  const left = Math.max(0, Math.min(cap, cap - Math.max(0, minted)));
  return Math.ceil((WORLD_MAP.LEFT_BUCKETS * left) / cap) as 0 | 1 | 2 | 3 | 4 | 5;
}

export type WipeWarnState = "calm" | "warn10" | "warn5" | "warn3" | "warn1" | "final" | "mia";
/** Wipe warning state from the time left on the room clock (TILE.WARN_AT_S, HW §12.4). */
export function wipeWarnState(leftMs: number): WipeWarnState {
  if (!(leftMs > 0)) return "mia";
  const s = leftMs / 1000;
  const [w10, w5, w3, w1, fin] = TILE.WARN_AT_S;
  if (s <= fin) return "final";
  if (s <= w1) return "warn1";
  if (s <= w3) return "warn3";
  if (s <= w5) return "warn5";
  if (s <= w10) return "warn10";
  return "calm";
}

/**
 * Wipe warning texts (HW §12.4) from TILE.WARN_AT_S and the time left on the room clock: `pill`
 * always ("Wipe 23:14"; the last seconds as "10"…"1"), `message` — the toast or banner of the state
 * ("Wipe in 10 min", "Wipe in 5 min — reach a gate or an extract", "Wipe in 2:59 — get out",
 * "WIPE IN 1:00 — EVERYTHING ON YOU WILL BE LOST", "Wiped — MIA"), null when the state has none.
 */
export function wipeWarnLabels(leftMs: number): { state: WipeWarnState; pill: string; message: string | null } {
  const state = wipeWarnState(leftMs);
  const [w10, w5] = TILE.WARN_AT_S;
  const left = fmtCountdown(leftMs);
  const pill = state === "final" ? String(Math.ceil(leftMs / 1000)) : state === "mia" ? "Wiped" : `Wipe ${left}`;
  const message: Record<WipeWarnState, string | null> = {
    calm: null,
    warn10: `Wipe in ${w10 / 60} min`,
    warn5: `Wipe in ${w5 / 60} min — reach a gate or an extract`,
    warn3: `Wipe in ${left} — get out`,
    warn1: `WIPE IN ${left} — EVERYTHING ON YOU WILL BE LOST`,
    final: null,
    mia: "Wiped — MIA",
  };
  return { state, pill, message: message[state] };
}

export const WIPE_ARROW = {
  /** Target re-picked once a second; ETA = dist × 1.25 / RUN_SPEED; the smallest ETA wins. */
  TICK_MS: 1_000,
  ETA_FACTOR: 1.25,
  /** A gate qualifies when destWipe − now − ETA ≥ GATE.CLOSE_MS + this. */
  GATE_MARGIN_MS: 30_000,
  /** An extract qualifies when closeAt − clock ≥ ETA + this. */
  EVAC_MARGIN_MS: 15_000,
  NO_SAFE_EXIT_LABEL: "No safe exit",
} as const;
