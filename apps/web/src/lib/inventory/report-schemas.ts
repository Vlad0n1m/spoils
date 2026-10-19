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
  type HopAbortRequest,
  type HopArriveRequest,
  type HopCorruptRequest,
  type HopCommitRequest,
  type HopReserveRequest,
  type TransitSnapshot,
  HOP,
  PARTY,
  RES_ACQ,
  TILE_KEY_REF_RE,
  TRANSIT_FIRED_MAX,
  type EventSummaryRequest,
  type ResAcq,
  type ResStateReport,
  type ResourceMintRequest,
} from "@extract/shared";

/** Seqs one stack may carry (a stack is ≤ RES_EVENTS stack units; the snapshot and the exit merge by provenance). */
const RES_STACK_SEQS_MAX = 500;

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

// ---------------------------------------------------------------- WP-10: resources (HW §9.8–§9.9)

/** A resource stack: units of one event by seq with their provenance (ResStack; strict). */
export const resStackSchema = z
  .object({
    ev: uuid,
    seqs: z.array(z.number().int().min(1).max(10_000)).min(1).max(RES_STACK_SEQS_MAX),
    def: z.string().regex(/^res_[a-z]{2,16}$/),
    mu: uuid,
    mg: uuid.nullable(),
    acq: z.array(z.enum(RES_ACQ as unknown as [ResAcq, ...ResAcq[]])).min(1).max(64),
    ground: z.boolean().optional(),
    tk: uuid.optional(),
    tv: uuid.optional(),
    tg: uuid.nullable().optional(),
    kid: uuid.optional(),
  })
  .strict();
const resSeqsSchema = z.object({ ev: uuid, seqs: z.array(z.number().int().min(1).max(10_000)).min(1).max(RES_STACK_SEQS_MAX) }).strict();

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
  // ---- WP-8 (HW §7.5): this leg's kills with the victims' sessions, the leg, its tier times and boss hits; First crossing.
  victimKills: z.array(z.lazy(() => legKillSchema)).max(256).optional(),
  legNo: z.number().int().min(0).max(1000).optional(),
  tierMs: z.lazy(() => tierMsSchema).optional(),
  bossHits: z.array(z.lazy(() => legBossHitSchema)).max(64).optional(),
  firstCrossing: z.number().int().min(0).max(3).optional(),
  // ---- WP-10 (HW §9.9): resource stacks carried out (extract) and the units that broke (death).
  resources: z.array(resStackSchema).max(64).optional(),
  resBroken: z.array(resSeqsSchema).max(64).optional(),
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
  /** WP-8 (HW §7.6): sessions frozen in a gate at the end, with the MIA report of their leg. */
  inflight: z
    .array(
      z.object({
        hopId: uuid,
        entryId: uuid,
        userId: uuid,
        legNo: z.number().int().min(0).max(1000),
        commitUnreachableMs: z.number().finite().min(0).max(8.64e7),
        report: z.lazy(() => playerExitReportSchema),
      }),
    )
    .max(256)
    .optional(),
  /** WP-10 (HW §9.9): resource units that expired on the ground or with a body (destroyed `expire`; the rest `mia`). */
  resExpired: z.array(resSeqsSchema).max(2048).optional(),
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

// ---------------------------------------------------------------- WP-10: resource events, host → W (HW §9; strict)

export const resourceMintRequestSchema = z
  .object({
    eventId: uuid,
    matchId: uuid,
    atMs: z.number().finite().min(0).max(8.64e7),
    units: z
      .array(z.object({ seq: z.number().int().min(1).max(10_000), userId: uuid, entryId: uuid, guildId: uuid.nullable() }).strict())
      .min(1)
      .max(1_000),
  })
  .strict() satisfies z.ZodType<ResourceMintRequest>;

const sideKeySchema = z.string().min(1).max(80);
export const eventSummaryRequestSchema = z
  .object({
    eventId: uuid,
    matchId: uuid,
    end: z.enum(["DEPLETED", "EXPIRED"]),
    startedAtMs: z.number().finite().min(0).max(8.64e7),
    endedAtMs: z.number().finite().min(0).max(8.64e7),
    minted: z.number().int().min(0).max(10_000),
    sides: z
      .array(
        z
          .object({
            side: sideKeySchema,
            guildId: uuid.nullable(),
            units: z.number().int().min(0).max(10_000),
            holders: z.array(uuid).max(256),
            quotaAtMs: z.number().finite().min(0).max(8.64e7).nullable(),
            firstUnitAtMs: z.number().finite().min(0).max(8.64e7).nullable(),
            lastInZoneAtMs: z.number().finite().min(0).max(8.64e7).nullable(),
          })
          .strict(),
      )
      .max(512),
    hits: z
      .array(z.object({ from: sideKeySchema.nullable(), to: sideKeySchema.nullable(), dmg: z.number().finite().min(0).max(1e9), fromCanContest: z.boolean() }).strict())
      .max(4_096),
    pairs: z
      .array(
        z
          .object({
            a: sideKeySchema,
            b: sideKeySchema,
            togetherMs: z.number().finite().min(0).max(8.64e7),
            dmgBetween: z.number().finite().min(0).max(1e9),
            firstHitAtMs: z.number().finite().min(0).max(8.64e7).nullable(),
            lastHitAtMs: z.number().finite().min(0).max(8.64e7).nullable(),
            deathsBetween: z.number().int().min(0).max(10_000),
            mixedSquadHeld: z.boolean(),
          })
          .strict(),
      )
      .max(4_096),
    rounds: z
      .array(
        z
          .object({
            n: z.number().int().min(0).max(100_000),
            atMs: z.number().finite().min(0).max(8.64e7),
            ctl: z.number().int().min(0).max(3),
            side: sideKeySchema.nullable(),
            granted: z.number().int().min(0).max(10_000),
            holders: z
              .array(
                z
                  .object({
                    u: uuid,
                    side: sideKeySchema,
                    presenceMs: z.number().finite().min(0).max(8.64e7),
                    shots: z.number().int().min(0).max(100_000),
                    movedPx: z.number().finite().min(0).max(1e7),
                  })
                  .strict(),
              )
              .max(256),
          })
          .strict(),
      )
      .max(1_000),
    bossDmg: z.array(z.object({ u: uuid, side: sideKeySchema, bps: z.number().int().min(0).max(10_000) }).strict()).max(256).optional(),
  })
  .strict() satisfies z.ZodType<EventSummaryRequest>;

export const resStateReportSchema = z
  .object({ kind: z.literal("res_state"), eventId: uuid, matchId: uuid, state: z.enum(["skipped", "active"]) })
  .strict() satisfies z.ZodType<ResStateReport>;

// ---------------------------------------------------------------- WP-8: the hop (HW §7.6; strict)

const tier = z.number().int().min(1).max(4);
const roomMs = z.number().finite().min(0).max(8.64e7);
const legKillSchema = z
  .object({
    victimUserId: z.string().max(64),
    victimEntryId: uuid.optional(),
    atMs: roomMs,
    tier,
    victimStakeCents: z.number().finite().min(0).max(1e9),
    victimOnMapMs: roomMs,
    victimDmgDealt: z.number().finite().min(0).max(1e9),
  })
  .strict();
const tierMsSchema = z.tuple([roomMs, roomMs, roomMs, roomMs]);
const legBossHitSchema = z.object({ bossId: z.string().min(1).max(120), kind: bossKind.optional(), tier, dmgBps: z.number().int().min(0).max(10_000) }).strict();
const legSchema = z
  .object({
    legNo: z.number().int().min(0).max(1000),
    matchId: uuid,
    tileKey: z.string().max(8),
    tier,
    enteredAtMs: roomMs,
    leftAtMs: roomMs,
    stats: statsSchema,
    tierMs: tierMsSchema,
    victims: z.array(z.string().max(64)).max(256),
    kills: z.array(legKillSchema).max(256),
    bossHits: z.array(legBossHitSchema).max(64),
    bossTrophies: z.array(bossKind).max(BOSS_KINDS.length).optional(),
    telemetry: exitTelemetrySchema.optional().catch(undefined),
  })
  .strict();
const transitItemSchema = z
  .object({
    key: z.string().min(1).max(8),
    uid: z.string().max(64).optional(),
    def: z.string().min(1).max(32),
    qty: z.number().int().min(1).max(10_000),
    rarity: z.number().int().min(0).max(3),
    dur: z.number().finite().min(0).max(10_000),
    maxDur: z.number().finite().min(0).max(10_000).optional(),
    mag: z.number().int().min(0).max(1000).optional(),
    flags: z.number().int().min(0).max(0xffff).optional(),
    label: z.string().max(64).optional(),
    lvl: z.number().int().min(0).max(1000).optional(),
    victim: z.string().max(64).optional(),
    by: z.string().max(64).optional(),
    bound: z.boolean().optional(),
    origin: z.enum(["loadout", "mint", "alpha", "first_raid", "store"]),
    src: z.enum(["mint", "field"]).optional(),
    mintClass: z.enum(["tradable", "worn"]).optional(),
    foundBy: z.string().max(64).optional(),
    foundEntryId: uuid.optional(),
    foundTier: tier.optional(),
    foundAtMs: roomMs.optional(),
    foundQty: z.number().int().min(0).max(10_000).optional(),
    // A tile key's `<tileKey>@<tileCycle>#<lockId>` (plan WP-8 «От WP-7»): W keeps it as is, B's lock checks it.
    ref: z.string().max(32).regex(TILE_KEY_REF_RE).optional(),
  })
  .strict()
  .refine((i) => i.foundQty === undefined || i.foundQty <= i.qty, { message: "foundQty above qty" });
// WP-10 (HW §9.9): a resource stack rides the snapshot as the exit report carries it (ResStack: ev, seqs, def, mu, mg, acq…).
const transitResSchema = resStackSchema;
export const transitSnapshotSchema = z
  .object({
    v: z.literal(HOP.SNAPSHOT_V),
    hopId: uuid,
    entryId: uuid,
    legNo: z.number().int().min(0).max(1000),
    userId: uuid,
    nickname: z.string().min(1).max(64),
    guildId: uuid.nullable(),
    guild: z.string().max(16).optional(),
    side: z.string().max(64).optional(),
    level: z.number().int().min(0).max(1000),
    guest: z.boolean(),
    loadoutId: z.string().max(64),
    partyId: uuid.optional(),
    dropId: uuid.optional(),
    skin: z.string().max(40).optional(),
    touch: z.boolean().optional(),
    fromTile: z.string().max(8),
    fromSlot: z.number().int().min(0).max(5),
    sessionMs: z.number().finite().min(0).max(8.64e7),
    hp: z.number().finite().min(0).max(1000),
    heal: z.object({ kind: z.enum(["bandage", "medkit"]), leftMs: z.number().finite().min(0).max(60_000) }).strict().optional(),
    active: z.string().max(8).optional(),
    items: z.array(transitItemSchema).max(64),
    res: z.array(transitResSchema).max(64),
    destroyed: z.array(transitItemSchema).max(16).optional(),
    fired: z.array(uuid).max(TRANSIT_FIRED_MAX).optional(),
    creditedTiers: z.number().int().min(0).max(0xff),
    gateFlags: z.number().int().min(0).max(0xff),
    firstCrossing: z.object({ step: z.number().int().min(0).max(3), opened: z.number().int().min(0).max(99) }).strict().optional(),
    arrivals: z.array(z.string().max(24)).max(256).optional(),
    // The HUD's in-raid XP of the session so far (plan §5 п. 565): carried for B, never read by W.
    xp: z
      .object({
        raidXp: z.number().int().min(0).max(0xffff),
        containers: z.number().int().min(0).max(100_000),
        objectives: z.number().int().min(0).max(100_000),
        victims: z.array(z.string().max(64)).max(256),
      })
      .strict()
      .optional(),
    leg: legSchema,
    itemsHash: z.string().regex(/^[0-9a-f]{8}$/),
  })
  .strict() as unknown as z.ZodType<TransitSnapshot>;

const slot = z.number().int().min(0).max(5);
const tileKey = z.string().regex(/^-?\d{1,2},-?\d{1,2}$/);
export const hopReserveRequestSchema = z
  .object({
    hopId: uuid,
    entryId: uuid,
    userId: uuid,
    legNo: z.number().int().min(0).max(1000),
    fromMatch: uuid,
    toTile: tileKey,
    slot,
    partyId: uuid.optional(),
    partyNear: z.number().int().min(0).max(PARTY.MAX_SIZE).optional(),
    kitCents: z.number().finite().min(0).max(1e9),
    clientMapHash: z.string().max(64),
  })
  .strict() as unknown as z.ZodType<HopReserveRequest>;
export const hopCommitRequestSchema = z.object({ hopId: uuid, snapshot: transitSnapshotSchema }).strict() as unknown as z.ZodType<HopCommitRequest>;
export const hopAbortRequestSchema = z.object({ hopId: uuid, entryId: uuid, fromMatch: uuid }).strict() satisfies z.ZodType<HopAbortRequest>;
export const hopArriveRequestSchema = z.object({ hopId: uuid, matchId: uuid, by: z.enum(["client", "server"]) }).strict() satisfies z.ZodType<HopArriveRequest>;
export const hopCorruptRequestSchema = z
  .object({
    hopId: uuid,
    matchId: uuid,
    reason: z.enum(["items_hash", "ids"]),
    got: z.string().max(16).optional(),
    want: z.string().max(16).optional(),
  })
  .strict() satisfies z.ZodType<HopCorruptRequest>;
