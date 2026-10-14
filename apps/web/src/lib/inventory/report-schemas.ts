import { z } from "zod";
import {
  BOSS_KINDS,
  BUDGET,
  INTEGRITY,
  LOOT_V2,
  type ExitTelemetry,
  MAP_IDS,
  QUEST_STEPS,
  SITE_KINDS,
  TILE,
  WORLD,
  worldTileMeta,
  type SiteKind,
  type BossKind,
  type EntryRequest,
  type GameServerBoot,
  type MapId,
  type MatchEndReport,
  type PlayerExitReport,
  type SettledItem,
  type ShardOpenRequest,
  type WorldEventReport,
} from "@extract/shared";

/**
 * Zod mirrors of the shared game-server → web payloads (types.ts). The bodies are HMAC-signed,
 * so these guard against version skew and bugs, not attackers: bounds are generous but finite.
 */

const uuid = z.string().uuid();
/**
 * A map id: the Steppe (MAP_IDS), or a hex tile "hex/<layout>/<q>/<r>" that the shipped world meta has
 * (worldTileMeta, HW §5.4: the web never generates maps).
 */
const mapId = z.union([
  z.enum(MAP_IDS as unknown as [MapId, ...MapId[]]),
  z.string().max(32).regex(new RegExp(TILE.MAP_ID_RE)).refine((id) => worldTileMeta(id) !== null, { message: "unknown hex tile" }),
]) as unknown as z.ZodType<MapId>;
const exitType = z.enum(["extract", "dead", "timeout", "mia"]);
const bossKind = z.enum(BOSS_KINDS as unknown as [BossKind, ...BossKind[]]);
const npcCount = z.number().int().min(0).max(1000);
const npcCounts = z.object({ boss: npcCount, guard: npcCount, marauder: npcCount });

export const settledItemSchema = z.object({
  uid: z.string().max(64),
  def: z.string().min(1).max(32),
  qty: z.number().int().min(1).max(10_000),
  rarity: z.number().int().min(0).max(3),
  dur: z.number().finite().min(0).max(10_000),
  label: z.string().max(64).optional(),
  lvl: z.number().int().min(0).max(1000).optional(),
  victim: z.string().max(64).optional(),
  /** WORLD v6 (D22): dog tag killer userId. */
  by: z.string().max(64).optional(),
  /** GS P-2: units of a fungible extract line the extractor found this session (≤ qty; absent = older server). */
  foundQty: z.number().int().min(0).max(10_000).optional(),
}).refine((s) => s.foundQty === undefined || s.foundQty <= s.qty, { message: "foundQty above qty" }) satisfies z.ZodType<SettledItem>;

export const gameServerBootSchema = z.object({
  serverId: z.string().min(1).max(64),
  instanceId: z.string().min(1).max(64),
  bootedAt: z.number().finite().min(0),
}) satisfies z.ZodType<GameServerBoot>;

const statsSchema = z.object({
  shotsFired: z.number().int().min(0).default(0),
  dmgDealt: z.number().finite().min(0).default(0),
  containersSearched: z.number().int().min(0).default(0),
  corpsesSearched: z.number().int().min(0).default(0),
  bossKills: z.number().int().min(0).default(0),
  /** v5: marauders + guards killed (optional for older servers). */
  npcKills: z.number().int().min(0).max(1000).optional(),
  guardKills: z.number().int().min(0).max(1000).optional(),
  /** WORLD v6: containers searched inside an active hot zone (× HOT_ZONE_XP_MULT; optional for older servers). */
  hotContainers: z.number().int().min(0).max(1000).optional(),
  /** Objectives (rooms unlocked, safes cracked, caches opened; optional for older servers). */
  objectives: z.number().int().min(0).max(1000).optional(),
});

/**
 * WP-13 (GS §8.3 A-11): the exit's telemetry counters, clamped. Invalid telemetry is dropped (`catch`),
 * never the exit: the counters are evidence for a human, not part of the settlement.
 */
const count = (max: number) => z.number().int().min(0).max(max);
export const exitTelemetrySchema = z
  .object({
    v: z.literal(1),
    inputs: count(10_000_000),
    msgs: count(10_000_000),
    inputSigmaMs: z.number().finite().min(0).max(3_600_000),
    inputSpanMs: count(2 * WORLD.MAP_MS),
    presses: count(10_000_000).optional(),
    pressSigmaMs: z.number().finite().min(0).max(3_600_000).optional(),
    pressSpanMs: count(2 * WORLD.MAP_MS).optional(),
    aimDistinct: count(INTEGRITY.TELEMETRY.AIM_BUCKETS),
    reactions: count(1_000_000),
    reactionMedianMs: z.number().finite().min(0).max(3_600_000),
    acc: z
      .array(z.object({ w: z.string().min(1).max(32), shots: count(1_000_000), hits: z.tuple([count(1_000_000), count(1_000_000), count(1_000_000)]) }).strict())
      .max(INTEGRITY.TELEMETRY.WEAPONS_MAX),
    activeMs: count(2 * WORLD.MAP_MS),
    dcAfterHit: count(10_000),
    route: z.array(count(0x7fffffff)).max(INTEGRITY.TELEMETRY.ROUTE_MAX),
  })
  .strict() satisfies z.ZodType<ExitTelemetry>;

export const playerExitReportSchema = z.object({
  matchId: uuid,
  /** Registered users and guests both have uuid ids; NPCs are never reported. */
  userId: uuid,
  exit: exitType,
  atMs: z.number().finite().min(0),
  kills: z.number().int().min(0).max(1000),
  level: z.number().int().min(0).max(1000),
  extracted: z.array(settledItemSchema).max(64),
  lost: z.array(settledItemSchema).max(64),
  destroyed: z.array(settledItemSchema).max(64),
  stats: statsSchema.default({}),
  /** WORLD v6: this entry (world matches always set it; absent = a legacy roster match). */
  entryId: uuid.optional(),
  /** WORLD v6: cycle clock at admission. */
  enteredAtMs: z.number().finite().min(0).max(WORLD.MAP_MS).optional(),
  /** WORLD v6: userIds of the humans this entry killed (guests included; the web filters). */
  victims: z.array(z.string().max(64)).max(256).optional(),
  /** @deprecated pre-v2 servers: the lost pool's unplaced entry items (loot v2: ignored). */
  unplaced: z.array(settledItemSchema).max(64).optional(),
  /** Alpha Pass: the entry joined on touch controls (the "phone" tester task). */
  touch: z.boolean().optional(),
  /** Boss fights: bosses this entry killed or helped kill (party) → bossTrophyId titles at settlement. */
  bossTrophies: z.array(bossKind).max(BOSS_KINDS.length).optional(),
  /** Death recap: who killed this entry (nickname / NPC role display key) and their NPC_ROLE. */
  killedBy: z.string().max(64).optional(),
  killedByRole: z.number().int().min(0).max(3).optional(),
  /** @deprecated pre-v2 servers (ALPHA LOOT): extracted uids the server minted; created BOUND (unbudgeted). */
  alphaFound: z.array(uuid).max(LOOT_V2.MAX_PER_EXIT).optional(),
  /** Loot v2: the extracted uniques the game created this match, with their find record (applyExit creates their rows). */
  finds: z
    .array(
      z.object({
        uid: uuid,
        src: z.enum(["mint", "field"]),
        cls: z.enum(["tradable", "worn"]),
        tier: z.number().int().min(1).max(4),
        by: z.string().max(64),
        entry: uuid.optional(),
        atMs: z.number().finite().min(0),
      }),
    )
    .max(LOOT_V2.MAX_PER_EXIT)
    .optional(),
  /** Loot v2 weapon wear: extracted weapons that fired (their dur already carries the wear). */
  fired: z.array(uuid).max(64).optional(),
  /** Loot v2: uids in `destroyed` that wore out (item_events reason wear_zero). */
  wornOut: z.array(uuid).max(64).optional(),
  /** First raid: extracted uids minted for this entry's personal crates (created bound: the gun, the backpack). */
  firstRaidFound: z.array(uuid).max(LOOT_V2.MAX_PER_EXIT).optional(),
  /** First raid: the quest step the entry left on (QUEST_STEPS index; FTUE funnel, kept in raid_exits.report). */
  firstRaid: z.number().int().min(0).max(QUEST_STEPS.length - 1).optional(),
  /** WP-13: A-11 counters (sim/telemetry.ts) → raid_exits.telemetry; dropped when malformed. */
  telemetry: exitTelemetrySchema.optional().catch(undefined),
}) as unknown as z.ZodType<PlayerExitReport>;

export const matchEndReportSchema = z.object({
  matchId: uuid,
  mapId,
  matchSeed: z.number().int().min(0).max(0xffffffff),
  startedAt: z.number().finite(),
  endedAt: z.number().finite(),
  /** v5: humans only (WORLD v6: one row per entry). Pre-v5 servers may still list bots: applyEnd drops them. */
  participants: z
    .array(
      z.object({
        userId: z.string().max(64).nullable(),
        nickname: z.string().max(64),
        /** v5: always false (humans only); absent = false. */
        isBot: z.boolean().default(false),
        exitType,
        kills: z.number().int().min(0),
      }),
    )
    .max(2048),
  leftOnMap: z.array(settledItemSchema).max(8192),
  minted: z.array(settledItemSchema).max(8192).default([]),
  npcSummary: z
    .object({
      spawned: npcCounts,
      killedByHumans: npcCounts,
    })
    .optional(),
  /** @deprecated pre-v5 servers only (player-bots); parsed for one release, never produced by v5. */
  botLost: z.array(settledItemSchema).max(8192).optional(),
  /** @deprecated pre-v5 servers only; see botLost. */
  botDestroyed: z.array(settledItemSchema).max(8192).optional(),
  /** WORLD v6: the shard's cycle and index. */
  cycleId: z.number().int().min(0).optional(),
  shard: z.number().int().min(0).max(64).optional(),
  /** WORLD v6: every materialized entryId (unlisted active entries are voided). */
  entries: z.array(uuid).max(4096).optional(),
  /** WORLD v6 (A6): expired corpse / ground uniques (loot v2: destroyed, reason expire). */
  expired: z.array(settledItemSchema).max(8192).optional(),
  /** @deprecated pre-v2 servers: expired NPC-corpse pool items (loot v2: destroyed like `expired`). */
  expiredToPool: z.array(settledItemSchema).max(8192).optional(),
  /** Loot v2: the room's tradable budget account (nightly mint_conservation). */
  mint: z
    .object({
      budget: z.number().finite().min(0).max(1000),
      spent: z.number().int().min(0).max(1000),
      minted: z.number().int().min(0).max(BUDGET.HARD_CAP_PER_ROOM),
      legendary: z.number().int().min(0).max(BUDGET.LEGENDARY_PER_T4_ROOM),
      overflow: z.boolean().optional(),
    })
    .optional(),
}) as unknown as z.ZodType<MatchEndReport>;

// ---------------------------------------------------------------- WORLD v6 (strict: unknown keys are refused)

const worldBossRef = z.object({ kind: bossKind, zone: z.string().min(1).max(64) }).strict();
const wallMs = z.number().int().min(0).max(8.64e15);
const serverIdSchema = z.string().min(1).max(64);

export const shardOpenRequestSchema = z
  .object({
    matchId: uuid,
    cycleId: z.number().int().min(0).max(0x7fffffff),
    shard: z.number().int().min(0).max(64),
    roomId: z.string().min(1).max(64),
    mode: z.enum(["live", "demo"]),
    mapId,
    matchSeed: z.number().int().min(0).max(0xffffffff),
    startsAt: wallMs,
    entryClosesAt: wallMs,
    endsAt: wallMs,
    boss: worldBossRef.nullable(),
    nextBoss: worldBossRef.nullable(),
    serverId: serverIdSchema,
    instanceId: serverIdSchema,
    /** Hex world (WP-7): the tile part of a tile room (absent for a Steppe shard). */
    tile: z
      .object({
        worldId: z.string().regex(/^[a-z0-9]{1,16}$/),
        tileKey: z.string().regex(/^-?\d{1,2},-?\d{1,2}$/),
        tileCycle: z.number().int().min(0).max(0x7fffffff),
        layoutId: z.string().regex(/^[a-z0-9]{2,8}$/),
        mapHash: z.string().regex(/^[0-9a-f]{8}$/),
        siteKind: z.enum(SITE_KINDS as unknown as [SiteKind, ...SiteKind[]]),
        reopen: z.number().int().min(0).max(100),
        reopenEmpty: z.boolean(),
        protocolV: z.number().int().min(1).max(0xffff),
        hostPath: z.string().regex(/^(\/h\d{1,2}b?)?$/),
      })
      .strict()
      .optional(),
  })
  .strict() satisfies z.ZodType<ShardOpenRequest>;

export const entryRequestSchema = z
  .object({
    matchId: uuid,
    entryId: uuid,
    /** Registered users and guests both have uuid ids. */
    userId: uuid,
    /** "" = free kit. */
    loadoutId: z.union([z.literal(""), uuid]),
    atMs: z.number().finite().min(0).max(WORLD.MAP_MS),
    targets: z.number().int().min(0).max(100_000),
    bossAlive: z.boolean(),
    /** Hex world (WP-7): the ticket's party. */
    partyId: uuid.optional(),
  })
  .strict() satisfies z.ZodType<EntryRequest>;

export const worldEventReportSchema = z
  .object({
    matchId: uuid,
    cycleId: z.number().int().min(0).max(0x7fffffff),
    kind: z.literal("boss_killed"),
    boss: bossKind,
    by: z.string().max(64),
    byUserId: uuid.optional(),
    atMs: z.number().finite().min(0).max(WORLD.MAP_MS),
  })
  .strict() satisfies z.ZodType<WorldEventReport>;
