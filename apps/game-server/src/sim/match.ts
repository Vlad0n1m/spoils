/**
 * Colyseus-independent simulation of one match. Owns a BattleState and advances it with
 * step(dtMs); the room only feeds intents in and forwards drained events out. All randomness goes
 * through `rng` and all item ids through `newUid`, so tests run whole matches deterministically
 * without a network.
 *
 * NPC MODEL v5: the roster is humans only. NPCs (boss groups at their BossSpots, marauder squads at
 * MapData.npcPosts) are created by the match itself from the match seed (rollBossSpawns /
 * rollNpcSpawns; legacy roster mode, used by tests and the harness) and appended after the
 * roster. They never count as players and never keep a match alive.
 *
 * WORLD v6 (MatchOptions.world, spec §3.4): one shard-cycle of the persistent world. The clock is
 * the cycle clock (injected now() − cycleStartsAt), humans arrive and leave through addHuman /
 * extract / death (re-entries are new runtimes; indexes are never reused), the wipe at
 * WORLD.MAP_MS (the cycle's wipe) sends everyone left MIA, the room's tradable budget mints and places
 * its loot (loot v2, sim/mint.ts, MatchOptions.mint) and player drops / corpses expire (A6). Legacy
 * roster matches are unchanged.
 *
 * Tick order inside step() (later WPs fill the hooks, never the structure):
 *   NPCs (npc.ts) → reload/heal timers → inputs (stepMovement, fire) → stepSearches → bullets →
 *   grenades (bounces, blasts) → pickups → extraction → velocities → disclosure → vision.update → aoi.update → deliverSounds → counters →
 *   syncPublic → held exit reports
 * The room then runs syncViews → broadcastPatch → per-client `ev` batches (battle-room.ts).
 */

import { randomInt, randomUUID } from "node:crypto";
import {
  BOSSES,
  arrivalKey,
  BOSS_AI,
  BattleState,
  Extract,
  FLOOR_LOOT,
  INPUT_DT_MS,
  MATCH,
  MAX_QUEUED_INPUTS,
  NPC,
  NPC_ROLE,
  NPC_TILE,
  EVAC,
  SERVER,
  SITE_KINDS,
  TILE,
  tileBudgetParams,
  type SiteKind,
  type TileTier,
  bossGroupNpcCount,
  humanSideCap,
  npcLeashPx,
  npcPostsOf,
  rollNpcSpawns,
  PLAYER,
  skinCode,
  Player,
  SOLID,
  SelfState,
  SoundKind,
  WORLD,
  accepts,
  bagKeys,
  bpLevelOf,
  MAP_IDS,
  extractMask,
  generateMap,
  hasLineOfSight,
  healSpeedMult,
  isBagKey,
  ITEM_FLAG,
  isSlotKey,
  itemDef,
  junkCredits,
  legacyMapData,
  hasLockOverlay,
  matchCollisionIndex,
  mulberry32,
  readRoll,
  pickWeighted,
  rollBossSpawns,
  rollFloorLoot,
  type LootUnique,
  sanitizeInput,
  steppeBudgetParams,
  selfKeyOf,
  stepMovement,
  terrainAt,
  terrainSpeedMult,
  writeRoll,
  dogTagCr,
  type BushIndex,
  type CollisionIndex,
  type BossKind,
  type BossSpot,
  type ExitType,
  type HealKind,
  type InvDropMsg,
  type InvErrCode,
  type InvErrMsg,
  type InvMoveMsg,
  type ItemLike,
  type LoadoutSnapshot,
  type MapData,
  type MapId,
  type MapSide,
  type MatchEndReport,
  type NpcPost,
  type NpcSquadSpawn,
  type OutcomeMsg,
  type PlayerExitReport,
  type RaidMode,
  type Rng,
  type SettledItem,
  type SoldLine,
  GATE,
  HOP,
  ITEM_FLAG as ITEM_FLAGS,
  inHex,
  layoutTile,
  hexLayout,
  slotBetween,
  parseTileKey,
  type EdgeSlot,
  type InflightHop,
  type TransitItem,
  type TransitMsg,
  type TransitSnapshot,
  SKIN_CODES,
  circleIsFree,
  itemsHashOf,
  transitRefOf,
  TRANSIT_FIRED_MAX,
  rationDefOf,
} from "@extract/shared";
import { cancelHeal, cancelReload, finishHealIfDue, finishReloadIfDue, startHeal, startReload, switchSlot } from "./actions.js";
import { AoiSystem } from "./aoi.js";
import { Disclosure } from "./disclosure.js";
import { fixActive, giveFreeKit, moveOwn, removeForDrop, syncPublic, takeOpToken } from "./bag.js";
import { stepBullets, tryFire } from "./combat.js";
import { recordTrail, rewindFor } from "./lag-comp.js";
import { hasLiveGrenade, stepGrenades, throwGrenade, type LiveGrenade, type ThrowRefusal } from "./grenade.js";
import { ContainerSystem, closeSearch, invTakeAllOp, invTakeOp, stepSearches } from "./containers.js";
import { envNow, initEnvironment, worldTodMin, type EnvRuntime } from "./environment.js";
import { stepExtraction, timeoutPlayer } from "./extraction.js";
import { GROUND_DROPS_PER_USER, GroundStore, autoPickup, dropSpot, findDropPile, groundUniques, mergeIntoPile, nearestGroundItem, pickupGround, spawnGroundItem } from "./inventory.js";
import { Ledger, cloneItem, isTrackedUnique, makeItem, toPlain, toSettled } from "./items.js";
import { NpcSystem, type NpcSpawn } from "./npc.js";
import { MintSystem } from "./mint.js";
import { carryFound, lineFoundQty, markFound } from "./found.js";
import { mintTargetCount } from "./pool-place.js";
import { pickDropSpawn, pickEntrySpawn, pickFirstRaidSpawn, type PartyDropAnchor } from "./spawn.js";
import { deliverSounds, emitSound, footstep } from "./sound.js";
import type { Bullet, EntryInit, LoadoutMap, MatchEvent, PlayerRuntime, RosterEntry } from "./types.js";
import { VisionSystem, followAim } from "./vision.js";
import { attachTelemetry } from "./telemetry.js";
import { mapRuntime, siteMapRuntime, warmMap, type MapRuntime } from "./nav.js";
import { tagRefOf } from "./runtime-ids.js";
import { PathPlanner } from "./planner.js";
import { WorldEvents, type WorldEventsOverride } from "./world-events.js";
import { ResourceEvents, isResourceItem } from "./resource-events.js";
import { Objectives } from "./objectives.js";
import { FirstRaid } from "./first-raid.js";
import { requestEmote, requestPing, type CommsRefusal } from "./comms.js";
import { GateSystem, type TransitHold } from "./gates.js";
import { fcStart } from "./first-crossing.js";
import { carriedItems } from "./bag.js";
import { stakeCentsOfRuntime } from "./stake.js";

/**
 * TransitSnapshot.fired: the session's fired weapon uids, the carried ones first (their wear is paid at the exit), at most
 * TRANSIT_FIRED_MAX — a session that fired more weapons than that (picked up and dropped) must still be able to cross:
 * W refuses a longer list, and a refused snapshot is a gate that never opens.
 */
export function firedForTransit(fired: ReadonlySet<string>, items: ReadonlyArray<{ uid?: string }>): string[] {
  const carried = new Set(items.map((i) => i.uid).filter((u): u is string => !!u));
  const all = [...fired];
  return [...all.filter((u) => carried.has(u)), ...all.filter((u) => !carried.has(u))].slice(0, TRANSIT_FIRED_MAX);
}

/** A web id (a party drop's id in the TransitSnapshot is one, as W's schema wants it). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------- map boot (WP-M2 owns this section)

/**
 * Which map matches run on. "steppe" (default) is the fixed v2 layout, built once per process at
 * boot (warmMatchMap) and shared by every room. "legacy" is the v1 4800 px seed-driven layout in
 * the v2 MapData shape, kept for tests and tooling that need a small map: pick it per match with
 * MatchOptions.mapId or process-wide with EXTRACT_MATCH_MAP=legacy (never in production — the web
 * client only knows the Steppe and its join would be refused by the mapHash check).
 */
export type MatchMapChoice = MapId | "legacy";

export function defaultMapChoice(): MatchMapChoice {
  const env = process.env.EXTRACT_MATCH_MAP;
  if (env === "legacy") return "legacy";
  return env && (MAP_IDS as readonly string[]).includes(env) ? (env as MapId) : "steppe";
}

/** The map of a match: the fixed layout for a MapId, or the legacy layout of `matchSeed`. */
export function matchMap(matchSeed: number, choice: MatchMapChoice = defaultMapChoice()): MapData {
  return choice === "legacy" ? legacyMapData(matchSeed) : generateMap(choice);
}

/**
 * Process boot: build everything static of the configured map (MapData, collision + walls index,
 * walk grid, region graph, bush index) so no room creation or tick ever pays for it. Returns null
 * for "legacy" (its layout depends on the match seed; it is small and built at room creation).
 */
export function warmMatchMap(choice: MatchMapChoice = defaultMapChoice()): MapRuntime | null {
  if (choice === "legacy") return null;
  return warmMap(choice);
}

/**
 * mapHash the clients of this process must send on join (BattleJoinOptions.mapHash), or null when
 * matches run the seed-dependent legacy map (no single hash; the check is skipped).
 */
export function expectedMapHash(choice: MatchMapChoice = defaultMapChoice()): string | null {
  return warmMatchMap(choice)?.hash ?? null;
}


// ---------------------------------------------------------------- match

/**
 * Most movement time a player can bank while sending nothing. Spending is capped by real time
 * elapsed, so on average nobody moves faster than PLAYER.SPEED; this bounds the catch-up burst
 * after a network hiccup to ~6 inputs.
 */
export const MAX_ALLOWANCE_MS = 200;
/** A frozen event loop must not turn into one giant simulation step. */
const MAX_STEP_MS = 250;


/** v1 floor loot of maps without zones (the legacy 4800 px test layout; its whole-match tests are tuned to it). */
const LEGACY_FLOOR_LOOT = [
  { def: "ammo_light", qty: 30, weight: 36 },
  { def: "ammo_shell", qty: 10, weight: 18 },
  { def: "ammo_heavy", qty: 10, weight: 8 },
  { def: "bandage", qty: 2, weight: 22 },
  { def: "medkit", qty: 1, weight: 6 },
];

export interface MatchOptions {
  roster: RosterEntry[];
  rng?: Rng;
  /** Match seed: the (public, BattleState.mapSeed) map seed — legacy map layout, environment. */
  mapSeed?: number;
  /**
   * Server-secret seed of everything a client must not be able to predict (v5 review): container
   * contents, boss / marauder spawns, NPC kits and bags. Never synced to clients; the world
   * directory draws a crypto-random one per shard (WORLD v6).
   * Default: mapSeed (tests and benches stay deterministic in one seed).
   */
  lootSeed?: number;
  /** Map to run on (default: defaultMapChoice(), i.e. the Steppe unless EXTRACT_MATCH_MAP says otherwise). */
  mapId?: MatchMapChoice;
  /** Tests: a hand-made map instead of matchMap(mapSeed, mapId). */
  map?: MapData;
  newUid?: () => string;
  now?: () => number;
  /** NPCs get an NpcBrain (default true). Rule tests drive NPC players by hand. */
  npcBrains?: boolean;
  /** @deprecated pre-v5 name of npcBrains (there are no player-bots any more). */
  botBrains?: boolean;
  /** Skip extracts / floor loot from the map (rule tests place their own). */
  emptyWorld?: boolean;
  matchId?: string;
  /** "demo" (default): the server also mints CHEST_TABLES uniques (never persisted). "live": the real economy. */
  mode?: RaidMode;
  /**
   * Loot v2 (sim/mint.ts, HW §10.5–§10.8): the room's tradable budget mints, airdrop / stash / boss
   * bag uniques and Worn field finds (credits and placement run on the world tick, so a legacy roster
   * match only gets the field finds). Default false here so the sim tests and benches keep a loot-free
   * map; the battle room always passes true.
   */
  mint?: boolean;
  /**
   * The iDos shell build the room's clients run (HW §15; env LOOT_SHELL_BUILD, default 0): defs that need a newer
   * one (LOOT_V2.SHELL_BUILD_OF — backpack_4 from build #1) are minted as their LOOT_V2.LIVE_FALLBACK.
   */
  shellBuild?: number;
  /** Legacy roster mode (tests, harness): accepted loadouts (by userId, or as an array). World entries bring theirs via addHuman. */
  loadouts?: LoadoutMap | readonly LoadoutSnapshot[];
  /** Legacy roster mode (tests, harness): uniques allocated by container key. World rooms mint their own (sim/mint.ts). */
  containerLoot?: Readonly<Record<string, SettledItem[]>>;
  /** Throw on ledger violations (tests). Production logs them instead. */
  strictLedger?: boolean;
  envSeed?: number;
  weatherOverride?: string;
  /**
   * Spawn the map's bosses and guards (rollBossSpawns(lootSeed, map.bosses), boss.ts). Default: on
   * unless emptyWorld. Pool items for bosses come in containerLoot["boss:<kind>"].
   */
  bosses?: boolean;
  /**
   * Spawn the marauder squads (rollNpcSpawns(lootSeed, map.npcPosts, boss NPCs), npc.ts). Default:
   * on unless emptyWorld (on whenever npcPosts / npcSpawns are given). Carrier pool items come in
   * containerLoot["npc:<post>.<member>"].
   */
  marauders?: boolean;
  /** Tests: these posts instead of MapData.npcPosts. */
  npcPosts?: NpcPost[];
  /** Tests / benches: these squads instead of the rollNpcSpawns roll (forced fills, perf gates). */
  npcSpawns?: NpcSquadSpawn[];
  /**
   * Tests only: until this match clock the match does not end for lack of living humans (an
   * NPC-only world for rule tests). A real match ends with its last human (default 0).
   */
  npcOnlyUntilMs?: number;
  /**
   * WORLD v6 (spec §3.4): this match is one shard-cycle of the persistent world. The clock follows
   * the wall clock (`now() − cycleStartsAt`, the map's opening, so the directory can inject worldNow()), humans arrive
   * through addHuman (roster empty), the map is wiped at WORLD.MAP_MS (MIA) and never ends for
   * lack of humans. Only the event boss's spot spawns (boss + guards). Absent = legacy roster match.
   */
  world?: WorldOptions;
  /**
   * WORLD v6 map events (world-events.ts: supply drops, hot zones, combat signals). Default: on in
   * world mode unless emptyWorld (rule tests place their own world).
   */
  worldEvents?: boolean;
  /** Tests / the dev visual check: these drop / hot-zone timings instead of the seeded schedule. */
  worldEventsOverride?: WorldEventsOverride;
  /**
   * In-raid objectives (objectives.ts: locked rooms + keys, safe cracking, hidden caches). Default:
   * on in world mode unless emptyWorld; tests may force it either way.
   */
  objectives?: boolean;
}

/** MatchOptions.world. */
export interface WorldOptions {
  cycleId: number;
  shard: number;
  /**
   * Wall ms of the map's opening = clock 0 (worldCycleOf startAt: the previous cycle's entry close;
   * the map wipes WORLD.MAP_MS later, at its cycle's wipeAt).
   */
  cycleStartsAt: number;
  /** Map clock when entry closes (MAP_MS − ENTRY_CLOSE_MS). */
  entryCloseMs: number;
  /** Event boss of this cycle (bossEventOf), or null. */
  bossEvent: BossKind | null;
  /**
   * Hex world (WP-7): this room is one cycle of a hex tile (TileDirectory). The map is the tile's, the
   * cycle lasts TILE.CYCLE_MS, the budget is the tile tier's (tileBudgetParams), the NPCs follow
   * NPC_TILE, runtime indexes are reused (free-list, HW §7.8), an empty room sleeps (HW §5.5).
   */
  tile?: TileRoomOptions;
}

/** WorldOptions.tile. */
export interface TileRoomOptions {
  worldId: string;
  /** Tile key "q,r" (BattleState.tile). */
  key: string;
  tier: TileTier;
  /** Yard set of the cycle (BattleState.siteKind): the event the cycle's plan runs (world/event-runner.ts), else "idle". */
  siteKind: SiteKind;
  /**
   * Reopened after a host crash (HW §5.5): every container emptied, no budget, no floor loot, no airdrop,
   * hot zone, boss or event, no keys or caches; the garrison stands and the gates work.
   */
  reopenEmpty: boolean;
  /** T2: paid extracts left this cycle (raids/open answers EVAC.PAID_PER_CYCLE − uses). */
  evacLeft: number;
}

/** SITE_KINDS index of a yard set name (0 = idle; unknown → idle). */
export function siteKindIndex(kind: SiteKind | string): number {
  return Math.max(0, (SITE_KINDS as readonly string[]).indexOf(kind));
}

/** Human palette slots (Player.color) handed out least-used first among living humans. */
const HUMAN_COLORS = 16;
/** worldTick period (budget credits and placement, NPC respawn checks, expiry). */
const WORLD_TICK_MS = 1_000;

export class Match {
  readonly state = new BattleState();
  readonly map: MapData;
  readonly idx: CollisionIndex;
  readonly bushIndex: BushIndex;
  /** Static map runtime shared by every room on this map (walk grid, regions, indexes). */
  readonly mapRt: MapRuntime;
  /** Bot path planning (region graph, 2 ms per tick budget). */
  readonly planner: PathPlanner;
  rng: Rng;
  readonly newUid: () => string;
  readonly now: () => number;
  readonly mode: RaidMode;
  readonly ledger: Ledger;
  /** Loot v2: the room's tradable budget and find book (sim/mint.ts); disabled outside world rooms with MatchOptions.mint. */
  readonly mint: MintSystem;
  /** Loot v2: loadout uids the web marked bound (LoadoutSnapshot entry `bound`): never in the stake (stake.ts). */
  readonly boundUids = new Set<string>();
  readonly ground: GroundStore;
  readonly containers: ContainerSystem;
  readonly vision: VisionSystem;
  readonly aoi = new AoiSystem();
  /** Player-made world changes waiting to go public (disclosure.ts). */
  readonly disclosure: Disclosure = new Disclosure(this);
  readonly env: EnvRuntime;
  /** Extract id → bit index in SelfState.extractMask (MapData.extracts order). */
  readonly extractBit = new Map<string, number>();
  bullets: Bullet[] = [];
  /** Weapons v2: hand grenades thrown and not exploded yet (grenade.ts). */
  grenades: LiveGrenade[] = [];
  /** Last grenade id handed out (GrenadeMsg.id). */
  grenadeSeq = 0;
  /** MatchOptions.lootSeed (server-only: never in BattleState). */
  readonly lootSeed: number;
  /** Bosses, guards and marauder squads (NPC runtimes after the roster). */
  readonly npcs: NpcSystem;
  /** @deprecated v5 has no player-bots: always empty (pre-v5 benches still read it). */
  readonly bots: ReadonlyArray<{ rt: PlayerRuntime; role: string }> = [];
  /** WORLD v6 supply drops, hot zones and combat signals (inactive outside world mode). */
  readonly worldEvents: WorldEvents;
  /** Hex world (WP-10): the room's resource event and its resource book (sim/resource-events.ts). */
  readonly resEvents: ResourceEvents;
  /** In-raid objectives: locked rooms, safe cracking, hidden caches (inactive outside world mode). */
  readonly objectives: Objectives;
  /** First-raid quest chains (first-raid.ts): idle without a first raider on the map. */
  readonly firstRaid: FirstRaid;
  /** Hex world (WP-8): the gates of a tile room — channels, hops, arrivals, shields (sim/gates.ts). */
  readonly gates: GateSystem;
  /** Dog tags carried in through a gate: their room-local ref → the victim's and the killer's userIds (HW §7.6). */
  private readonly extTags = new Map<string, { victim?: string; by?: string }>();
  private extTagSeq = 0;
  /** Exit reports of every participant (humans are also emitted as `exit` events), in exit order. */
  readonly exitReports: PlayerExitReport[] = [];

  // ---- WORLD v6
  /** World mode options plus the backstop (durationMs = WORLD.MAP_MS: opening → wipe); null = legacy roster match. */
  readonly world: (WorldOptions & { durationMs: number }) | null;
  /** Hex world (WP-7): the tile of this room, null on the Steppe and in roster matches. */
  readonly tile: TileRoomOptions | null;
  /** T2 paid extracts left this cycle (BattleState.evacLeft); 0 elsewhere. */
  paidEvacLeft = 0;
  /** A paid T2 channel started (the room posts /api/world/evac); null in tests. */
  onPaidEvac: ((rt: PlayerRuntime) => void) | null = null;
  /** A sleeping tile room woke (BattleRoom goes back to the full tick rate); null in tests. */
  onWake: (() => void) | null = null;
  /** Hex world (HW §5.5): the room sleeps — nobody alive on it for SERVER.SLEEP_AFTER_MS; timers tick at SERVER.SLEEP_TICK_HZ. */
  private sleeping = false;
  /** Wall ms since the room has had no living human (-1 while someone is on it). */
  private emptySince = -1;
  private lastSleepTickAt = 0;
  /** HW §7.8: runtime indexes free for reuse (each from `at`: NPC_TILE.FREE_LIST_QUARANTINE_MS). Tile rooms only. */
  private readonly freeIdx: Array<{ i: number; at: number }> = [];
  /** Lives of each runtime index (0 = its first runtime): sessionId / corpse id / dog tag suffix of a reuse. */
  private readonly lifeOf: number[] = [];
  /** Every runtime of this match, those whose index was reused included (the end report's NPC settlement). */
  settlementRuntimes(): readonly PlayerRuntime[] {
    return this.retired.length ? [...this.ordered, ...this.retired] : this.ordered;
  }

  /** Runtimes whose index went back to the free-list. */
  private readonly releasedRt = new WeakSet<PlayerRuntime>();
  /** Dog tag ref → the runtime it names (refs carry the life suffix, so a reused index never answers for an old tag). */
  private readonly tagRefs = new Map<string, PlayerRuntime>();
  /**
   * HW §7.8: indexes of sessions that left through a gate, by entry id (in parking order), with the room clock of the
   * parking: a return in the same cycle takes its own index. Near the live cap the oldest one past its quarantine is
   * taken back (takeIndex): most sessions that leave never return, and a busy T1 must not run out of runtimes.
   */
  private readonly parked = new Map<string, { i: number; at: number }>();
  /**
   * Entries that left this room through a gate (their hop committed; WP-8). The room never admits one of them again by a
   * lobby or rejoin ticket — only by a hop's transit ticket (TileDirectory.admit): W may have committed the session back
   * into this room, and its stored lobby answer would build a second runtime from the entry's original loadout.
   */
  private readonly gone = new Set<string>();
  /** Runtimes whose index went to another runtime (tile rooms): the end report still settles what their exit reports list. */
  private readonly retired: PlayerRuntime[] = [];
  /** placeRuntime calls (runtimePlacements). */
  private placements = 0;
  /** Spawn spots handed out recently (spawn.ts pickEntrySpawn). */
  readonly recentSpawns: Array<{ x: number; y: number; at: number }> = [];
  /** Party drops by dropId: the first member's spot, where later members of the drop land (spawn.ts). */
  readonly partyDrops = new Map<string, PartyDropAnchor>();
  /** BossSpot of the event boss that spawned (world mode), else null; a tile's plan sets it once (startEventBoss). */
  eventBossSpot: BossSpot | null = null;
  /** Latest end of any human's NPC peace window (npc.ts skips the peace pass after it). */
  peaceUntil: number = NPC.PEACE_MS;
  /** A6: uniques that vanished with corpses / player-dropped ground items (loot v2: destroyed on the web). */
  readonly expired: ItemLike[] = [];
  private readonly byUser = new Map<string, PlayerRuntime>();
  private readonly byEntry = new Map<string, PlayerRuntime>();
  private readonly npcAnchors: NpcAnchor[];
  private entrySpotCache: ReadonlyArray<{ x: number; y: number; side?: MapSide }> | null = null;
  private nextWorldTickAt = 0;

  private readonly runtimes = new Map<string, PlayerRuntime>();
  private readonly ordered: PlayerRuntime[] = [];
  private events: MatchEvent[] = [];
  private readonly npcOnlyUntilMs: number;
  report: MatchEndReport | null = null;

  constructor(opts: MatchOptions) {
    this.rng = opts.rng ?? mulberry32(randomInt(0, 2 ** 32 - 1));
    this.newUid = opts.newUid ?? randomUUID;
    this.now = opts.now ?? Date.now;
    this.mode = opts.mode ?? "demo";
    this.ledger = new Ledger(opts.strictLedger ?? false);
    const seed = (opts.mapSeed ?? Math.floor(this.rng() * 2 ** 32)) >>> 0;

    this.map = opts.map ?? matchMap(seed, opts.mapId);
    const tile = opts.world?.tile ?? null;
    this.tile = tile;
    // Room creation at the latest (process boot for the Steppe): nothing static is built in a tick. A hex
    // tile with a yard runs the cycle's building set: its own flags, walk grid and regions (nav.ts).
    this.mapRt = tile && this.map.site ? siteMapRuntime(this.map, siteKindIndex(tile.siteKind)) : mapRuntime(this.map);
    // Own flag copy when the map has locked-room gates (objectives.ts toggles them per match).
    this.idx = hasLockOverlay(this.mapRt.idx, this.map) ? matchCollisionIndex(this.mapRt.idx) : this.mapRt.idx;
    this.bushIndex = this.mapRt.bushIndex;
    this.planner = new PathPlanner(this.mapRt.regions, () => this.state.clockMs);
    this.ground = new GroundStore(this.map.width, this.map.height);
    this.map.extracts.forEach((e, i) => this.extractBit.set(e.id, i));

    this.state.matchId = opts.matchId ?? this.newUid();
    this.state.mapId = this.map.id;
    this.state.mapSeed = seed;
    this.lootSeed = (opts.lootSeed ?? seed) >>> 0;
    this.world = opts.world ? { ...opts.world, durationMs: tile ? TILE.CYCLE_MS : WORLD.MAP_MS } : null;
    // Loot v2: the Steppe shard-cycle is one budget room (STEPPE_BUDGET); a hex tile — its tier's (tileBudgetParams).
    // A crash reopen mints nothing (HW §5.5: the tradable budget is 0).
    this.mint = new MintSystem(this, (opts.mint ?? false) && !tile?.reopenEmpty, tile ? tileBudgetParams(tile.tier) : steppeBudgetParams(), opts.shellBuild ?? 0);
    if (tile) {
      this.state.tile = tile.key;
      this.state.siteKind = siteKindIndex(tile.siteKind);
      this.paidEvacLeft = tile.tier === 2 ? Math.max(0, Math.min(EVAC.PAID_PER_CYCLE, Math.floor(tile.evacLeft))) : 0;
      this.state.evacLeft = this.paidEvacLeft;
    }
    this.state.phase = this.world ? "open" : "drop";
    this.state.startedAt = this.world ? this.world.cycleStartsAt : this.now();
    this.state.clockMs = 0;
    this.state.durationMs = this.world ? this.world.durationMs : MATCH.DURATION_MS;
    // Hex world (HW §3.2): the room's clock starts at the world's hour (one sky on both sides of a gate).
    this.env = initEnvironment(this, opts.envSeed ?? Math.floor(this.rng() * 2 ** 32) >>> 0, opts.weatherOverride ?? "", tile && this.world ? worldTodMin(this.world.cycleStartsAt) : undefined);
    this.npcOnlyUntilMs = opts.npcOnlyUntilMs ?? 0;
    // Humans only (NPC MODEL v5): a pre-v5 bot entry is skipped, never turned into a player.
    const roster = opts.roster.filter((r) => r.isBot !== true);
    // NPCs are rolled from the secret loot seed alone (legacy roster mode).
    // World mode (D12): only the event boss's spot spawns (boss + guards), no roll; no event, no boss.
    const bossesOn = opts.bosses ?? !opts.emptyWorld;
    const ev = this.world?.bossEvent ?? null;
    const bossSpawns: BossSpot[] = !bossesOn ? [] : this.world
      ? (ev ? this.map.bosses.filter((b) => b.kind === ev).slice(0, 1) : [])
      : rollBossSpawns(this.lootSeed, this.map.bosses);
    // HW §6.6: in a cycle with an event the yard's own posts (kind "site") do not spawn — the event's NPCs take them.
    const posts0 = opts.npcPosts ?? npcPostsOf(this.map);
    const posts = tile && tile.siteKind !== "idle" && !opts.npcPosts ? posts0.filter((p) => p.kind !== "site") : posts0;
    const marauders = opts.marauders ?? (!opts.emptyWorld || !!opts.npcPosts || !!opts.npcSpawns);
    const rolled: NpcSquadSpawn[] = !marauders ? [] : (opts.npcSpawns ?? rollNpcSpawns(this.lootSeed, posts, bossGroupNpcCount(bossSpawns)));
    // Hex world (HW §6.5): at most NPC_TILE npcCap − eventReserve alive from the start (the reserve is the events').
    const squads = tile && !opts.npcSpawns ? capSquads(rolled, npcStartCap(tile.tier) - bossGroupNpcCount(bossSpawns)) : rolled;
    const npcCount = bossGroupNpcCount(bossSpawns) + squads.reduce((n, q) => n + q.members, 0);
    // World mode: a fixed capacity (D16); indexes are never reused, admission refuses before it is full.
    // A hex tile room's index space is NPC_TILE.RUNTIMES (HW §7.8, with its free-list); the Steppe shard's WORLD's.
    this.vision = new VisionSystem(this.world ? (tile ? NPC_TILE.RUNTIMES : WORLD.MAX_RUNTIMES_PER_SHARD) : roster.length + npcCount);
    if (this.world) {
      const spot = bossSpawns[0] ?? null;
      this.eventBossSpot = spot;
      this.state.cycleId = this.world.cycleId >>> 0;
      this.state.entryCloseMs = this.world.entryCloseMs;
      this.state.bossKind = spot ? spot.kind : "";
      this.state.bossZone = spot ? (this.map.zones.find((z) => z.id === spot.zone)?.name ?? spot.zone) : "";
      this.state.bossState = spot ? 1 : 0;
    }
    this.containers = new ContainerSystem(this);
    this.firstRaid = new FirstRaid(this);
    this.worldEvents = new WorldEvents(this, !!this.world && !tile?.reopenEmpty && (opts.worldEvents ?? !opts.emptyWorld), opts.worldEventsOverride);
    this.objectives = new Objectives(this, opts.objectives ?? (!!this.world && !opts.emptyWorld && !tile?.reopenEmpty), {
      bosses: bossSpawns.map((b) => ({ kind: b.kind, zone: b.zone })),
      squads,
    });
    this.npcs = new NpcSystem(this);
    this.resEvents = new ResourceEvents(this);
    this.gates = new GateSystem(this);
    if (opts.containerLoot && this.mode === "live") this.containers.allocatePool(opts.containerLoot);

    if (!opts.emptyWorld) this.setupWorld();
    // HW §5.5: a crash reopen has every container open and empty.
    if (tile?.reopenEmpty) this.containers.emptyAll();
    this.npcAnchors = npcAnchorsOf(bossSpawns, squads, posts);
    this.setupPlayers(roster, loadoutMap(opts.loadouts), this.npcAnchors);
    this.setupNpcs(bossSpawns, squads, posts, opts.npcBrains ?? opts.botBrains ?? true);
    this.updateCounters();
  }

  /** Bosses and guards (pre-v5 name; the same NpcSystem as every NPC). */
  get bosses(): NpcSystem {
    return this.npcs;
  }

  get clock(): number {
    return this.state.clockMs;
  }

  get ended(): boolean {
    return this.report !== null;
  }

  emit(e: MatchEvent): void {
    this.events.push(e);
    // Combat signals listen to raw sounds (the field is unset while the constructor runs).
    if (e.type === "sound") (this.worldEvents as WorldEvents | undefined)?.onSound(e.src, e.kind, e.x, e.y, e.variant);
  }

  drainEvents(): MatchEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  runtime(id: string): PlayerRuntime | undefined {
    return this.runtimes.get(id);
  }

  rosterRuntime(rosterIndex: number): PlayerRuntime | undefined {
    return this.ordered[rosterIndex];
  }

  allRuntimes(): readonly PlayerRuntime[] {
    return this.ordered;
  }

  player(id: string): Player | undefined {
    return this.state.players.get(id);
  }

  // ---------------------------------------------------------------- setup

  private setupWorld(): void {
    // A map that schedules its own closes (the Steppe: N2 / S2 at 25:00) is authoritative, so every
    // side keeps an always-open allowed extract; only maps without any (legacy) get a random half.
    const mapSchedules = this.world !== null || this.map.extracts.some((e) => e.closesAtMs !== undefined);
    const closing = new Set(
      mapSchedules ? [] : shuffle(this.rng, this.map.extracts.map((_, i) => i)).slice(
        0,
        Math.floor(this.map.extracts.length * MATCH.EXTRACT_CLOSE_EARLY_FRACTION),
      ),
    );
    this.map.extracts.forEach((spot, i) => {
      const e = new Extract();
      e.id = spot.id;
      e.x = spot.x;
      e.y = spot.y;
      e.r = spot.r;
      if (this.world) {
        // D8: every extract is open from clock 0 (each player arms after their own entry); the
        // map's early-closing ones (N2 / S2) close EXTRACT_EARLY_CLOSE_MS before the wipe.
        e.openAt = 0;
        e.closeAt = spot.closesAtMs !== undefined ? this.world.durationMs - (this.tile ? EVAC.EARLY_CLOSE_MS : WORLD.EXTRACT_EARLY_CLOSE_MS) : 0;
      } else {
        e.openAt = MATCH.EXTRACT_OPEN_AT_MS;
        e.closeAt = spot.closesAtMs ?? (closing.has(i) ? Math.round(MATCH.DURATION_MS * MATCH.EXTRACT_CLOSE_EARLY_AT) : 0);
      }
      this.state.extracts.set(e.id, e);
    });

    if (this.tile?.reopenEmpty) return;
    for (const spot of this.map.lootSpots) {
      const it = this.rollFloorLoot(spot.tier);
      if (it) spawnGroundItem(this, it, spot.x, spot.y);
    }
  }

  /**
   * Floor loot of one loot spot (v4 zoning, shared FLOOR_LOOT): most spots stay empty, the rest roll
   * their tier's table (wilds almost nothing, medkits only on T3/T4 spots). Demo mode: a common gun
   * with DEMO_GUN_CHANCE, only on spots of tier >= DEMO_GUN_MIN_TIER. Maps without zones (the v1
   * legacy test layout) keep the v1 flat table and demo gun. Loot v2 rooms (Match.mint): no floor guns
   * at all (BUDGET.FLOOR_GUN_CHANCE = 0: everything tradable is in the budget).
   */
  private rollFloorLoot(tier: number): ItemLike | null {
    // A map without zones (the v1 legacy test layout, every spot "tier 1") has no zoning: v1 rules.
    const zoneless = this.map.zones.length === 0;
    if (this.mint.enabled && !zoneless) {
      const roll = rollFloorLoot(this.rng, tier);
      return roll ? makeItem(roll.def, { qty: roll.qty }) : null;
    }
    if (this.mode === "demo" && (zoneless || tier >= FLOOR_LOOT.DEMO_GUN_MIN_TIER) && this.rng() < FLOOR_LOOT.DEMO_GUN_CHANCE) {
      const it = makeItem(this.rng() < 0.55 ? "rifle" : "shotgun", { uid: this.newUid(), rarity: 0 });
      this.ledger.register(it, "minted");
      return it;
    }
    const roll = zoneless ? pickWeighted(this.rng, LEGACY_FLOOR_LOOT) : rollFloorLoot(this.rng, tier);
    return roll ? makeItem(roll.def, { qty: roll.qty }) : null;
  }

  /**
   * A fresh unique for a first raider's personal crate (first-raid.ts): a new uid, registered in the
   * ledger as "first_raid" (PlayerExitReport.firstRaidFound when its owner extracts it).
   */
  mintFirstRaid(u: LootUnique): ItemLike {
    const it = makeItem(u.def, { uid: this.newUid(), rarity: u.rarity });
    this.ledger.register(it, "first_raid");
    return it;
  }

  private setupPlayers(roster: RosterEntry[], loadouts: LoadoutMap, npcAnchors: readonly NpcAnchor[] = []): void {
    const spawns = assignSpawns(this.rng, spawnsClearOfNpcs(this.map.spawns, npcAnchors, roster.length), roster.length);
    const colors = shuffle(this.rng, Array.from({ length: Math.max(16, roster.length) }, (_, i) => i));
    const used = new Map<string, number>();
    const allMask = (1 << Math.min(8, this.map.extracts.length)) - 1;
    // Tarkov rule (map memo §6): never your own side's extracts. A map whose extracts leave a side
    // with none (hand-made test maps, the legacy layout) falls back to every extract.
    const maskOf = (side: MapSide) => extractMask(this.map, side) || allMask;
    roster.forEach((entry, i) => {
      const id = `pending${i}`;
      const spawn = spawns[i] ?? { x: this.map.width / 2, y: this.map.height / 2, side: 0 as MapSide };
      // More players than spawn spots: spread the ones sharing a spot out a little.
      const k = `${spawn.x},${spawn.y}`;
      const lap = used.get(k) ?? 0;
      used.set(k, lap + 1);
      const p = new Player();
      p.sessionId = id;
      p.nickname = entry.nickname;
      p.color = colors[i]! % 256;
      p.x = spawn.x + lap * 60;
      p.y = spawn.y;
      p.hp = PLAYER.MAX_HP;
      p.alive = true;
      const s = new SelfState();
      s.userId = entry.userId ?? "";
      s.isBot = false;
      s.side = spawn.side;
      s.extractMask = maskOf(spawn.side);
      const selfKey = selfKeyOf(i);
      this.state.players.set(id, p);
      this.state.self.set(selfKey, s);

      const snap = entry.userId ? loadouts.get(entry.userId) : undefined;
      const rt = newRuntime(id, i, selfKey, entry, false, p, s, snap);
      if (snap) this.loadLoadout(rt, snap);
      giveFreeKit(rt);
      syncPublic(rt);
      this.runtimes.set(id, rt);
      this.placeRuntime(this.ordered.length, rt);
      if (rt.userId && !this.byUser.has(rt.userId)) this.byUser.set(rt.userId, rt);
    });
  }

  // ---------------------------------------------------------------- world entries (WORLD v6)

  /**
   * Put an admitted entry on the map (spec §3.4): the next runtime index (after every NPC and
   * earlier entry), a late-join spawn (spawn.ts), extracts armed EXTRACT_ARM_MS from now (a first
   * raider's at once, first-raid.ts), the loadout + free kit, and the arrival's stake reading for the
   * room's budget (sim/mint.ts). The runtime stands idle (not connected) until attachHuman. World mode only.
   */
  addHuman(e: EntryInit): PlayerRuntime {
    if (!this.world) throw new Error("addHuman: world mode only");
    if (this.ended) throw new Error("addHuman: the map was wiped");
    const { i, life } = this.takeIndex(e.entryId);
    if (i >= this.vision.n) throw new Error(`addHuman: runtime capacity ${this.vision.n} reached`);
    this.wake();
    const clock = this.clock;
    const partyId = e.partyId ?? "";
    const dropId = partyId ? (e.dropId ?? "") : "";
    // A party drop (spawn.ts): the drop's first member picks a normal entry spot (the landing zone),
    // later members of the same drop land 150–300 px from it, on its side, within PARTY.DROP_TTL_MS.
    // First raid (JoinTicket.tutorial, first-raid.ts): a solo first raider lands on a quiet entry spot
    // (no NPC near, real containers in reach); in a party drop it lands with the drop. Either way the
    // quest chain runs for it (starter crate in front, extracts armed at once).
    const first = e.tutorial === true;
    const spawn = dropId
      ? pickDropSpawn(this, this.rng, e.userId, dropId, partyId)
      : first ? pickFirstRaidSpawn(this, this.rng, e.userId) : pickEntrySpawn(this, this.rng, e.userId);
    const id = life ? `e${i}.${life}` : `e${i}`;
    const p = new Player();
    p.sessionId = id;
    p.nickname = e.nickname;
    p.color = this.leastUsedColor();
    p.skin = skinCode(e.skin);
    p.guild = e.guild ?? "";
    p.x = spawn.x;
    p.y = spawn.y;
    // Facing into the map, not at the border wall: the client takes this aim until the mouse or a
    // stick moves, so a phone raider's view cone (and a first raider's starter crate) is in front.
    p.aim = Math.atan2(this.map.height / 2 - spawn.y, this.map.width / 2 - spawn.x);
    p.hp = PLAYER.MAX_HP;
    p.alive = true;
    const s = new SelfState();
    s.userId = e.userId;
    s.isBot = false;
    s.side = spawn.side;
    s.extractMask = this.extractMaskOf(spawn.side);
    s.enteredAt = clock;
    s.extractArmAt = clock + (this.tile ? EVAC.ARM_MS : WORLD.EXTRACT_ARM_MS);
    const selfKey = selfKeyOf(i);
    this.state.players.set(id, p);
    this.state.self.set(selfKey, s);
    const rt = newRuntime(id, i, selfKey, { userId: e.userId, nickname: e.nickname }, false, p, s, e.snapshot ?? undefined);
    rt.entryId = e.entryId;
    rt.enteredAtMs = clock;
    rt.guest = e.guest;
    rt.level = e.level;
    rt.loadoutId = e.loadoutId;
    rt.partyId = partyId;
    rt.dropId = dropId;
    rt.firstRaid = first;
    rt.life = life;
    if (e.side) rt.side = e.side;
    if (e.creditedTiers) rt.creditedTiers = e.creditedTiers;
    // Hex world (WP-8): the lobby entry is leg 0 of the session; the newcomer's flags; the session's guild snapshot.
    rt.legNo = 0;
    rt.sessionMsBefore = 0;
    rt.victimKills = [];
    rt.guildId = e.guildId ?? null;
    if (e.gateFlags) s.gateFlags = e.gateFlags & 0xff;
    if (this.tile) s.extractMask = this.tileExtractMask(spawn, first);
    if (e.snapshot) this.loadLoadout(rt, e.snapshot);
    giveFreeKit(rt);
    syncPublic(rt);
    rt.idleSince = this.now();
    rt.lastInputAt = rt.idleSince;
    this.runtimes.set(id, rt);
    this.placeRuntime(i, rt);
    this.byUser.set(e.userId, rt);
    this.byEntry.set(e.entryId, rt);
    this.peaceUntil = Math.max(this.peaceUntil, clock + NPC.PEACE_MS);
    this.mint.onArrival(rt);
    if (first) this.firstRaid.start(rt);
    else if (e.firstCrossing && this.tile) fcStart(this, rt, null);
    this.updateCounters();
    return rt;
  }

  // ---------------------------------------------------------------- hops (WP-8, HW §7.5–§7.6)

  /**
   * Room B: a session that crossed a gate (the snapshot W handed over on arrive) — its parked index if it was here
   * this cycle, a free arrival point of the gate facing A (sim/gates.ts arrivalPoint), the arrival shield, the gear,
   * HP and magazines it carried, extracts armed by the session's time (EVAC.ARM_MS from the session's start), the
   * cooldown GATE.COOLDOWN_MS, the tiers its budget credited (creditedTiers), `First crossing`. The leg's counters
   * start at zero (the report of this room is only its leg). Stands idle (no client) until attachHuman.
   */
  arriveHuman(snap: TransitSnapshot): PlayerRuntime {
    if (!this.world || !this.tile) throw new Error("arriveHuman: tile rooms only");
    if (this.ended) throw new Error("arriveHuman: the map was wiped");
    const { i, life } = this.takeIndex(snap.entryId);
    if (i >= this.vision.n) throw new Error(`arriveHuman: runtime capacity ${this.vision.n} reached`);
    this.wake();
    const clock = this.clock;
    const from = this.gates.views.find((v) => v.to === snap.fromTile) ?? this.gates.views[0];
    const at = from ? this.gates.arrivalPoint(from, snap.partyId ?? "") : { x: this.map.width / 2, y: this.map.height / 2 };
    const id = life ? `e${i}.${life}` : `e${i}`;
    const p = new Player();
    p.sessionId = id;
    p.nickname = snap.nickname;
    p.color = this.leastUsedColor();
    p.skin = skinCode(snap.skin);
    p.guild = snap.guild ?? "";
    p.x = at.x;
    p.y = at.y;
    const cx = this.map.shape?.cx ?? this.map.width / 2;
    const cy = this.map.shape?.cy ?? this.map.height / 2;
    p.aim = Math.atan2(cy - at.y, cx - at.x);
    p.hp = Math.max(1, Math.min(PLAYER.MAX_HP, snap.hp));
    p.alive = true;
    const s = new SelfState();
    s.userId = snap.userId;
    s.isBot = false;
    s.side = 0;
    // A raider who came through a gate sees every extract of the tile (HW §8.1).
    s.extractMask = (1 << Math.min(8, this.map.extracts.length)) - 1;
    s.enteredAt = clock;
    s.extractArmAt = clock + Math.max(0, EVAC.ARM_MS - Math.max(0, snap.sessionMs));
    s.gateFlags = snap.gateFlags & 0xff;
    s.gateReadyAt = Math.max(1, Math.floor(clock + GATE.COOLDOWN_MS));
    s.shieldUntil = Math.max(1, Math.floor(clock + GATE.SHIELD_MAX_MS));
    const selfKey = selfKeyOf(i);
    this.state.players.set(id, p);
    this.state.self.set(selfKey, s);
    const rt = newRuntime(id, i, selfKey, { userId: snap.userId, nickname: snap.nickname }, false, p, s, undefined);
    rt.entryId = snap.entryId;
    rt.enteredAtMs = clock;
    rt.guest = snap.guest;
    rt.level = snap.level;
    rt.loadoutId = snap.loadoutId;
    rt.partyId = snap.partyId ?? "";
    // The party drop it came with (HW §7.6 TransitSnapshot `dropId`): a late member of that drop admitted here lands
    // next to it, as on its first tile (spawn.ts pickDropSpawn).
    rt.dropId = rt.partyId ? (snap.dropId ?? "") : "";
    rt.life = life;
    rt.touch = snap.touch === true;
    if (snap.side) rt.side = snap.side;
    rt.creditedTiers = snap.creditedTiers;
    rt.legNo = snap.legNo + 1;
    rt.sessionMsBefore = Math.max(0, snap.sessionMs);
    rt.victimKills = [];
    rt.bossHits = [];
    // GATE.MAX_ARRIVALS (HW §7.6 step 1): the session's arrivals so far and this one.
    rt.arrivals = [...(snap.arrivals ?? []).slice(-63), arrivalKey(this.tile?.key ?? "", this.world?.cycleId ?? 0)];
    rt.guildId = snap.guildId;
    // The HUD's in-raid XP goes on from the session's (plan §5 п. 565): the estimate and the counts it caps by.
    if (snap.xp && !snap.guest) {
      s.raidXp = Math.max(0, Math.min(0xffff, Math.floor(snap.xp.raidXp)));
      rt.xpBase = { containers: Math.max(0, Math.floor(snap.xp.containers)), objectives: Math.max(0, Math.floor(snap.xp.objectives)), victims: snap.xp.victims.slice(-256) };
    }
    rt.arrivedSlot = from?.slot ?? -1;
    for (const u of snap.fired ?? []) rt.firedUids.add(u);
    this.loadTransitItems(rt, snap.items);
    // WP-10 (HW §9.9): the session's resource stacks, in this room's book under its own lots.
    if (snap.res?.length) this.resEvents.arrive(rt, snap.res);
    // A tile key back on its own tile in its own cycle (TransitItem.ref): its still-locked room reserves the stash again
    // (transferOut released it when the key left; HW §10.5). A key of another tile or cycle matches no lock here.
    this.objectives.onKeysSeen([...s.slots.values()]);
    if (snap.active === "w1" || snap.active === "w2") s.active = snap.active;
    fixActive(rt);
    syncPublic(rt);
    rt.idleSince = this.now();
    rt.lastInputAt = rt.idleSince;
    this.runtimes.set(id, rt);
    this.placeRuntime(i, rt);
    this.byUser.set(snap.userId, rt);
    this.byEntry.set(snap.entryId, rt);
    this.peaceUntil = Math.max(this.peaceUntil, clock + NPC.PEACE_MS);
    this.mint.onArrival(rt);
    if (snap.firstCrossing) fcStart(this, rt, snap.firstCrossing);
    this.updateCounters();
    return rt;
  }

  /** The snapshot's items into the slots: every unique has its web row in this room now (W moved it at the commit). */
  private loadTransitItems(rt: PlayerRuntime, items: readonly TransitItem[]): void {
    const s = rt.self.slots;
    const equipFirst = [...items].sort((a, b) => Number(isBagKey(a.key as never) || a.key.startsWith("p")) - Number(isBagKey(b.key as never) || b.key.startsWith("p")));
    for (const e of equipFirst) {
      const d = itemDef(e.def);
      const key = e.key;
      const ok = d && isSlotKey(key) && accepts(key, d) && !s.get(key) && (!isBagKey(key) || bagKeys(bpLevelOf(s)).includes(key)) && (!d.unique || !!e.uid || (e.flags ?? 0) & ITEM_FLAGS.FREE);
      if (!ok) {
        console.error(`[match ${this.state.matchId}] arrival ${rt.entryId}: skipped ${e.def} at ${key}`);
        continue;
      }
      // A tile key keeps its ref (plan WP-8 «От WP-7»): it opens its own room again on a return within the cycle.
      let ref = transitRefOf(e.def, e.ref) ?? "";
      if (e.def === "junk_dogtag" && (e.victim || e.by)) {
        ref = `x${++this.extTagSeq}`;
        this.extTags.set(ref, { ...(e.victim ? { victim: e.victim } : {}), ...(e.by ? { by: e.by } : {}) });
      }
      const it = makeItem(e.def, { uid: e.uid, qty: e.qty, rarity: e.rarity, dur: e.dur, mag: e.mag, flags: e.flags ?? 0, label: e.label, lvl: e.lvl, ref });
      if (e.uid && d!.unique && !((e.flags ?? 0) & ITEM_FLAGS.FREE) && !this.ledger.register(it, "loadout")) continue;
      if (e.uid && (e.bound || e.mintClass === "worn" || e.origin === "first_raid")) this.boundUids.add(e.uid);
      s.set(key, cloneItem(it));
      // GS P-2 (HW §7.5): junk this session found in an earlier leg is still its find here (sim/found.ts).
      if (!e.uid && e.foundQty) carryFound(rt, e.def, Math.min(e.qty, e.foundQty));
    }
  }

  /** The TransitSnapshot of `rt` crossing gate `slot` (HW §7.6: what B needs, nothing room-local). */
  hopSnapshot(rt: PlayerRuntime, hopId: string, slot: EdgeSlot): TransitSnapshot {
    const clock = this.clock;
    const tier = this.tile?.tier ?? 1;
    const items: TransitItem[] = [];
    const resItems: ItemLike[] = [];
    // GS P-2: the session's find marks ride on its junk lines (in line order, like markFound at the exit).
    const found = new Map(rt.found?.have ?? []);
    for (const { key, item } of carriedItems(rt)) {
      // WP-10 (HW §9.9): resource stacks ride as `res` (their units by seq), never as items.
      if (isResourceItem(item)) {
        resItems.push(item);
        continue;
      }
      // A first raider's crate find is never carried by anyone else (it is created for its owner only).
      if (item.uid && this.ledger.known.get(item.uid)?.origin === "first_raid" && this.firstRaid.ownerOf(item.uid) !== rt) continue;
      items.push(this.transitItem(rt, key, item, found));
    }
    const tierMs: [number, number, number, number] = [0, 0, 0, 0];
    tierMs[tier - 1] = Math.max(0, clock - rt.enteredAtMs);
    const heal = rt.self.healUntil > clock && (rt.self.healKind === "bandage" || rt.self.healKind === "medkit")
      ? { kind: rt.self.healKind as "bandage" | "medkit", leftMs: Math.min(60_000, rt.self.healUntil - clock) }
      : undefined;
    const snap: TransitSnapshot = {
      v: HOP.SNAPSHOT_V,
      hopId,
      entryId: rt.entryId,
      legNo: rt.legNo ?? 0,
      userId: rt.userId ?? "",
      nickname: rt.nickname,
      guildId: rt.guildId ?? null,
      ...(rt.pub.guild ? { guild: rt.pub.guild } : {}),
      ...(rt.side ? { side: rt.side } : {}),
      level: rt.level,
      guest: rt.guest,
      loadoutId: rt.loadoutId,
      ...(rt.partyId ? { partyId: rt.partyId } : {}),
      ...(rt.partyId && rt.dropId && UUID_RE.test(rt.dropId) ? { dropId: rt.dropId.toLowerCase() } : {}),
      ...(rt.pub.skin ? { skin: skinIdOf(rt.pub.skin) } : {}),
      ...(rt.touch ? { touch: true } : {}),
      fromTile: this.tile?.key ?? "",
      fromSlot: slot,
      sessionMs: Math.max(0, (rt.sessionMsBefore ?? 0) + clock - rt.enteredAtMs),
      hp: rt.pub.hp,
      ...(heal ? { heal } : {}),
      ...(rt.self.active ? { active: rt.self.active } : {}),
      items,
      res: this.resEvents.peekOut(resItems),
      ...(rt.destroyed.length > 0 ? { destroyed: rt.destroyed.map((it) => this.transitItem(rt, "", it)) } : {}),
      ...(rt.firedUids.size > 0 ? { fired: firedForTransit(rt.firedUids, items) } : {}),
      creditedTiers: rt.creditedTiers ?? 0,
      gateFlags: rt.self.gateFlags,
      ...(rt.fc ? { firstCrossing: { step: rt.fc.step, opened: rt.fc.opened } } : {}),
      ...(rt.arrivals && rt.arrivals.length > 0 ? { arrivals: rt.arrivals.slice(-64) } : {}),
      ...(rt.guest
        ? {}
        : {
            xp: {
              raidXp: rt.self.raidXp,
              containers: (rt.xpBase?.containers ?? 0) + rt.stats.containersSearched,
              objectives: (rt.xpBase?.objectives ?? 0) + (rt.stats.objectives ?? 0),
              victims: [...(rt.xpBase?.victims ?? []), ...rt.victims].slice(-256),
            },
          }),
      leg: {
        legNo: rt.legNo ?? 0,
        matchId: this.state.matchId,
        tileKey: this.tile?.key ?? "",
        tier,
        enteredAtMs: rt.enteredAtMs,
        leftAtMs: clock,
        stats: { ...rt.stats },
        tierMs,
        victims: [...rt.victims],
        kills: [...(rt.victimKills ?? [])],
        bossHits: [...(rt.bossHits ?? [])],
        ...(rt.bossTrophies.size > 0 ? { bossTrophies: [...rt.bossTrophies] } : {}),
      },
      itemsHash: "",
    };
    snap.itemsHash = itemsHashOf(snap.items, snap.res);
    return snap;
  }

  private transitItem(rt: PlayerRuntime, key: string, item: ItemLike, found?: Map<string, number>): TransitItem {
    const d = itemDef(item.def);
    const origin = !item.uid ? "store" : (this.ledger.known.get(item.uid)?.origin ?? "loadout");
    const out: TransitItem = {
      key,
      def: item.flags & ITEM_FLAGS.RATION ? rationDefOf(item.def) : item.def,
      qty: item.qty,
      rarity: item.rarity,
      dur: item.dur,
      origin: origin === "mint" || origin === "field" ? "mint" : origin === "first_raid" ? "first_raid" : origin === "minted" ? "alpha" : item.uid ? "loadout" : "store",
    };
    if (item.uid) out.uid = item.uid;
    if (item.mag) out.mag = item.mag;
    if (item.flags & ~ITEM_FLAGS.RATION) out.flags = item.flags & ~ITEM_FLAGS.RATION;
    if (item.label) out.label = item.label;
    if (item.lvl) out.lvl = item.lvl;
    if (d?.id === "junk_dogtag" && item.ref) {
      const tag = this.tagOf(item.ref);
      if (tag.victim) out.victim = tag.victim;
      if (tag.by) out.by = tag.by;
    }
    const ref = transitRefOf(item.def, item.ref);
    if (ref) out.ref = ref;
    if (found && !item.uid) {
      const f = lineFoundQty(found, item.def, item.qty);
      if (f > 0) out.foundQty = f;
    }
    if (item.uid && this.boundUids.has(item.uid)) out.bound = true;
    if (item.uid && (origin === "mint" || origin === "field")) {
      const info = this.mint.info.get(item.uid);
      if (info) {
        if (info.by === undefined) this.mint.onPick(rt, item);
        out.src = info.src;
        out.mintClass = info.cls ?? "worn";
        if (info.by) out.foundBy = info.by;
        if (info.entry) out.foundEntryId = info.entry;
        out.foundTier = info.tier;
        if (info.atMs !== undefined) out.foundAtMs = info.atMs;
      }
    }
    return out;
  }

  /** victim / killer userIds of a dog tag ref: a runtime of this room, or a tag carried in through a gate. */
  private tagOf(ref: string): { victim?: string; by?: string } {
    const v = this.tagRefs.get(ref);
    if (v) return { ...(v.userId ? { victim: v.userId } : {}), ...(v.killerUserId ? { by: v.killerUserId } : {}) };
    return this.extTags.get(ref) ?? {};
  }

  /**
   * The freeze (HW §7.6 step 4): the raider leaves the simulation and the rejoin maps — hidden, unhurt, no input
   * (sim/gates.ts hiddenNow) — while A commits. The index stays its own.
   */
  freezeForHop(rt: PlayerRuntime, hold: TransitHold): void {
    rt.transit = hold;
    rt.vx = 0;
    rt.vy = 0;
    rt.queue.length = 0;
    rt.pendingThrow = null;
    rt.triggerHeld = false;
    rt.pressPending = false;
    closeSearch(this, rt, "left");
    cancelReload(rt);
    cancelHeal(rt);
    rt.self.extractId = "";
    rt.self.extractStartedAt = 0;
    if (rt.userId && this.byUser.get(rt.userId) === rt) this.byUser.delete(rt.userId);
    if (rt.entryId && this.byEntry.get(rt.entryId) === rt) this.byEntry.delete(rt.entryId);
  }

  /** W refused the commit / the abort landed: the raider stands at the gate again (HW §7.6 step 6, 409). */
  unfreezeFromHop(rt: PlayerRuntime): void {
    rt.transit = null;
    if (!rt.pub.alive) return;
    if (rt.userId) this.byUser.set(rt.userId, rt);
    if (rt.entryId) this.byEntry.set(rt.entryId, rt);
  }

  /**
   * W committed (HW §7.6 step 6, 200): the uids the raider carries resolve `transferred` (H3: one resolution each),
   * the runtime leaves for good, its index is parked for its entry (HW §7.8), the client gets TRANSIT and close 4106.
   * `msg` null — W committed the hop but closed it before B placed the session (HopSettled, plan §5 п. 570): the same
   * resolution (what it carried moved to B at the commit and was settled there), and the client is told its raid is
   * over instead (event `hopSettled`: close NOT_IN_WORLD `crossing_closed`), never a ticket into a room that is gone.
   */
  transferOut(rt: PlayerRuntime, msg: TransitMsg | null): void {
    rt.transit = null;
    if (rt.entryId) this.gone.add(rt.entryId);
    const tell = () => {
      if (!rt.userId) return;
      if (msg) this.emit({ type: "transit", to: rt.rosterIndex, userId: rt.userId, msg });
      else this.emit({ type: "hopSettled", to: rt.rosterIndex, userId: rt.userId });
    };
    // The room already ended (its end report listed the raider in `inflight` and resolved what it carried): only the
    // client is told where it goes.
    if (this.ended) {
      tell();
      return;
    }
    const carried = carriedItems(rt).map((c) => c.item);
    for (const it of carried) this.ledger.resolve(it, "transferred");
    // WP-10: the units the snapshot named leave this room's book (W moved them to B at the commit).
    this.resEvents.takeOut(carried.filter(isResourceItem));
    // A room key carried off this tile is junk elsewhere: its locked room frees the stash reserve.
    this.objectives.onKeysGone(carried);
    rt.self.slots.clear();
    rt.hopped = true;
    rt.pub.alive = false;
    rt.self.gateChannelAt = 0;
    rt.self.gateChannelSlot = -1;
    this.vision.clearRow(rt.rosterIndex);
    this.parkHuman(rt);
    tell();
    this.updateCounters();
  }

  /** The MIA report of a frozen raider's leg (MatchEndReport.inflight: W uses it if the hop stays reserved). */
  inflightReport(rt: PlayerRuntime): PlayerExitReport {
    const lost = carriedItems(rt).map((c) => c.item).filter((it) => !(it.flags & ITEM_FLAGS.FREE) && !isResourceItem(it));
    return {
      matchId: this.state.matchId,
      userId: rt.userId ?? "",
      exit: "mia",
      atMs: this.clock,
      kills: rt.self.kills,
      level: rt.level,
      extracted: [],
      lost: lost.map(toSettled),
      destroyed: rt.destroyed.map(toSettled),
      stats: { ...rt.stats },
      entryId: rt.entryId,
      enteredAtMs: rt.enteredAtMs,
      victims: [...rt.victims],
      ...this.legFields(rt),
    };
  }

  /** The leg part of an exit report of a tile room (HW §7.5). */
  private legFields(rt: PlayerRuntime): Partial<PlayerExitReport> {
    if (!this.tile) return {};
    const tierMs: [number, number, number, number] = [0, 0, 0, 0];
    tierMs[this.tile.tier - 1] = Math.max(0, this.clock - rt.enteredAtMs);
    return {
      legNo: rt.legNo ?? 0,
      tierMs,
      victimKills: [...(rt.victimKills ?? [])],
      bossHits: [...(rt.bossHits ?? [])],
      ...(rt.fc ? { firstCrossing: rt.fc.step } : {}),
    };
  }

  /** A human can stand at (x, y): inside the hexagon, off every MOVE solid. */
  standable(x: number, y: number): boolean {
    return inHex(x, y) && circleIsFree(this.idx, x, y, PLAYER.RADIUS, SOLID.MOVE);
  }

  /** A stake reading for the gates (sim/stake.ts). */
  stakeOf(rt: PlayerRuntime): number {
    return stakeCentsOfRuntime(this, rt);
  }

  /** The newest runtime of `userId` (alive or not). */
  currentOf(userId: string): PlayerRuntime | undefined {
    return this.byUser.get(userId);
  }

  /** The runtime of entry `entryId` (world mode). */
  entryById(entryId: string): PlayerRuntime | undefined {
    return this.byEntry.get(entryId);
  }

  /** Did session `entryId` leave this room through a gate (a hop W committed)? Only a transit ticket admits it again. */
  leftByGate(entryId: string): boolean {
    return this.gone.has(entryId);
  }

  /** Living human runtimes, connected or not (logs, harness). */
  humansOnMap(): number {
    let n = 0;
    for (const rt of this.ordered) if (!rt.isNpc && rt.pub.alive) n++;
    return n;
  }

  /**
   * Living humans that hold one of the WORLD.CAPACITY seats (admission, D3): connected ones, plus
   * those without a client for less than WORLD.IDLE_SEAT_MS (just admitted, or a short disconnect).
   * A body idle for longer stays on the map (and its owner can rejoin it at any time) but no longer
   * blocks admission: otherwise a few throwaway accounts that join and never connect, or connect and
   * drop, would lock everyone else out of the shard for the whole cycle (security audit).
   */
  seatHolders(): number {
    const now = this.now();
    let n = 0;
    for (const rt of this.ordered) {
      if (rt.isNpc || !rt.pub.alive) continue;
      if (rt.connected || rt.idleSince < 0 || now - rt.idleSince < WORLD.IDLE_SEAT_MS) n++;
    }
    return n;
  }

  /** Loot v2: raids/open answered — the regulator's mint_mult and the room's legendary token (sim/mint.ts). */
  configureLoot(o: { mintMult?: number; legendaryToken?: string | null }): void {
    this.mint.configure(o);
  }

  /** Loot v2: valid mint targets now, without the human-distance rule (EntryRequest.targets, kept for older webs). */
  mintTargetCount(): number {
    return mintTargetCount(this);
  }

  /** The event boss runtime of this world shard, or null (none this cycle / legacy match). */
  eventBoss(): PlayerRuntime | null {
    if (!this.world || !this.eventBossSpot) return null;
    return this.npcs.groups.find((g) => g.spot === this.eventBossSpot)?.boss ?? null;
  }

  /**
   * Hex world (WP-10, HW §9.10): the cycle's event boss of W's plan stands at its spot of this tile — once, while the
   * room has none (the plan reaches the room on the assignment after its prewarm, before the cycle starts). False
   * when it cannot (no such spot, an empty reopen, already one, the map wiped).
   */
  startEventBoss(kind: BossKind): boolean {
    if (!this.world || !this.tile || this.tile.reopenEmpty || this.eventBossSpot || this.ended) return false;
    const spot = this.map.bosses.find((b) => b.kind === kind);
    if (!spot) return false;
    this.world.bossEvent = kind;
    this.eventBossSpot = spot;
    this.npcs.spawnBosses([spot]);
    if (this.npcs.brainsEnabled) this.npcs.startBrains();
    this.state.bossKind = spot.kind;
    this.state.bossZone = this.map.zones.find((z) => z.id === spot.zone)?.name ?? spot.zone;
    this.state.bossState = 1;
    return true;
  }

  /** The event boss of this shard is alive (EntryRequest.bossAlive). */
  bossAlive(): boolean {
    return this.eventBoss()?.pub.alive ?? false;
  }

  /** Spawn spots for late entries: the map's, minus those inside NPC camps (cached; NPC posts never move). */
  entrySpots(): ReadonlyArray<{ x: number; y: number; side: MapSide }> {
    this.entrySpotCache ??= spawnsClearOfNpcs(this.map.spawns, this.npcAnchors, 1);
    return this.entrySpotCache.map((q) => ({ x: q.x, y: q.y, side: q.side ?? (0 as MapSide) }));
  }

  /** Tarkov rule (map memo §6), as in setupPlayers. */
  private extractMaskOf(side: MapSide): number {
    const allMask = (1 << Math.min(8, this.map.extracts.length)) - 1;
    return extractMask(this.map, side) || allMask;
  }

  /** The palette slot used by the fewest living humans (lowest index on ties). */
  private leastUsedColor(): number {
    const used = new Array<number>(HUMAN_COLORS).fill(0);
    for (const rt of this.ordered) if (!rt.isNpc && rt.pub.alive && rt.pub.color < HUMAN_COLORS) used[rt.pub.color]!++;
    let best = 0;
    for (let c = 1; c < HUMAN_COLORS; c++) if (used[c]! < used[best]!) best = c;
    return best;
  }

  // ---------------------------------------------------------------- NPCs (npc.ts, boss.ts)

  /**
   * Boss groups, then marauder squads, after the roster: each NPC gets the next roster index
   * (vision / sound / views are all by roster index), a Player with role / maxHp (npc.ts / boss.ts
   * equip it; no free kit), no extract mask (NPCs never extract), and an NpcBrain unless brains are
   * off (rule tests drive NPC players by hand).
   */
  private setupNpcs(bosses: readonly BossSpot[], squads: readonly NpcSquadSpawn[], posts: readonly NpcPost[], brains: boolean): void {
    this.npcs.spawnBosses(bosses);
    this.npcs.spawnSquads(squads, posts);
    if (brains) this.npcs.startBrains();
  }

  /** Runtime indexes this match can hold (the vision capacity; a tile room NPC_TILE.RUNTIMES, a Steppe shard WORLD.MAX_RUNTIMES_PER_SHARD). */
  get runtimeCapacity(): number {
    return this.vision.n;
  }

  /**
   * One NPC runtime at the next roster index (spec §3.6): a Player at (x, y) with the fixed NPC
   * palette slot, a bot SelfState without extract mask; npc.ts / boss.ts equip it. Used at match
   * creation and by world respawns (NpcSystem.respawnTick). Throws at the runtime capacity
   * (indexes are never reused, D16).
   */
  addNpc(n: NpcSpawn): PlayerRuntime {
    const { i, life } = this.takeIndex();
    if (i >= this.runtimeCapacity) throw new Error(`addNpc: runtime capacity ${this.runtimeCapacity} reached`);
    const id = life ? `npc${i}.${life}` : `npc${i}`;
    const p = new Player();
    p.sessionId = id;
    p.nickname = n.nickname;
    // A fixed NPC palette slot (never a player color index; the client tints by role).
    p.color = 255;
    p.x = n.x;
    p.y = n.y;
    p.hp = PLAYER.MAX_HP;
    p.alive = true;
    const s = new SelfState();
    s.isBot = true;
    s.extractMask = 0;
    const selfKey = selfKeyOf(i);
    this.state.players.set(id, p);
    this.state.self.set(selfKey, s);
    const rt = newRuntime(id, i, selfKey, { userId: null, nickname: n.nickname }, true, p, s, undefined);
    rt.life = life;
    this.runtimes.set(id, rt);
    this.placeRuntime(i, rt);
    return rt;
  }

  // ---------------------------------------------------------------- runtime index free-list (HW §7.8)

  /**
   * Runtime indexes a tile room can still hand out: the capacity minus RUNTIME_HEADROOM minus the
   * indexes in use (free-list entries count, quarantined ones too: they come back within seconds).
   */
  runtimesLeft(): number {
    const used = this.ordered.length - this.freeIdx.length - this.reclaimableParked();
    return Math.max(0, this.vision.n - NPC_TILE.RUNTIME_HEADROOM - used);
  }

  /** Parked indexes takeIndex may take back now (past the quarantine): runtimes a new session can still get. */
  private reclaimableParked(): number {
    let n = 0;
    for (const p of this.parked.values()) if (p.at + NPC_TILE.FREE_LIST_QUARANTINE_MS <= this.clock) n++;
    return n;
  }

  /**
   * HW §7.8 (WP-8 calls it when a session leaves through a gate): its index stays parked under its entry
   * id for the rest of the cycle — never on the free-list — so a ping-pong through the gates spends no
   * index: the session's return takes it back (takeIndex).
   */
  parkHuman(rt: PlayerRuntime): void {
    if (!this.tile || rt.isNpc || !rt.entryId) return;
    this.parked.delete(rt.entryId);
    this.parked.set(rt.entryId, { i: rt.rosterIndex, at: this.clock });
  }

  /** The next runtime index: the session's parked one, a free one past its quarantine (tile rooms), else a fresh one. */
  private takeIndex(entryId?: string): { i: number; life: number } {
    const own = entryId !== undefined ? this.parked.get(entryId) : undefined;
    if (own !== undefined) {
      this.parked.delete(entryId!);
      return this.reuseIndex(own.i);
    }
    if (this.tile) {
      const k = this.freeIdx.findIndex((f) => f.at <= this.clock);
      if (k >= 0) return this.reuseIndex(this.freeIdx.splice(k, 1)[0]!.i);
      // No free index and the next fresh one would pass the live cap: the oldest parked index past its quarantine
      // comes back (its session, if it ever returns this cycle, gets a fresh index then). Parked indexes otherwise only
      // grow — every session that leaves through a gate parks one for the rest of the cycle.
      if (this.ordered.length >= this.vision.n - NPC_TILE.RUNTIME_HEADROOM) {
        for (const [entry, p] of this.parked) {
          if (p.at + NPC_TILE.FREE_LIST_QUARANTINE_MS > this.clock) break;
          this.parked.delete(entry);
          return this.reuseIndex(p.i);
        }
      }
    }
    return { i: this.ordered.length, life: 0 };
  }

  /** Index `i` gets its next life: the old runtime goes (evictIndex). */
  private reuseIndex(i: number): { i: number; life: number } {
    const life = (this.lifeOf[i] ?? 0) + 1;
    this.lifeOf[i] = life;
    this.evictIndex(i);
    return { i, life };
  }

  private placeRuntime(i: number, rt: PlayerRuntime): void {
    if (i < this.ordered.length) this.ordered[i] = rt;
    else this.ordered.push(rt);
    this.tagRefs.set(tagRefOf(rt), rt);
    this.placements++;
  }

  /** Runtimes placed so far, reused indexes included (the replay recorder announces each placement once). */
  get runtimePlacements(): number {
    return this.placements;
  }

  /**
   * The old runtime of index `i` goes for good (its life on this map ended and the quarantine passed):
   * its Player and self entry leave the state, its vision row and column, AOI ring and corpse ownership
   * are cleared, so nothing keyed by the index can reach the next runtime.
   */
  private evictIndex(i: number): void {
    const old = this.ordered[i];
    if (!old) return;
    if (old.exitReport) this.retired.push(old);
    this.state.players.delete(old.id);
    this.state.self.delete(old.selfKey);
    this.runtimes.delete(old.id);
    this.vision.forget(i);
    this.aoi.forget(i);
    this.containers.detachOwner(i);
  }

  /**
   * Once a second (tile rooms): runtimes whose life here is over give their index back, with
   * NPC_TILE.FREE_LIST_QUARANTINE_MS of quarantine — a dead NPC at once; a human after its outcome,
   * without a client, and (died) once its body vanished or was looted empty. A human gone through a gate
   * keeps its index parked for its entry (WP-8).
   */
  private recycleTick(): void {
    if (!this.tile) return;
    const at = this.clock + NPC_TILE.FREE_LIST_QUARANTINE_MS;
    for (const rt of this.ordered) {
      if (rt.pub.alive || this.releasedRt.has(rt)) continue;
      if (rt.entryId && this.parked.get(rt.entryId)?.i === rt.rosterIndex) continue;
      if (!rt.isNpc) {
        // A client still attached (the outcome screen, a spectator) keeps the index.
        if (!rt.outcome || rt.connected) continue;
        if (rt.outcome.exit === "dead" || rt.outcome.exit === "mia") {
          const body = this.containers.corpseOf(rt.rosterIndex);
          if (body && !body.emptied) continue;
        }
      }
      this.releasedRt.add(rt);
      this.freeIdx.push({ i: rt.rosterIndex, at });
    }
  }

  /**
   * HW §8.1: what a fresh T1 entry sees as its extracts — those farther than EVAC.FAR_PX from its spawn,
   * at least the farthest one; a first raid sees all. T2 (the paid one) and T3/T4 (none): every extract.
   */
  private tileExtractMask(spawn: { x: number; y: number }, first: boolean): number {
    const all = (1 << Math.min(8, this.map.extracts.length)) - 1;
    if (first || !this.tile || this.tile.tier !== 1) return all;
    let mask = 0;
    let far = -1;
    let farD = -1;
    this.map.extracts.forEach((e, i) => {
      const d = Math.hypot(e.x - spawn.x, e.y - spawn.y);
      if (d > EVAC.FAR_PX) mask |= 1 << i;
      if (d > farD) {
        farD = d;
        far = i;
      }
    });
    return mask || (far >= 0 ? 1 << far : all);
  }

  // ---------------------------------------------------------------- sleep (HW §5.5)

  /** The room sleeps: no simulation, no patches; timers tick at SERVER.SLEEP_TICK_HZ. */
  get asleep(): boolean {
    return this.sleeping;
  }

  /** An admission (or a hop's reserve, WP-8) wakes the room before anyone is placed; the clock jumps on. */
  wake(): void {
    const was = this.sleeping;
    this.sleeping = false;
    this.emptySince = -1;
    if (was) this.onWake?.();
  }

  /** Tile rooms: asleep after SERVER.SLEEP_AFTER_MS with no living human (connected or a body without a client). */
  private updateSleep(): void {
    if (!this.tile || this.ended) return;
    let humans = false;
    for (const rt of this.ordered) {
      if (!rt.isNpc && rt.pub.alive) {
        humans = true;
        break;
      }
    }
    const now = this.now();
    if (humans) {
      this.emptySince = -1;
      return;
    }
    if (this.emptySince < 0) this.emptySince = now;
    else if (now - this.emptySince >= SERVER.SLEEP_AFTER_MS) this.sleeping = true;
  }

  /**
   * Put an accepted loadout into the slots (equipment first so the bag level is known). The web
   * (raids/enter) already validated it; entries that still do not fit are logged and skipped, never invented.
   */
  private loadLoadout(rt: PlayerRuntime, snap: LoadoutSnapshot): void {
    const s = rt.self.slots;
    const equipFirst = [...snap.entries].sort((a, b) => Number(isBagKey(a.key) || a.key.startsWith("p")) - Number(isBagKey(b.key) || b.key.startsWith("p")));
    for (const e of equipFirst) {
      const d = itemDef(e.def);
      const ok = d && isSlotKey(e.key) && accepts(e.key, d) && !s.get(e.key) &&
        (!isBagKey(e.key) || bagKeys(bpLevelOf(s)).includes(e.key)) && (!d.unique || !!e.uid);
      if (!ok) {
        console.error(`[match ${this.state.matchId}] loadout ${snap.loadoutId}: skipped ${e.def} at ${e.key}`);
        continue;
      }
      const it = makeItem(e.def, { uid: e.uid, qty: e.qty, rarity: e.rarity, dur: e.dur, label: e.label, lvl: e.lvl });
      // A uid that is on the map right now (non-strict ledger anomaly) is never duplicated.
      if (d.unique && !this.ledger.register(it, "loadout")) continue;
      // Loot v2: a bound item never counts toward the stake (stake.ts).
      if (e.bound && it.uid) this.boundUids.add(it.uid);
      s.set(e.key, cloneItem(it));
    }
    fixActive(rt);
  }

  // ---------------------------------------------------------------- connections

  /**
   * A human (re)connects: their roster player is re-keyed to the client's sessionId (the same
   * Player instance; the self entry key p<rosterIndex> never changes). The input seq restarts.
   */
  attachHuman(userId: string, sessionId: string): PlayerRuntime | null {
    // World mode: only the user's current (newest) runtime, and only while it is on the map.
    const rt = this.world ? this.currentOf(userId) : this.ordered.find((r) => !r.isNpc && r.userId === userId);
    if (!rt || (this.world && !rt.pub.alive)) return null;
    if (rt.id !== sessionId) {
      this.state.players.delete(rt.id);
      this.runtimes.delete(rt.id);
      rt.pub.sessionId = sessionId;
      rt.id = sessionId;
      this.state.players.set(sessionId, rt.pub);
      this.runtimes.set(sessionId, rt);
    }
    rt.connected = true;
    rt.idleSince = -1;
    rt.lastInputAt = this.now();
    // Back within the shelter window: the raider reappears where it stood.
    if (rt.shelterUntil >= 0) this.unshelter(rt);
    rt.queue.length = 0;
    rt.pendingThrow = null;
    rt.lastQueuedSeq = -1;
    rt.triggerHeld = false;
    rt.pressPending = false;
    rt.self.lastSeq = 0;
    return rt;
  }

  /**
   * A client dropped (page reload, lost connection). The player stays on the map, idle (their search
   * closes). Out of combat (inCombat false) they are sheltered for WORLD.DISCONNECT_SHELTER_MS:
   * hidden and invulnerable until they rejoin or the window ends. In combat they stay visible and
   * vulnerable, as before: dropping the connection never saves anyone from a fight.
   */
  detach(sessionId: string): void {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    rt.connected = false;
    if (!rt.isNpc) rt.idleSince = this.now();
    rt.queue.length = 0;
    rt.pendingThrow = null;
    rt.triggerHeld = false;
    rt.pressPending = false;
    closeSearch(this, rt, "disconnect");
    if (!rt.isNpc && rt.pub.alive && !this.ended && !this.inCombat(rt)) this.shelter(rt);
  }

  /** Dealt or took damage, or fired, within the last WORLD.SHELTER_COMBAT_MS. */
  inCombat(rt: PlayerRuntime): boolean {
    return this.clock - Math.max(rt.combatAt, rt.lastShotAt) < WORLD.SHELTER_COMBAT_MS;
  }

  /** Is `rt` hidden by the disconnect shelter right now? */
  isSheltered(rt: PlayerRuntime): boolean {
    return rt.shelterUntil >= 0;
  }

  private shelter(rt: PlayerRuntime): void {
    rt.shelterUntil = this.clock + WORLD.DISCONNECT_SHELTER_MS;
    rt.vx = 0;
    rt.vy = 0;
    // The extraction channel pauses: it restarts from zero once the raider is back.
    rt.self.extractId = "";
    rt.self.extractStartedAt = 0;
  }

  private unshelter(rt: PlayerRuntime): void {
    rt.shelterUntil = -1;
  }

  /** Shelters whose window ran out: the raider reappears in place, vulnerable again (still disconnected). */
  private stepShelters(): void {
    for (const rt of this.ordered) {
      if (rt.shelterUntil < 0) continue;
      if (!rt.pub.alive) rt.shelterUntil = -1;
      else if (this.clock >= rt.shelterUntil) this.unshelter(rt);
    }
  }

  // ---------------------------------------------------------------- intents

  enqueueInput(id: string, raw: unknown): boolean {
    const rt = this.runtimes.get(id);
    if (!rt || !rt.pub.alive || this.ended || rt.transit) return false;
    const input = sanitizeInput(raw);
    if (!input || input.seq <= rt.lastQueuedSeq) return false;
    rt.lastQueuedSeq = input.seq;
    rt.queue.push(input);
    if (rt.queue.length > MAX_QUEUED_INPUTS) rt.queue.splice(0, rt.queue.length - MAX_QUEUED_INPUTS);
    rt.lastInputAt = this.now();
    return true;
  }

  /**
   * F on one specific ground item (range + line of sight as for F), never on whatever else happens
   * to be nearest (Match.interact prefers containers). Scripted test / bench humans; NPCs never loot.
   */
  pickupItem(id: string, groundId: string): boolean {
    const rt = this.actor(id);
    const g = this.ground.byId.get(groundId);
    if (!rt || !g || rt.isNpc) return false;
    const p = rt.pub;
    if ((g.schema.x - p.x) ** 2 + (g.schema.y - p.y) ** 2 > PLAYER.INTERACT_RADIUS ** 2) return false;
    if (!hasLineOfSight(this.idx, p.x, p.y, g.schema.x, g.schema.y, SOLID.MOVE)) return false;
    return pickupGround(this, rt, g);
  }

  /** Open one specific search target (loot key c<idx> / k<corpse>) if it is in reach (scripted humans). */
  openSearch(id: string, key: string): boolean {
    const rt = this.actor(id);
    return rt && !rt.isNpc ? this.containers.openKey(rt, key) : false;
  }

  /** F: the nearest untouched container wins over loose items (inventory memo §2.2). */
  interact(id: string): boolean {
    const rt = this.actor(id);
    if (!rt || rt.isNpc) return false;
    // WP-10 (HW §9.6): F at an open event object (a wreck, a terminal, the drill) starts its channel.
    if (this.resEvents.interact(rt)) return true;
    const c = this.containers.nearestOpenable(rt);
    // A locked gate nearer than any container: unlock it (or "Requires: <key>").
    if (this.objectives.interact(rt, c)) return true;
    if (c >= 0) {
      this.containers.open(rt, c);
      return true;
    }
    const g = nearestGroundItem(this, rt);
    if (!g) {
      // D11: F next to the body of your own earlier entry (skipped by nearestOpenable).
      if (this.containers.ownBodyNear(rt)) this.invErr(rt, "own_body");
      return false;
    }
    if (pickupGround(this, rt, g)) return true;
    // No room: say so, with the item, so the client can show "Bag full — no room for <name>".
    this.invErr(rt, "full", undefined, g.item.def);
    return false;
  }

  /** C2S.MARK: a party ping (comms.ts: alive, rate limit, map clamp). */
  ping(id: string, kind: unknown, x: unknown, y: unknown): true | CommsRefusal {
    return this.ended ? "dead" : requestPing(this, this.runtimes.get(id), kind, x, y);
  }

  /** C2S.EMOTE: a preset bubble over the head (comms.ts: alive, cooldown). */
  emote(id: string, e: unknown): true | CommsRefusal {
    return this.ended ? "dead" : requestEmote(this, this.runtimes.get(id), e);
  }

  reload(id: string): boolean {
    const rt = this.actor(id);
    return rt ? startReload(this, rt) : false;
  }

  switchSlot(id: string, slot: "w1" | "w2"): boolean {
    const rt = this.actor(id);
    return rt ? switchSlot(rt, slot, this) : false;
  }

  heal(id: string, kind: HealKind): boolean {
    const rt = this.actor(id);
    return rt ? startHeal(this, rt, kind) : false;
  }

  /** Throw a hand grenade now toward `angle`, `frac` 0..1 of the throw range (tests, scripted humans). */
  throwGrenade(id: string, angle: number, frac: number): LiveGrenade | ThrowRefusal {
    const rt = this.actor(id);
    return rt ? throwGrenade(this, rt, angle, frac) : "dead";
  }

  /**
   * C2S.THROW (Weapons v2) in input order: the client throws right after its input `seq` (ThrowMsg.q,
   * default: the newest input queued so far), so the throw waits until the server has applied that
   * input (applyInputs) and starts from the post-input position. Without this a throw right after a
   * predicted roll end met the server one tick behind (still rolling) and was refused. Nothing is
   * pending → thrown at once. A newer request replaces an older pending one.
   */
  requestThrow(id: string, angle: number, frac: number, seq?: number): LiveGrenade | ThrowRefusal | "queued" {
    const rt = this.actor(id);
    if (!rt || !rt.pub.alive) return "dead";
    // The client cannot wait for an input it never sent: clamp to what has arrived.
    const after = Math.min(seq !== undefined && Number.isFinite(seq) ? seq : rt.lastQueuedSeq, rt.lastQueuedSeq);
    rt.pendingThrow = { a: angle, d: frac, seq: after };
    if (this.throwDue(rt)) {
      rt.pendingThrow = null;
      return throwGrenade(this, rt, angle, frac);
    }
    return "queued";
  }

  /** No queued input comes before the pending throw any more (the queue is ordered by seq). */
  private throwDue(rt: PlayerRuntime): boolean {
    const t = rt.pendingThrow;
    return !!t && (rt.queue.length === 0 || rt.queue[0]!.seq > t.seq);
  }

  /** Run the pending throw once every input before it is applied. */
  private runPendingThrow(rt: PlayerRuntime): void {
    const t = rt.pendingThrow;
    if (!t || !this.throwDue(rt)) return;
    rt.pendingThrow = null;
    throwGrenade(this, rt, t.a, t.d);
  }

  searchClose(id: string): void {
    const rt = this.actor(id);
    if (rt) closeSearch(this, rt, "close");
  }

  /** INV_MOVE. Returns the error code (also sent as INV_ERR) or null on success. */
  invMove(id: string, msg: InvMoveMsg): InvErrCode | null {
    // HW §7.3: the inventory is frozen while the gate channel runs.
    const frozen = this.runtimes.get(id);
    if (frozen && this.gates.inventoryFrozen(frozen)) return this.invErr(frozen, "crossing", msg.key);
    // Takes from a search session live in containers.ts (one API for the room, scripted humans and tests).
    if (msg.from === "loot") return invTakeOp(this, id, msg);
    const rt = this.actor(id);
    if (!rt) return "dead";
    if (!takeOpToken(rt, this.clock)) return this.invErr(rt, "rate");
    const r = moveOwn(rt, msg);
    if (r.code) return this.invErr(rt, r.code, msg.key);
    if (r.touchedActive) cancelReload(rt);
    syncPublic(rt);
    return null;
  }

  /** INV_TAKE_ALL from the current search session (one rate token for the whole batch). */
  invTakeAll(id: string): InvErrCode | null {
    const frozen = this.runtimes.get(id);
    if (frozen && this.gates.inventoryFrozen(frozen)) return this.invErr(frozen, "crossing");
    return invTakeAllOp(this, id);
  }

  /** INV_DROP: own item → ground at the feet (FREE items just vanish). */
  invDrop(id: string, msg: InvDropMsg): InvErrCode | null {
    const rt = this.actor(id);
    if (!rt) return "dead";
    if (this.gates.inventoryFrozen(rt)) return this.invErr(rt, "crossing", msg.key);
    if (!takeOpToken(rt, this.clock)) return this.invErr(rt, "rate");
    // Bounded ground (security audit): past GROUND_DROPS_PER_USER only a drop that joins one of the
    // user's own piles is accepted (FREE items vanish and never count).
    const src = isSlotKey(msg.key) ? rt.self.slots.get(msg.key) : undefined;
    if (src && !(src.flags & ITEM_FLAG.FREE) && this.ground.dropsOf(rt) >= GROUND_DROPS_PER_USER && !findDropPile(this, rt, src, msg.qty ?? src.qty)) {
      return this.invErr(rt, "ground_full", msg.key);
    }
    const r = removeForDrop(rt, msg);
    if ("code" in r) return this.invErr(rt, r.code, msg.key);
    if (r.touchedActive) cancelReload(rt);
    if (r.item) {
      const n = Math.floor(this.rng() * 12);
      // A fungible drop joins the dropper's own pile nearby instead of becoming one more entity.
      const pile = findDropPile(this, rt, r.item, r.item.qty);
      if (pile) {
        mergeIntoPile(this, pile, r.item.qty, rt);
      } else {
        const at = dropSpot(this, rt.pub.x, rt.pub.y, n);
        spawnGroundItem(this, r.item, at.x, at.y, rt);
      }
    }
    syncPublic(rt);
    return null;
  }

  /** `item`: the ground item's def of a refused pickup (InvErrMsg.item). */
  private invErr(rt: PlayerRuntime, code: InvErrCode, key?: string, item?: string): InvErrCode {
    // A flood of INV_* past the op bucket gets one "rate" reply per second, not one per message.
    if (code === "rate") {
      if (this.clock - rt.rateErrAt < 1000) return code;
      rt.rateErrAt = this.clock;
    }
    if (rt.isNpc) return code;
    const msg: InvErrMsg = { code };
    if (key !== undefined) msg.key = key;
    if (item !== undefined) msg.item = item;
    this.emit({ type: "invErr", to: rt.rosterIndex, msg });
    return code;
  }

  private actor(id: string): PlayerRuntime | undefined {
    if (this.ended) return undefined;
    const rt = this.runtimes.get(id);
    return rt?.pub.alive && !rt.transit ? rt : undefined;
  }

  /** C2S.GATE (sim/gates.ts): start the channel of `slot`. */
  gateStart(id: string, slot: unknown, mapHash: unknown): void {
    const rt = this.actor(id);
    if (rt && typeof slot === "number" && Number.isInteger(slot)) this.gates.start(rt, slot, mapHash);
  }

  /** C2S.READY (sim/gates.ts): the client drew this room. */
  gateReady(id: string): void {
    const rt = this.runtimes.get(id);
    if (rt && !rt.isNpc) this.gates.ready(rt);
  }

  // ---------------------------------------------------------------- simulation

  step(dtMs: number): void {
    if (this.ended) return;
    const dt = Math.max(0, Math.min(MAX_STEP_MS, dtMs));
    if (this.world) {
      // D7: the clock is the map clock (wall time since the map's opening, monotonic, clamped);
      // a prewarmed room does nothing before its map opens. Physics keeps the clamped dt.
      const wall = this.now() - this.world.cycleStartsAt;
      if (wall < 0) return;
      this.state.clockMs = Math.min(this.world.durationMs, Math.max(this.clock, wall));
      if (this.sleeping) {
        this.sleepStep();
        return;
      }
    } else {
      this.state.clockMs = Math.min(this.clock + dt, MATCH.DURATION_MS);
      const phase = this.clock >= MATCH.EXTRACT_OPEN_AT_MS ? "open" : "drop";
      if (this.state.phase !== phase) this.state.phase = phase;
    }
    this.stepShelters();
    // Sample the environment once per tick; vision / sound / audience read the cached sample.
    envNow(this);

    for (const rt of this.ordered) {
      rt.prevX = rt.pub.x;
      rt.prevY = rt.pub.y;
    }
    this.npcs.update(dt);

    for (const rt of this.ordered) {
      if (!rt.pub.alive) continue;
      finishReloadIfDue(this, rt);
      finishHealIfDue(this, rt);
      this.applyInputs(rt, dt);
    }

    stepSearches(this);
    this.objectives.step();
    this.firstRaid.step();
    stepBullets(this, dt);
    stepGrenades(this);

    for (const rt of this.ordered) if (rt.pub.alive) autoPickup(this, rt);

    stepExtraction(this);
    this.gates.step();
    if (this.world && this.clock >= this.nextWorldTickAt) {
      this.nextWorldTickAt = this.clock + WORLD_TICK_MS;
      this.worldTick();
      this.recycleTick();
      this.updateSleep();
    }

    for (const rt of this.ordered) {
      rt.vx = dt > 0 ? ((rt.pub.x - rt.prevX) * 1000) / dt : 0;
      rt.vy = dt > 0 ? ((rt.pub.y - rt.prevY) * 1000) / dt : 0;
      // Lag compensation: the positions this tick's patch shows, for human bullets later on.
      if (rt.isNpc && rt.pub.alive) recordTrail(rt, this.clock);
    }
    this.disclosure.step();
    this.vision.update(this);
    this.aoi.update(this);
    deliverSounds(this);
    if (this.world) {
      this.worldEvents.step();
      this.resEvents.step();
    }
    this.updateCounters();
    for (const rt of this.ordered) syncPublic(rt);
    this.releaseHeldExits();

    // World: never ends for lack of humans; the backstop at the cycle end is the wipe (MIA), never a timeout.
    if (this.world) {
      if (this.clock >= this.world.durationMs) this.wipe();
      return;
    }
    // NPCs never keep a match alive: it ends at 30:00 or once every human left (extract / death /
    // timeout). npcOnlyUntilMs: rule tests that need an NPC-only world for a while.
    let humansAlive = false;
    for (const rt of this.ordered) {
      if (rt.pub.alive && !rt.isNpc) {
        humansAlive = true;
        break;
      }
    }
    if (this.clock >= MATCH.DURATION_MS || (!humansAlive && this.clock >= this.npcOnlyUntilMs)) this.end();
  }

  /**
   * Once a second in world mode: the room's budget — credits, the boss reserve, placement
   * (sim/mint.ts) — marauder respawns (npc.ts, every RESPAWN_CHECK_MS, spec §3.6), then ground and
   * corpse expiry (A6). The event boss's HP reset runs in NpcSystem.update.
   */
  private worldTick(): void {
    this.mint.tick();
    this.npcs.respawnTick();
    this.expireTick();
  }

  /**
   * One step of a sleeping tile room (HW §5.5), at most SERVER.SLEEP_TICK_HZ: the clock (already moved),
   * the world tick (budget credits, NPC respawn timers, expiry), the map events' timers and the wipe.
   * No NPC thinking, movement, vision, sound or patches; containers, budget slots, boss and drops keep.
   */
  private sleepStep(): void {
    const now = this.now();
    if (now - this.lastSleepTickAt < 1000 / SERVER.SLEEP_TICK_HZ) return;
    this.lastSleepTickAt = now;
    if (this.clock >= this.nextWorldTickAt) {
      this.nextWorldTickAt = this.clock + WORLD_TICK_MS;
      this.worldTick();
      this.recycleTick();
    }
    this.worldEvents.step();
    this.resEvents.step();
    if (this.world && this.clock >= this.world.durationMs) this.wipe();
  }

  /**
   * A6: player-dropped ground items older than GROUND_EXPIRE_MS and corpses older than
   * CORPSE_EXPIRE_MS vanish: their uniques → MatchEndReport.expired (loot v2: destroyed on the web,
   * reason expire); fungibles just vanish. Time-ordered queues: no scan of all items.
   */
  private expireTick(): void {
    // A room key that vanishes with its pile or body leaves the map: its room's stash reserve is freed.
    const gone = (it: ItemLike) => {
      this.objectives.onKeysGone([it]);
      this.resEvents.onExpired(it);
    };
    const ground = this.ground.expire(this, this.clock, gone);
    const corpses = this.containers.expireCorpses(this.clock, gone);
    for (const it of [...ground, ...corpses]) {
      this.ledger.resolve(it, "expired");
      this.expired.push(toPlain(it));
    }
  }

  /** HUD player counts: humans only (NPCs are not players, and their numbers must not leak). */
  private updateCounters(): void {
    let alive = 0;
    let total = 0;
    for (const rt of this.ordered) {
      if (rt.isNpc) continue;
      total++;
      if (rt.pub.alive) alive++;
    }
    if (this.state.aliveCount !== alive) this.state.aliveCount = alive;
    if (this.state.totalPlayers !== total) this.state.totalPlayers = total;
  }

  private applyInputs(rt: PlayerRuntime, dt: number): void {
    const p = rt.pub;
    const s = rt.self;
    rt.allowanceMs = Math.min(rt.allowanceMs + dt, MAX_ALLOWANCE_MS);
    while (rt.queue.length > 0 && rt.allowanceMs + 1e-6 >= INPUT_DT_MS) {
      const input = rt.queue.shift()!;
      rt.allowanceMs -= INPUT_DT_MS;
      // finishHealIfDue already ran this step, so this equals the client prediction's rule.
      const healMult = healSpeedMult(s.healUntil, this.clock);
      const terrainMult = terrainSpeedMult(terrainAt(this.map, p.x, p.y));
      // Players' rolls vault windows (the client predicts the same); NPCs never vault: their roll
      // treats windows as walls, like their nav and walk grid.
      // moveMult: the Warden's dash (boss-fight.ts; scales like terrain, walls still stop it); 1 for everyone else.
      // WP-10 (HW §9.8): a human's load slows walking and blocks rolls above LOAD.NO_ROLL_ABOVE (SelfState.load).
      const r = stepMovement(this.idx, p.x, p.y, readRoll(s), input, healMult, terrainMult * (rt.isNpc ? rt.moveMult : 1), !rt.isNpc, rt.isNpc ? 0 : s.load);
      if (r.started) {
        // A roll cancels heal and search (mobility memo); reload keeps running.
        cancelHeal(rt);
        closeSearch(this, rt, "roll");
        emitSound(this, rt, SoundKind.roll, p.x, p.y);
      }
      const moved = Math.hypot(r.x - p.x, r.y - p.y);
      if (r.rolling) {
        rt.stepAcc = 0;
        rt.stepRunAcc = 0;
      }
      if (moved > 0) rt.movedAt = this.clock;
      p.x = r.x;
      p.y = r.y;
      if (!r.rolling) footstep(this, rt, moved, input.walk === true);
      // Roll state and lastSeq in the same iteration: prediction reconciles a consistent snapshot.
      writeRoll(s, r.roll);
      const walking = input.walk === true;
      if (s.walking !== walking) s.walking = walking;
      p.aim = input.aim;
      followAim(rt, input.aim);
      // How far back this input's client drew the NPCs it aims at (its bullets meet them there).
      rt.rewindMs = rewindFor(this.clock, input.vt);
      if (input.fire && !rt.triggerHeld) {
        rt.pressPending = true;
        rt.pressAt = this.clock;
      }
      rt.triggerHeld = input.fire;
      s.lastSeq = input.seq;
      // No firing while rolling; a held auto trigger fires on the first input after the roll.
      if (!r.rolling) tryFire(this, rt);
      if (!p.alive) break;
      if (rt.pendingThrow) this.runPendingThrow(rt);
    }
  }

  /**
   * The player left the map: resolve their uniques in the ledger, build the exit report (every
   * participant; humans are also emitted for the web) and the personal outcome.
   */
  finishPlayer(
    rt: PlayerRuntime,
    exit: ExitType,
    parts: { extracted?: ItemLike[]; lost?: ItemLike[]; dropped?: ItemLike[] } = {},
  ): void {
    // WP-10 (HW §9.9): resource stacks are not items — an extract carries them out of the book (report.resources);
    // anything else (MIA, a timeout) leaves them in the room, where W destroys them with the room's end.
    const resOut = (parts.extracted ?? []).filter(isResourceItem);
    const extracted = (parts.extracted ?? []).filter((it) => !isResourceItem(it));
    const lost = (parts.lost ?? []).filter((it) => !isResourceItem(it));
    rt.dropped = parts.dropped ?? [];
    for (const it of extracted) this.ledger.resolve(it, "extract");
    for (const it of lost) this.ledger.resolve(it, "lost");
    // A room key carried off the map (extracted, or lost with its holder): a still-locked room frees its stash reserve.
    this.objectives.onKeysGone(extracted);
    this.objectives.onKeysGone(lost);
    const settle = (it: ItemLike): SettledItem => {
      const out = toSettled(it);
      if (it.def === "junk_dogtag" && it.ref) {
        // D22: the killer's userId (full tag price only for them; the web applies NON_KILLER_MULT). A tag carried in
        // through a gate names them by userId (WP-8, HW §7.6 «Жетоны»).
        const tag = this.tagOf(it.ref);
        if (tag.victim) out.victim = tag.victim;
        if (tag.by) out.by = tag.by;
      }
      return out;
    };
    const report: PlayerExitReport = {
      matchId: this.state.matchId,
      userId: rt.userId ?? "",
      exit,
      atMs: this.clock,
      kills: rt.self.kills,
      level: rt.level,
      // GS P-2: an extract's junk lines say how much of each the extractor found here (sim/found.ts).
      extracted: exit === "extract" ? markFound(rt, extracted.map(settle)) : extracted.map(settle),
      lost: lost.map(settle),
      destroyed: rt.destroyed.map(settle),
      stats: { ...rt.stats },
    };
    if (rt.entryId) {
      report.entryId = rt.entryId;
      report.enteredAtMs = rt.enteredAtMs;
      report.victims = [...rt.victims];
    }
    if (rt.touch) report.touch = true;
    // Hex world (WP-8, HW §7.5): this room's leg of the session (W sums the legs).
    if (this.tile && rt.entryId) Object.assign(report, this.legFields(rt));
    attachTelemetry(this, rt, report); // WP-13 (GS §8.3 A-11): the entry's telemetry counters
    const firstRaid = this.firstRaid.onLeave(rt, exit);
    if (firstRaid !== undefined) report.firstRaid = firstRaid;
    // Created finds: loot v2 budget mints and Worn field finds for whoever extracts them, with their
    // find record (sim/mint.ts); a first raider's crate loot only for that raider (picked up and
    // extracted by anyone else it is never created: no free rares through a throwaway guest).
    const finds = this.mint.finds(rt, extracted.filter(isTrackedUnique));
    const firstRaidFound: string[] = [];
    for (const it of extracted) {
      if (!isTrackedUnique(it)) continue;
      const origin = this.ledger.known.get(it.uid)?.origin;
      if (origin === "first_raid" && this.firstRaid.ownerOf(it.uid) === rt) firstRaidFound.push(it.uid);
    }
    if (finds.length > 0) report.finds = finds;
    if (firstRaidFound.length > 0) report.firstRaidFound = firstRaidFound;
    // Loot v2 weapon wear (extraction.ts): the weapons that fired, and those worn out to 0.
    if (exit === "extract" && rt.firedUids.size > 0) {
      const fired = extracted.filter((it) => it.uid && rt.firedUids.has(it.uid)).map((it) => it.uid);
      if (fired.length > 0) report.fired = fired;
    }
    if (rt.wornOut.length > 0) report.wornOut = [...rt.wornOut];
    if (rt.bossTrophies.size > 0) report.bossTrophies = [...rt.bossTrophies];
    if (exit === "dead" && rt.killedBy) {
      report.killedBy = rt.killedBy;
      report.killedByRole = rt.recap?.killer.role ?? 0;
    }
    if (exit === "extract" && resOut.length > 0) {
      const res = this.resEvents.takeOut(resOut);
      if (res.length > 0) report.resources = res;
    }
    if (rt.resBroken && rt.resBroken.length > 0) report.resBroken = [...rt.resBroken];
    rt.exitReport = report;
    this.exitReports.push(report);

    const sold: SoldLine[] = [];
    for (const it of extracted) {
      const d = itemDef(it.def);
      if (d?.cat !== "junk") continue;
      const unit = d.id === "junk_dogtag" ? dogTagCr(it.lvl ?? 0) : (d.value ?? 0);
      sold.push(it.label ? { def: it.def, qty: it.qty, cr: unit * it.qty, label: it.label } : { def: it.def, qty: it.qty, cr: unit * it.qty });
    }
    const msg: OutcomeMsg = {
      matchId: this.state.matchId,
      exit,
      extracted: report.extracted,
      lost: report.lost,
      dropped: rt.dropped.map(settle),
      destroyed: report.destroyed,
      kills: rt.self.kills,
      killedBy: rt.killedBy,
      atMs: this.clock,
      credits: junkCredits(extracted),
      sold,
      guest: rt.guest,
    };
    if (exit === "dead" && rt.recap) msg.recap = rt.recap;
    // WP-10: the resources carried out, by def (the raid result's own line; the report carries them by seq).
    if (exit === "extract" && report.resources?.length) {
      const by = new Map<string, number>();
      for (const r of report.resources) by.set(r.def, (by.get(r.def) ?? 0) + r.seqs.length);
      msg.resources = [...by].map(([def, qty]) => ({ def, qty }));
    }
    rt.outcome = msg;
    this.vision.clearRow(rt.rosterIndex);
    if (!rt.isNpc) {
      this.emit({ type: "outcome", to: rt.rosterIndex, msg });
      // A bullet of theirs still in flight may yet kill (death.ts updates report.kills): the web
      // report goes out once the last one is gone, so the posted kills (XP) are final.
      if (this.bullets.some((b) => b.owner === rt) || hasLiveGrenade(this, rt)) rt.exitHeld = true;
      else this.emit({ type: "exit", report });
    }
  }

  /** Emit the exit reports held for bullets in flight once those bullets are gone. */
  private releaseHeldExits(): void {
    for (const rt of this.ordered) {
      if (!rt.exitHeld || !rt.exitReport || this.bullets.some((b) => b.owner === rt) || hasLiveGrenade(this, rt)) continue;
      rt.exitHeld = false;
      this.emit({ type: "exit", report: rt.exitReport });
    }
  }

  /** Known uids that are not resolved (must be empty once the match ended). */
  ledgerGaps(): string[] {
    return [...this.ledger.known.keys()].filter((uid) => !this.ledger.resolved.has(uid));
  }

  /** Legacy roster match over (30:00 or no human left): whoever is still on the map times out. */
  private end(): void {
    this.close("timeout");
  }

  /**
   * WORLD v6 wipe (D9): every human still on the map leaves with "mia" (loot v2: everything carried is
   * destroyed on the web); the end report lists every entry and the room's budget account. The room
   * calls it at the wipe time; step() is the backstop.
   */
  wipe(): void {
    if (!this.world || this.ended) return;
    this.close("mia");
  }

  private close(exit: "timeout" | "mia"): void {
    // WP-10: an event still running at the end (a forced end) is summed up first (EXPIRED).
    this.resEvents.closeAtEnd();
    // NPCs still standing hold what they carry until the map is gone: their uniques (a carrier's budget
    // mint, a legacy allocation) are leftOnMap, never "lost"; FREE gear just vanishes.
    // (Their fungibles end in the NPC's own exit report, which is never posted.)
    const npcLeft: ItemLike[] = [];
    for (const rt of this.ordered) {
      if (!rt.pub.alive || !rt.isNpc) continue;
      for (const [k, it] of [...rt.self.slots.entries()]) {
        if (!isTrackedUnique(it)) continue;
        npcLeft.push(toPlain(it));
        rt.self.slots.delete(k);
      }
      timeoutPlayer(this, rt);
    }
    // Hex world (HW §7.6): a raider frozen in a gate is not turned MIA here — W decides by its hop (the end's inflight);
    // what it carries leaves this room's ledger as `transferred` (W moves it to B, or destroys / returns it).
    const inflight = this.gates.inflight();
    for (const rt of this.ordered) {
      if (!rt.pub.alive || !rt.transit) continue;
      for (const it of carriedItems(rt).map((c) => c.item)) this.ledger.resolve(it, "transferred");
    }
    for (const rt of this.ordered) if (rt.pub.alive && !rt.transit) timeoutPlayer(this, rt, exit);
    this.bullets = [];
    this.grenades = [];
    // Every exit report goes out before the end report (the web's end sweep relies on it).
    this.releaseHeldExits();
    this.state.phase = "ended";
    this.updateCounters();
    const leftOnMap = [...groundUniques(this), ...this.containers.leftInside(), ...npcLeft];
    for (const it of leftOnMap) this.ledger.resolve(it, "left");
    const gaps = this.ledgerGaps();
    if (gaps.length) {
      const msg = `[ledger] match ${this.state.matchId}: ${gaps.length} unresolved uids (${gaps.slice(0, 5).join(", ")})`;
      if (this.ledger.strict) throw new Error(msg);
      console.error(msg);
    }
    // Participants are humans only (v5); NPC totals ride in npcSummary. A tile room lists the runtimes whose
    // index was reused too (settlementRuntimes).
    const participants = this.settlementRuntimes().filter((rt) => !rt.isNpc && !rt.hopped && !rt.transit).map((rt) => ({
      userId: rt.userId,
      nickname: rt.nickname,
      isBot: false,
      exitType: rt.exitReport?.exit ?? (exit as ExitType),
      kills: rt.self.kills,
    }));
    const npcSummary = this.npcs.summary();
    const report: MatchEndReport = {
      matchId: this.state.matchId,
      mapId: this.map.id,
      matchSeed: this.state.mapSeed,
      startedAt: this.state.startedAt,
      endedAt: this.now(),
      participants,
      leftOnMap: leftOnMap.map(toSettled),
      minted: this.mode === "demo" ? [...this.ledger.minted] : [],
      npcSummary,
    };
    if (this.world) {
      report.cycleId = this.world.cycleId;
      report.shard = this.world.shard;
      report.entries = this.ordered.filter((rt) => !rt.isNpc && rt.entryId).map((rt) => rt.entryId);
      report.expired = this.expired.map(toSettled);
      if (this.resEvents.expired.length > 0) report.resExpired = [...this.resEvents.expired];
      if (this.mint.enabled) report.mint = this.mint.summary();
      if (inflight.length > 0) report.inflight = inflight;
    }
    this.report = report;
    this.emit({
      type: "ended",
      report,
      summary: {
        matchId: report.matchId,
        participants: participants.map(({ nickname, isBot, exitType, kills }) => ({ nickname, isBot, exitType, kills })),
        npcSummary,
      },
    });
  }
}

/** Fresh server-side bookkeeping of one participant (roster human or NPC). */
function newRuntime(
  id: string,
  rosterIndex: number,
  selfKey: string,
  entry: Pick<RosterEntry, "userId" | "nickname">,
  npc: boolean,
  p: Player,
  s: SelfState,
  snap: LoadoutSnapshot | undefined,
): PlayerRuntime {
  return {
    id,
    rosterIndex,
    selfKey,
    userId: npc ? null : entry.userId,
    nickname: entry.nickname,
    isNpc: npc,
    isBot: npc,
    dormant: false,
    viewCap: NPC.VIEW_RANGE_CAP,
    connected: false,
    idleSince: -1,
    rateErrAt: -Infinity,
    loadoutId: snap?.loadoutId ?? "",
    level: snap?.level ?? 0,
    pub: p,
    self: s,
    queue: [],
    lastQueuedSeq: -1,
    allowanceMs: 0,
    triggerHeld: false,
    pressPending: false,
    pressAt: 0,
    nextFireAt: 0,
    lastShotAt: -Infinity,
    nextThrowAt: 0,
    pendingThrow: null,
    movedAt: 0,
    prevX: p.x,
    prevY: p.y,
    vx: 0,
    vy: 0,
    trail: null,
    rewindMs: 0,
    stepAcc: 0,
    stepRunAcc: 0,
    viewAim: p.aim,
    viewAimSrc: p.aim,
    exitHeld: false,
    lastHitBy: null,
    lastHitAt: -Infinity,
    combatAt: -Infinity,
    shelterUntil: -1,
    reloadKey: "",
    nextExtractSoundAt: 0,
    nextSearchSoundAt: 0,
    search: null,
    opsBucket: { tokens: 20, at: 0 },
    destroyed: [],
    dropped: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0, npcKills: 0, guardKills: 0 },
    killedBy: "",
    exitReport: null,
    outcome: null,
    entryId: "",
    enteredAtMs: 0,
    guest: false,
    victims: [],
    killerUserId: null,
    firedUids: new Set(),
    wornOut: [],
    exitSettled: false,
    partyId: "",
    dropId: "",
    firstRaid: false,
    touch: false,
    moveMult: 1,
    bossTrophies: new Set(),
    bossDamagers: null,
    hits: null,
    recap: null,
  };
}

function loadoutMap(l: MatchOptions["loadouts"]): LoadoutMap {
  if (!l) return new Map();
  if (Array.isArray(l)) return new Map((l as readonly LoadoutSnapshot[]).map((s) => [s.userId, s]));
  return l as LoadoutMap;
}

/**
 * Spawn spot per human (NPC MODEL v5 §1.2), side-aware (map memo §6): farthest-point sampling over
 * the side spawns. The first spot is random; each next one maximizes its minimum distance to the
 * spots already taken, picked at random among the candidates within 10% of the best, on a side that
 * holds fewer than humanSideCap(n) = ceil(n/4) + 1 humans so far (so humans spread over N/E/S/W).
 * SPAWN_RULES.HUMAN_MIN_SEP_PX (3000 px) then holds for n ≤ 16 on the Steppe. More humans than
 * spots: the extra ones reuse spots in the same order. Spots without a side (hand-made test maps)
 * all count as one side.
 */
export function assignSpawns<T extends { x: number; y: number; side?: MapSide }>(rng: Rng, spots: readonly T[], n: number): T[] {
  if (spots.length === 0 || n <= 0) return [];
  const count = Math.min(n, spots.length);
  // A few random restarts; keep the layout whose closest pair is farthest apart.
  let best: number[] = [];
  let bestScore = -Infinity;
  for (let attempt = 0; attempt < SPAWN_ATTEMPTS; attempt++) {
    const taken = sampleSpawns(rng, spots, n, count);
    let worst = Infinity;
    for (let a = 0; a < taken.length; a++) {
      for (let b = a + 1; b < taken.length; b++) worst = Math.min(worst, Math.hypot(spots[taken[a]!]!.x - spots[taken[b]!]!.x, spots[taken[a]!]!.y - spots[taken[b]!]!.y));
    }
    if (worst > bestScore) {
      bestScore = worst;
      best = taken;
    }
    if (count <= 1) break;
  }
  return Array.from({ length: n }, (_, k) => spots[best[k % best.length]!]!);
}

/** An NPC anchor a human must not spawn next to: a post / BossSpot / guard post and its leash. */
export interface NpcAnchor {
  x: number;
  y: number;
  leash: number;
}

/**
 * Spawn spots clear of the NPCs that spawned (v5 review: a Commander guard post stood 1882 px from a
 * side spawn, and nobody may spawn into a camp: the peace window does not cover a human standing in
 * a post). Preferred: every spot NPC.SPAWN_CLEAR_PX from every anchor (the Steppe generator already
 * keeps marauder posts that far; this adds the boss groups). Too few of those (small test maps):
 * spots outside every anchor's leash + NPC.PEACE_CLOSE_PX. Still too few: every spot.
 */
export function spawnsClearOfNpcs<T extends { x: number; y: number }>(spots: readonly T[], anchors: readonly NpcAnchor[], n: number): readonly T[] {
  if (anchors.length === 0) return spots;
  const need = Math.min(n, spots.length);
  const far = spots.filter((s) => anchors.every((q) => Math.hypot(q.x - s.x, q.y - s.y) >= NPC.SPAWN_CLEAR_PX));
  if (far.length >= need) return far;
  const outside = spots.filter((s) => anchors.every((q) => Math.hypot(q.x - s.x, q.y - s.y) >= q.leash + NPC.PEACE_CLOSE_PX));
  return outside.length >= need ? outside : spots;
}

/** Anchors of the NPCs that spawned: BossSpots and their used guard posts, marauder posts (with leash). */
function npcAnchorsOf(bosses: readonly BossSpot[], squads: readonly NpcSquadSpawn[], posts: readonly NpcPost[]): NpcAnchor[] {
  const out: NpcAnchor[] = [];
  for (const b of bosses) {
    out.push({ x: b.x, y: b.y, leash: BOSS_AI.LEASH_BOSS_PX });
    for (const g of b.guards.slice(0, BOSSES[b.kind].guards.length)) out.push({ x: g.x, y: g.y, leash: BOSS_AI.LEASH_GUARD_PX });
  }
  const byId = new Map(posts.map((p) => [p.id, p]));
  for (const sq of squads) {
    const p = byId.get(sq.postId);
    if (p && sq.members > 0) out.push({ x: p.x, y: p.y, leash: npcLeashPx(p) });
  }
  return out;
}

/** Farthest-point restarts of assignSpawns. */
const SPAWN_ATTEMPTS = 6;

/** One farthest-point sampling pass (assignSpawns): spot indexes in pick order. */
function sampleSpawns<T extends { x: number; y: number; side?: MapSide }>(rng: Rng, spots: readonly T[], n: number, count: number): number[] {
  const dist = (a: T, b: T) => Math.hypot(a.x - b.x, a.y - b.y);
  const sideOf = (i: number) => spots[i]!.side ?? 0;
  const sides = new Set(spots.map((_, i) => sideOf(i))).size;
  const cap = sides > 1 ? humanSideCap(n) : Infinity;
  const taken: number[] = [];
  const used = new Uint8Array(spots.length);
  const near = new Float64Array(spots.length).fill(Infinity);
  const perSide = new Map<number, number>();
  const take = (i: number) => {
    taken.push(i);
    used[i] = 1;
    perSide.set(sideOf(i), (perSide.get(sideOf(i)) ?? 0) + 1);
    for (let j = 0; j < spots.length; j++) near[j] = Math.min(near[j]!, dist(spots[i]!, spots[j]!));
  };
  take(Math.floor(rng() * spots.length));
  while (taken.length < count) {
    const cands: number[] = [];
    // Pass 0 honours the side cap; pass 1 only runs when the capped sides ran out of spots.
    for (let pass = 0; pass < 2 && cands.length === 0; pass++) {
      const ok = (i: number) => !used[i] && (pass === 1 || (perSide.get(sideOf(i)) ?? 0) < cap);
      let top = -Infinity;
      for (let i = 0; i < spots.length; i++) if (ok(i)) top = Math.max(top, near[i]!);
      for (let i = 0; i < spots.length; i++) if (ok(i) && near[i]! >= top * 0.9) cands.push(i);
    }
    take(cands[Math.floor(rng() * cands.length)]!);
  }
  return taken;
}

export function shuffle<T>(rng: Rng, arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  return arr;
}


// ---------------------------------------------------------------- hex world helpers (WP-7)

/** NPCs alive at once on a tile of `tier` outside events: NPC_TILE npcCap − eventReserve (HW §6.5). */
export function npcStartCap(tier: TileTier): number {
  const t = NPC_TILE.TIERS[tier];
  return t.npcCap - t.eventReserve;
}

/** The rolled squads within `cap` NPCs, in roll order (the last squad that does not fit is trimmed). */
export function capSquads(squads: readonly NpcSquadSpawn[], cap: number): NpcSquadSpawn[] {
  const out: NpcSquadSpawn[] = [];
  let left = Math.max(0, cap);
  for (const q of squads) {
    if (left <= 0) break;
    const members = Math.min(q.members, left);
    out.push(members === q.members ? q : { ...q, members });
    left -= members;
  }
  return out;
}

/** The cosmetic skin id of a Player.skin code (pass.ts SKIN_CODES), for the TransitSnapshot. */
function skinIdOf(code: number): string {
  for (const [id, c] of Object.entries(SKIN_CODES)) if (c === code) return id;
  return "";
}
