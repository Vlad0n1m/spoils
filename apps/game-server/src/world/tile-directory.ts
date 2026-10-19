/**
 * Hex world host (WP-7; docs/HEX_WORLD.md §3, §5.4–§5.5, §7.4, §7.8, §8): the TileDirectory replaces the
 * Steppe's WorldDirectory on a host process (index.ts picks it when WORLD_SERVER_ID is set). A host holds
 * some tiles of one world server; W (the web) decides which, and the TileDirectory runs them:
 *
 *   - every SERVER.ASSIGNMENT_POLL_MS it polls GET /api/world/assignment (its tiles and their cycles,
 *     neighbours, hops — WP-8, event plans — WP-10, feed lines — WP-14) and reconciles;
 *   - one room per (tile, tile cycle): created at prewarmAt (startsAt − TILE.PREWARM_MS) when W says the
 *     cycle is open for this host, registered with raids/open (`tile` part); wiped at wipeAt (MIA), the
 *     Match backstops it; force-disposed at hardStopAt. Tiles wipe on their own phases, never together;
 *   - a cycle that already had a room (W's `rows` > 0: this host crashed, or its previous process) opens
 *     again only as reopen_empty (HW §5.5): every container empty, no budget, no events — the garrison
 *     stands and the gates work. W refuses a reopen number that is taken (`reopen_taken`);
 *   - every SERVER.HEARTBEAT_MS it posts one heartbeat with a row per room (seat holders, humans, bodies,
 *     runtimes left, tick p99, seats by side, active sessions, asleep, paid extracts left);
 *   - admission (BattleRoom.onAuth): the ticket's room by matchId, its map hash and protocol, lobby entry
 *     open (T1 only; T2–T4 take hops, WP-8), the raids/enter answer (W arbitrates seats and the free-kit
 *     limit), then Match.addHuman (the room wakes first);
 *   - a room with nobody alive sleeps (Match, HW §5.5); runtime indexes go back to a free-list (HW §7.8).
 * A host whose world meta digest differs from W's gets `layout_mismatch` and opens nothing (an alert).
 * Boot (index.ts): `prepare` fetches the first assignment and builds the static runtimes of the tiles it
 * opens (world/assignment.ts warmAssigned) before the process listens (HW §5.4); later assignments warm
 * what they add on the poll, outside room creation. The heartbeat body is world/heartbeat.ts.
 */

import { randomInt, randomUUID } from "node:crypto";
import { ServerError, matchMaker } from "@colyseus/core";
import {
  PARTY,
  PROTOCOL_V,
  ROOMS,
  EVAC,
  SEAT,
  SERVER,
  TILE,
  WORLD_JOIN_ERR,
  cycleEnvSeed,
  hexLayout,
  tileCycleOf,
  worldMetaFile,
  worldTileMeta,
  type AssignedCycle,
  type EntryRequest,
  type EntryResponse,
  type EvacUseRequest,
  type EvacUseResponse,
  type HostHeartbeat,
  type JoinTicket,
  type MapId,
  type RaidMode,
  type ShardOpenRequest,
  type SiteKind,
  type TileCycle,
  type TileTier,
  type WorldAssignment,
  HOP,
  transitTicketFresh,
  type AssignedHop,
  type HopAbortRequest,
  type HopAbortResponse,
  type HopArriveRequest,
  type HopCorruptRequest,
  type HopArriveResponse,
  type HopCommitRequest,
  type HopCommitResponse,
  type HopReserveRequest,
  type HopReserveResponse,
} from "@extract/shared";
import type { HostIdentity } from "./host.js";
import {
  SERVER_INSTANCE,
  enterRaid,
  fetchAssignment,
  openShard,
  postEvacUse,
  postHeartbeat,
  postHopAbort,
  postHopArrive,
  postHopCorrupt,
  postHopCommit,
  postHopReserve,
  webApiConfigured,
  type ShardOpenOutcome,
} from "../net/web-api.js";
import { HopDriver } from "./hop.js";
import { arrive, newArrivalBook, type ArrivalBook } from "./arrivals.js";
import { LAUNCH_KEY } from "../rooms/room-auth.js";
import type { Match } from "../sim/match.js";
import type { PlayerRuntime } from "../sim/types.js";
import { standaloneAssignment, warmAssigned } from "./assignment.js";
import { worldNow } from "./clock.js";
import { economyMode } from "./directory.js";
import { applyEventPlans, applyOpenPlan } from "./event-runner.js";
import { relayFeed } from "./feed-relay.js";
import { heartbeatBody } from "./heartbeat.js";

export { standaloneAssignment } from "./assignment.js";
export { isActiveSession, roomSeats } from "./heartbeat.js";

/** The battle room's create options of a tile room (BattleRoom.onCreate sanitizes them again). */
export interface TileCreateOptions {
  matchId: string;
  cycleId: number;
  shard: number;
  cycleStartsAt: number;
  /** Map clock when lobby entry closes (T1) / gate arrivals close (T2–T4). */
  entryCloseMs: number;
  matchSeed: number;
  lootSeed: number;
  envSeed: number;
  bossEvent: null;
  mode: RaidMode;
  tile: {
    worldId: string;
    key: string;
    tier: TileTier;
    mapId: string;
    siteKind: SiteKind;
    reopen: number;
    reopenEmpty: boolean;
    evacLeft: number;
  };
}

/** What the directory needs of a tile room's Match. */
export type TileMatch = Pick<
  Match,
  | "ended" | "clock" | "map" | "mapRt" | "currentOf" | "entryById" | "leftByGate" | "humansOnMap" | "seatHolders" | "allRuntimes" | "addHuman"
  | "configureLoot" | "wake" | "asleep" | "runtimesLeft" | "paidEvacLeft" | "state" | "tile" | "onPaidEvac" | "mintTargetCount" | "bossAlive"
  | "boundUids" | "ledger" | "mint" | "gates" | "arriveHuman" | "now"
  // WP-10: the event runner (world/event-runner.ts) applies the plans to the room's events and its event boss.
  | "resEvents" | "eventBoss" | "startEventBoss"
>;

/** What the directory needs of a tile room (BattleRoom implements it). */
export interface TileRoom {
  readonly match: TileMatch;
  wipe(): void;
  readonly disposed: boolean;
  forceDispose(): Promise<void>;
  /** Tick time p99 since the last call, ms (the heartbeat's step_p99). */
  takeStepP99?(): number;
}

export interface TileRoomEntry {
  key: string;
  tier: TileTier;
  tc: TileCycle;
  matchId: string;
  roomId: string;
  room: TileRoom;
  mode: RaidMode;
  matchSeed: number;
  reopen: number;
  reopenEmpty: boolean;
  siteKind: SiteKind;
  /** raids/open landed (until then nobody gets a ticket for it, and nobody is admitted). */
  registered: boolean;
  wiped: boolean;
  inflight: Map<string, Promise<void>>;
  drops: Map<string, { partyId: string; firstAt: number; users: Set<string>; size: number }>;
  /** WP-8: arrivals into this room (B) and the hop driver of its gates (A). */
  arrivals: ArrivalBook;
  driver: HopDriver | null;
}

export interface TileDirectoryDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  createRoom(opts: TileCreateOptions): Promise<{ roomId: string; room: TileRoom }>;
  openRoom(req: ShardOpenRequest): Promise<ShardOpenOutcome>;
  enterRaid(req: EntryRequest): Promise<EntryResponse | null>;
  fetchAssignment(q: { host: string; world: string; digest: string; feedAfter: number | null }): Promise<WorldAssignment | "layout_mismatch" | "rejected" | null>;
  postHeartbeat(hb: HostHeartbeat): Promise<boolean>;
  postEvacUse(req: EvacUseRequest): Promise<EvacUseResponse | null>;
  /** WP-8: the hop calls (HW §7.6); null = no clear answer. */
  reserveHop(req: HopReserveRequest): Promise<HopReserveResponse | null>;
  commitHop(req: HopCommitRequest): Promise<HopCommitResponse | null>;
  abortHop(req: HopAbortRequest): Promise<HopAbortResponse | null>;
  arriveHop(req: HopArriveRequest): Promise<HopArriveResponse | null>;
  /** B got a snapshot that does not add up (HW §7.6 step 8): W flags it (severity 3) and voids the session. */
  corruptHop(req: HopCorruptRequest): Promise<unknown>;
  webConfigured(): boolean;
  mode(): RaidMode;
  identity: HostIdentity;
  instanceId: string;
  production: boolean;
}

/** A refused room (raids/open 4xx) is not tried again for this cycle until W's row count changes. */
const REFUSED_FOR_ROWS = Symbol("refused");
/** The directory reconciles at least this often (room creation at prewarm, hard stops). */
export const RECONCILE_MS = 500;
/** raids/open retry period after the fast attempts, until it lands or the wipe. */
export const TILE_OPEN_RETRY_MS = 10_000;

const joinErr = (status: number, code: string, detail?: string) => new ServerError(status, detail ? `${code}:${detail}` : code);

export function defaultTileDeps(identity: HostIdentity): TileDirectoryDeps {
  return {
    now: worldNow,
    setTimer: (fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref();
      return t;
    },
    clearTimer: (h) => clearTimeout(h as NodeJS.Timeout),
    createRoom: async (tile) => {
      const cache = await matchMaker.createRoom(ROOMS.BATTLE, { launchKey: LAUNCH_KEY, tile });
      const room = matchMaker.getLocalRoomById(cache.roomId) as unknown as TileRoom | undefined;
      if (!room) throw new Error(`battle room ${cache.roomId} is not local`);
      return { roomId: cache.roomId, room };
    },
    openRoom: (req) => openShard(req),
    enterRaid: (req) => enterRaid(req),
    fetchAssignment: (q) => fetchAssignment(q),
    postHeartbeat: (hb) => postHeartbeat(hb),
    postEvacUse: (req) => postEvacUse(req),
    reserveHop: (req) => postHopReserve(req),
    commitHop: (req) => postHopCommit(req),
    abortHop: (req) => postHopAbort(req),
    arriveHop: (req) => postHopArrive(req),
    corruptHop: (req) => postHopCorrupt(req),
    webConfigured: webApiConfigured,
    mode: economyMode,
    identity,
    instanceId: SERVER_INSTANCE.instanceId,
    production: process.env.NODE_ENV === "production",
  };
}

export class TileDirectory {
  readonly kind = "hex" as const;
  private readonly deps: TileDirectoryDeps;
  private readonly rooms = new Map<string, TileRoomEntry>();
  private readonly byMatch = new Map<string, TileRoomEntry>();
  private readonly creating = new Set<string>();
  private readonly refused = new Map<string, number>();
  private assignment: WorldAssignment | null = null;
  private feedCursor: number | null = null;
  private timers = new Set<unknown>();
  private stopped = true;
  /** The host's world meta digest (the layout this build ships). */
  readonly digest: string;
  /** W said our maps are not its maps: nothing opens until a restart with the right build. */
  layoutMismatch = false;

  constructor(deps: TileDirectoryDeps) {
    this.deps = deps;
    this.digest = worldMetaFile(TILE.LAYOUT_ID)?.worldDigest ?? "";
  }

  /** (map, yard set) static runtimes built so far (warmAssigned). */
  private readonly warmed = new Set<string>();

  /**
   * Before the process listens (HW §5.4): the first assignment (without opening rooms) and the static
   * runtimes of the tiles it opens. Never throws: a web that does not answer yet leaves the warm to the
   * first poll that lands. Returns what was built.
   */
  async prepare(): Promise<{ tiles: number; built: number; ms: number }> {
    try {
      await this.fetch();
    } catch (e) {
      console.error("[tiles] first assignment failed (the tiles warm on the first poll that lands):", e);
    }
    const a = this.assignment;
    if (!a || this.layoutMismatch) return { tiles: 0, built: 0, ms: 0 };
    const w = warmAssigned(a, this.warmed);
    return { tiles: a.tiles.length, built: w.built.length, ms: w.ms };
  }

  /** Boot: one assignment poll, the rooms it asks for, then the poll / heartbeat / reconcile timers. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.poll();
    this.loop("poll", SERVER.ASSIGNMENT_POLL_MS, () => this.poll());
    this.loop("heartbeat", SERVER.HEARTBEAT_MS, () => this.heartbeat());
    this.loop("reconcile", RECONCILE_MS, () => this.reconcile());
  }

  stop(): void {
    this.stopped = true;
    for (const h of this.timers) this.deps.clearTimer(h);
    this.timers.clear();
  }

  private loop(label: string, everyMs: number, fn: () => Promise<unknown> | unknown): void {
    if (this.stopped) return;
    const h = this.deps.setTimer(() => {
      this.timers.delete(h);
      void (async () => {
        try {
          await fn();
        } catch (e) {
          console.error(`[tiles] ${label} failed:`, e);
        }
        this.loop(label, everyMs, fn);
      })();
    }, everyMs);
    this.timers.add(h);
  }

  /** The current assignment (tests, logs). */
  current(): WorldAssignment | null {
    return this.assignment;
  }

  roomOf(key: string, cycle: number): TileRoomEntry | undefined {
    return this.rooms.get(`${key}#${cycle}`);
  }

  roomByMatch(matchId: string): TileRoomEntry | undefined {
    return this.byMatch.get(matchId);
  }

  allRooms(): TileRoomEntry[] {
    return [...this.rooms.values()];
  }

  // ---------------------------------------------------------------- assignment

  /** One assignment poll; a fresh answer is applied at once: new runtimes warmed, then the rooms (reconcile). */
  async poll(): Promise<void> {
    if (await this.fetch()) {
      const w = warmAssigned(this.assignment!, this.warmed);
      if (w.built.length) console.log(`[tiles] warmed ${w.built.length} tile runtime(s) in ${w.ms.toFixed(0)} ms: ${w.built.join(", ")}`);
    }
    await this.reconcile();
  }

  /**
   * Fetches and applies W's assignment (the feed and the plans go to their relays); true when a fresh one
   * landed. Without a web: the standalone assignment (WORLD_DEV_LEVEL), once.
   */
  private async fetch(): Promise<boolean> {
    if (!this.deps.webConfigured()) {
      // Dev without a web: a one-host world of the tiles of one level, no settlement (rooms register nothing).
      if (this.assignment) return false;
      this.assignment = standaloneAssignment(this.deps.identity, this.deps.now());
      return true;
    }
    const a = await this.deps.fetchAssignment({ host: this.deps.identity.serverId, world: this.deps.identity.worldId, digest: this.digest, feedAfter: this.feedCursor });
    if (a === "layout_mismatch") {
      if (!this.layoutMismatch) console.error(`[tiles] layout_mismatch: W's world meta is not this build's (${this.digest}); no room opens`);
      this.layoutMismatch = true;
      return false;
    }
    if (!a || a === "rejected") return false;
    this.layoutMismatch = false;
    this.assignment = a;
    if (a.feed) {
      this.feedCursor = a.feed.cursor;
      relayFeed(this, a.feed.lines);
    }
    applyEventPlans(this, a.plans);
    this.applyWorld(a);
    return true;
  }

  /**
   * WP-8: the neighbours behind every room's gates (BattleState.gates, stamped with this answer's time) and the open
   * hops into this host's rooms — a reserve wakes the destination; a hop committed HOP.ARRIVE_GRACE_MS ago and still
   * not arrived is claimed by B itself (a body without a client, HW §7.6 step 9); an arrival W left unanswered is asked
   * again.
   */
  private applyWorld(a: WorldAssignment): void {
    const now = this.deps.now();
    for (const e of this.rooms.values()) {
      if (e.room.disposed || e.room.match.ended) continue;
      e.room.match.gates.setNeighbours(a.neighbours, now, a.maintenance);
    }
    for (const h of a.hops ?? []) void this.claimHop(h, now);
    // An arrival W left without a clear answer is asked again by the room itself (plan §5 п. 562).
    for (const e of this.rooms.values()) {
      if (!e.registered || e.room.disposed || e.room.match.ended) continue;
      for (const [hopId, entryId] of [...e.arrivals.unanswered]) {
        void arrive(e.arrivals, e.room.match, { hopId, entryId, matchId: e.matchId, by: "server" }, (req) => this.deps.arriveHop(req), (req) => this.deps.corruptHop(req));
      }
    }
  }

  private async claimHop(h: AssignedHop, now: number): Promise<void> {
    const e = this.byMatch.get(h.toMatch);
    if (!e || !e.registered || e.room.disposed || e.room.match.ended) return;
    if (h.state === "reserved") {
      e.room.match.wake();
      return;
    }
    if (h.committedAt === null || now - h.committedAt < HOP.ARRIVE_GRACE_MS || e.arrivals.accepted.has(h.hopId)) return;
    const r = await arrive(e.arrivals, e.room.match, { hopId: h.hopId, entryId: h.entryId, matchId: e.matchId, by: "server" }, (req) => this.deps.arriveHop(req), (req) => this.deps.corruptHop(req));
    if (r === "here") console.log(`[tiles] ${e.key}: hop ${h.hopId} claimed by the room (no client after ${HOP.ARRIVE_GRACE_MS} ms)`);
  }

  /**
   * Rooms follow the assignment and the clock: an open cycle of ours gets its room from its prewarm until
   * its wipe; a room past its wipe is wiped; past its hard stop it is disposed and forgotten.
   */
  async reconcile(): Promise<void> {
    if (this.stopped && this.timers.size === 0 && this.assignment === null) return;
    const now = this.deps.now();
    for (const [k, e] of [...this.rooms]) {
      if (!e.wiped && now >= e.tc.wipeAt) {
        e.wiped = true;
        if (!e.room.disposed) {
          console.log(`[tiles] wipe ${e.key} cycle ${e.tc.cycle} (${e.matchId}): ${e.room.match.humansOnMap()} on the map`);
          e.room.wipe();
        }
      }
      if (now >= e.tc.hardStopAt) {
        this.rooms.delete(k);
        this.byMatch.delete(e.matchId);
        e.driver?.stop();
        if (!e.room.disposed) {
          console.error(`[tiles] ${e.key} cycle ${e.tc.cycle} room ${e.roomId} alive past its hard stop: disposing`);
          await e.room.forceDispose();
        }
      }
    }
    const a = this.assignment;
    if (!a || this.layoutMismatch) return;
    const layout = hexLayout(a.layoutId);
    const opens: Array<Promise<unknown>> = [];
    for (const t of a.tiles) {
      const lt = layout.byKey.get(t.key);
      if (!lt) continue;
      for (const c of t.cycles) {
        if (!c.open) continue;
        const tc = tileCycleOf(lt.phase, c.cycle);
        if (now < tc.prewarmAt || now >= tc.wipeAt) continue;
        const id = `${t.key}#${c.cycle}`;
        if (this.rooms.has(id) || this.creating.has(id)) continue;
        if (this.refused.get(id) === c.rows) continue;
        opens.push(this.openRoom(t.key, lt.tier, lt.mapId, tc, c));
      }
    }
    await Promise.all(opens);
  }

  /** Create the room of (tile, cycle) and register it (reopen = W's rows: a cycle that had a room reopens empty). */
  private async openRoom(key: string, tier: TileTier, mapId: string, tc: TileCycle, c: AssignedCycle): Promise<void> {
    const id = `${key}#${tc.cycle}`;
    this.creating.add(id);
    try {
      const reopen = c.rows;
      const reopenEmpty = reopen > 0;
      const opts: TileCreateOptions = {
        matchId: randomUUID(),
        cycleId: tc.cycle,
        shard: 0,
        cycleStartsAt: tc.startsAt,
        entryCloseMs: (tier === 1 ? tc.lobbyCloseAt : tc.gateCloseAt) - tc.startsAt,
        matchSeed: randomInt(0, 2 ** 32),
        lootSeed: randomInt(0, 2 ** 32),
        // HW §3.2: the sky is the world's — a tile room's weather and hour come from the world timeline at its
        // wall start (shared environment.ts, envConfigOf: BattleState.tile + startedAt), not from this seed; the
        // seed stays the grid cycle's for anything else that reads it.
        envSeed: cycleEnvSeed(Math.floor(tc.startsAt / TILE.CYCLE_MS)),
        bossEvent: null,
        mode: this.deps.mode(),
        tile: { worldId: this.deps.identity.worldId, key, tier, mapId, siteKind: c.siteKind, reopen, reopenEmpty, evacLeft: 0 },
      };
      let created: { roomId: string; room: TileRoom };
      try {
        created = await this.deps.createRoom(opts);
      } catch (e) {
        console.error(`[tiles] ${key} cycle ${tc.cycle}: creating the room failed (retried on the next reconcile):`, e);
        return;
      }
      const entry: TileRoomEntry = {
        key, tier, tc, matchId: opts.matchId, roomId: created.roomId, room: created.room, mode: opts.mode, matchSeed: opts.matchSeed,
        reopen, reopenEmpty, siteKind: c.siteKind, registered: false, wiped: false, inflight: new Map(), drops: new Map(),
        arrivals: newArrivalBook(), driver: null,
      };
      // WP-8: the gates' W side (HW §7.6) and the neighbours of the assignment that opened the room.
      if (this.deps.webConfigured()) {
        entry.driver = new HopDriver(created.room.match.gates, opts.matchId, {
          reserve: (req) => this.deps.reserveHop(req),
          commit: (req) => this.deps.commitHop(req),
          abort: (req) => this.deps.abortHop(req),
          now: () => this.deps.now(),
          setTimer: (fn, ms) => this.deps.setTimer(fn, ms),
          clearTimer: (h) => this.deps.clearTimer(h),
        });
        created.room.match.gates.port = entry.driver;
      }
      if (this.assignment) created.room.match.gates.setNeighbours(this.assignment.neighbours, this.deps.now(), this.assignment.maintenance);
      this.rooms.set(id, entry);
      this.byMatch.set(entry.matchId, entry);
      created.room.match.onPaidEvac = (rt) => void this.paidEvac(entry, rt);
      console.log(`[tiles] ${key} cycle ${tc.cycle} open${reopenEmpty ? ` (reopen ${reopen}, empty)` : ""}: room ${entry.roomId}, match ${entry.matchId}, ${opts.mode}`);
      if (!this.deps.webConfigured()) {
        entry.registered = true;
        if (tier === 2) setEvacLeft(entry.room.match, EVAC.PAID_PER_CYCLE);
        return;
      }
      void this.register(entry, mapId, c).catch((e) => console.error(`[tiles] raids/open ${entry.matchId} failed:`, e));
    } finally {
      this.creating.delete(id);
    }
  }

  /** raids/open with the tile part (fast attempts, then every TILE_OPEN_RETRY_MS until it lands, is refused or the wipe). */
  private async register(e: TileRoomEntry, mapId: string, c: AssignedCycle): Promise<void> {
    const req = this.openRequest(e, mapId);
    for (;;) {
      if (e.room.disposed || this.deps.now() >= e.tc.wipeAt) return;
      const r = await this.deps.openRoom(req);
      if (r === "rejected") {
        // reopen_taken / layout_mismatch / bad cycle: this room never takes anyone; the next assignment tells.
        this.refused.set(`${e.key}#${e.tc.cycle}`, c.rows);
        this.rooms.delete(`${e.key}#${e.tc.cycle}`);
        this.byMatch.delete(e.matchId);
        if (!e.room.disposed) await e.room.forceDispose();
        return;
      }
      if (r) {
        e.registered = true;
        e.room.match.configureLoot({ mintMult: r.mintMult, legendaryToken: r.legendaryToken ?? null });
        if (e.tier === 2) setEvacLeft(e.room.match, r.evacLeft ?? EVAC.PAID_PER_CYCLE);
        // WP-10 (HW §9.2): the open answer's plan is the source of truth — the room runs it now, not at the next poll.
        if (r.plan) applyOpenPlan(e.room, { tileKey: e.key, cycle: e.tc.cycle }, r.plan, this.deps.now());
        return;
      }
      await new Promise<void>((resolve) => {
        const h = this.deps.setTimer(() => resolve(), TILE_OPEN_RETRY_MS);
        void h;
      });
    }
  }

  /** The raids/open request of a tile room (ShardOpenRequest with `tile`). */
  openRequest(e: TileRoomEntry, mapId: string): ShardOpenRequest {
    const meta = worldTileMeta(mapId);
    return {
      matchId: e.matchId,
      cycleId: e.tc.cycle,
      shard: 0,
      roomId: e.roomId,
      mode: e.mode,
      mapId: mapId as MapId,
      matchSeed: e.matchSeed,
      startsAt: e.tc.startsAt,
      entryClosesAt: e.tier === 1 ? e.tc.lobbyCloseAt : e.tc.gateCloseAt,
      endsAt: e.tc.wipeAt,
      boss: null,
      nextBoss: null,
      serverId: this.deps.identity.serverId,
      instanceId: this.deps.instanceId,
      tile: {
        worldId: this.deps.identity.worldId,
        tileKey: e.key,
        tileCycle: e.tc.cycle,
        layoutId: TILE.LAYOUT_ID,
        mapHash: e.room.match.mapRt.hash ?? meta?.hash ?? "",
        siteKind: e.siteKind,
        reopen: e.reopen,
        reopenEmpty: e.reopenEmpty,
        protocolV: PROTOCOL_V,
        hostPath: this.deps.identity.hostPath,
      },
    };
  }

  // ---------------------------------------------------------------- heartbeat

  /** The heartbeat of every registered room still running (HW §5.4; world/heartbeat.ts). */
  heartbeatBody(): HostHeartbeat {
    const now = this.deps.now();
    const rooms = [...this.rooms.values()]
      .filter((e) => e.registered && !e.room.disposed && !e.room.match.ended)
      .map((e) => ({ matchId: e.matchId, tileKey: e.key, tileCycle: e.tc.cycle, match: e.room.match, stepP99: e.room.takeStepP99?.() ?? 0 }));
    return heartbeatBody({ serverId: this.deps.identity.serverId, instanceId: this.deps.instanceId, worldId: this.deps.identity.worldId }, rooms, now);
  }

  async heartbeat(): Promise<void> {
    if (!this.deps.webConfigured()) return;
    await this.deps.postHeartbeat(this.heartbeatBody());
  }

  // ---------------------------------------------------------------- paid extract

  /**
   * Match.onPaidEvac: W counts the use under its lock (EVAC.PAID_PER_CYCLE); the room's own count already
   * dropped. One use id per channel start: the post's retries repeat it, so W counts the channel once.
   */
  private async paidEvac(e: TileRoomEntry, rt: PlayerRuntime): Promise<void> {
    if (!this.deps.webConfigured() || !rt.entryId || !rt.userId) return;
    const r = await this.deps.postEvacUse({ matchId: e.matchId, entryId: rt.entryId, userId: rt.userId, useId: randomUUID() });
    if (r?.status === "used_up") {
      console.warn(`[tiles] ${e.key} cycle ${e.tc.cycle}: W counts every paid extract used (the room had ${e.room.match.paidEvacLeft} left)`);
      setEvacLeft(e.room.match, 0);
    }
  }

  // ---------------------------------------------------------------- admission

  /**
   * BattleRoom.onAuth: admit the ticket into its tile room, or throw a ServerError with a WORLD_JOIN_ERR code.
   * `options` are the join options (their mapHash must be this tile's).
   */
  async admit(t: JoinTicket, options: unknown): Promise<void> {
    const e = t.matchId ? this.byMatch.get(t.matchId) : undefined;
    if (!e || !e.registered) throw joinErr(410, WORLD_JOIN_ERR.MAP_GONE);
    const m = e.room.match;
    if (m.ended || e.room.disposed) throw joinErr(410, WORLD_JOIN_ERR.MAP_GONE);
    const hash = (options as { mapHash?: unknown } | null)?.mapHash;
    if (hash !== m.mapRt.hash) throw joinErr(409, WORLD_JOIN_ERR.MAP_MISMATCH, m.mapRt.hash);
    if (t.protoV !== undefined && t.protoV !== PROTOCOL_V) throw joinErr(409, WORLD_JOIN_ERR.MAP_MISMATCH, m.mapRt.hash);
    if ((t.tileKey !== undefined && t.tileKey !== e.key) || (t.worldId !== undefined && t.worldId !== this.deps.identity.worldId)) {
      throw joinErr(401, WORLD_JOIN_ERR.INVALID_TICKET);
    }
    // WP-8 (HW §7.6 step 4): a session frozen in one of this room's gates is in transit — ask W where it lands.
    if (m.gates.inTransit(t.userId)) throw joinErr(409, WORLD_JOIN_ERR.IN_TRANSIT);
    // WP-8 (HW §7.6 step 8): a transit ticket — the arrival path (one time per hop; W hands over the snapshot).
    if (t.hopId) return this.admitArrival(e, t);
    // Rejoin: the user's runtime still stands on the map (a living body keeps the room awake anyway).
    if (m.currentOf(t.userId)?.pub.alive) {
      m.wake();
      return;
    }
    if (!t.entryId) throw joinErr(401, WORLD_JOIN_ERR.INVALID_TICKET);
    if (m.entryById(t.entryId)) throw joinErr(409, WORLD_JOIN_ERR.EXIT_SETTLING);
    // WP-8: a session that left through one of this room's gates comes back only by its hop's transit ticket. A lobby
    // or rejoin ticket of it (they live JOIN_TICKET_TTL_MS) while W has it committed back into this room would run
    // raids/enter again — W's stored lobby answer, the entry's original loadout — and stand a second runtime here (its
    // fungibles extracted twice, gear on the map that W moved elsewhere). The client asks /api/world/join {rejoinOnly}.
    if (m.leftByGate(t.entryId)) throw joinErr(409, WORLD_JOIN_ERR.IN_TRANSIT);
    const now = this.deps.now();
    // Lobby entry: T1 only, until its close (a later member of a party drop admitted here may still land).
    if (e.tier !== 1 || (now >= e.tc.lobbyCloseAt && !this.lateDropSeat(e, t, now))) throw joinErr(409, WORLD_JOIN_ERR.ENTRY_CLOSED);
    const running = e.inflight.get(t.userId);
    if (running) {
      await running;
      return;
    }
    // Local safety caps (W is the arbiter of seats): the room's hard seat ceiling and runtime indexes.
    if (m.seatHolders() + e.inflight.size >= SEAT.CAP.T1_GATE || m.runtimesLeft() - e.inflight.size <= 0) throw joinErr(503, WORLD_JOIN_ERR.TILE_FULL);
    // HW §5.5: an admission wakes the room (before raids/enter and addHuman) — only one that passed every check
    // above: a refused ticket (lobby closed, a T2 lobby join, a full room) leaves a sleeping room asleep.
    m.wake();
    if (t.partyId && t.dropId) {
      const d = e.drops.get(t.dropId) ?? { partyId: t.partyId, firstAt: now, users: new Set<string>(), size: t.dropSize ?? PARTY.MAX_SIZE };
      d.users.add(t.userId);
      e.drops.set(t.dropId, d);
    }
    const p = this.runAdmission(e, t);
    e.inflight.set(t.userId, p);
    try {
      await p;
    } finally {
      if (e.inflight.get(t.userId) === p) e.inflight.delete(t.userId);
    }
  }

  /** A transit ticket's join (HW §7.6 steps 7–8): fresh (HOP.TICKET_TTL_MS), its hop arrives here once. */
  private async admitArrival(e: TileRoomEntry, t: JoinTicket): Promise<void> {
    if (!t.entryId || !t.hopId || !transitTicketFresh(t.issuedAt, Date.now())) throw joinErr(401, WORLD_JOIN_ERR.INVALID_TICKET);
    const m = e.room.match;
    const r = await arrive(e.arrivals, m, { hopId: t.hopId, entryId: t.entryId, matchId: e.matchId, by: "client" }, (req) => this.deps.arriveHop(req), (req) => this.deps.corruptHop(req));
    switch (r) {
      case "here":
        m.wake();
        return;
      case "unavailable":
        throw joinErr(503, WORLD_JOIN_ERR.WEB_UNAVAILABLE);
      case "settling":
        throw joinErr(409, WORLD_JOIN_ERR.EXIT_SETTLING);
      default:
        throw joinErr(410, WORLD_JOIN_ERR.MAP_GONE);
    }
  }

  private lateDropSeat(e: TileRoomEntry, t: JoinTicket, now: number): boolean {
    if (!t.partyId || !t.dropId || now >= e.tc.wipeAt) return false;
    const d = e.drops.get(t.dropId);
    return Boolean(d && d.partyId === t.partyId && now - d.firstAt <= PARTY.DROP_TTL_MS && !d.users.has(t.userId) && d.users.size < d.size);
  }

  private async runAdmission(e: TileRoomEntry, t: JoinTicket): Promise<void> {
    const m = e.room.match;
    const req: EntryRequest = {
      matchId: e.matchId,
      entryId: t.entryId!,
      userId: t.userId,
      loadoutId: t.loadoutId,
      atMs: Math.max(0, Math.min(TILE.CYCLE_MS, Math.max(m.clock, this.deps.now() - e.tc.startsAt))),
      targets: m.mintTargetCount(),
      bossAlive: m.bossAlive(),
      ...(t.partyId ? { partyId: t.partyId } : {}),
    };
    const res = await this.enter(req);
    if (!res) throw joinErr(503, WORLD_JOIN_ERR.WEB_UNAVAILABLE);
    if (res.status === "rejected") {
      switch (res.reason) {
        case "entry_limit":
          throw joinErr(409, WORLD_JOIN_ERR.ENTRY_LIMIT, res.waitMs ? String(res.waitMs) : undefined);
        case "already_active":
          throw joinErr(409, WORLD_JOIN_ERR.IN_RAID);
        case "shard_closed":
          throw joinErr(410, WORLD_JOIN_ERR.MAP_GONE);
        case "tile_full":
          throw joinErr(503, WORLD_JOIN_ERR.TILE_FULL);
        case "side_full":
          throw joinErr(503, WORLD_JOIN_ERR.SIDE_FULL);
        default:
          throw joinErr(409, WORLD_JOIN_ERR.LOADOUT_REJECTED, res.reason ?? "rejected");
      }
    }
    if (m.ended || e.room.disposed) throw joinErr(410, WORLD_JOIN_ERR.MAP_GONE);
    m.wake();
    try {
      m.addHuman({
        entryId: t.entryId!,
        userId: t.userId,
        nickname: t.nickname,
        loadoutId: res.snapshot ? t.loadoutId : "",
        guest: res.guest,
        level: res.level,
        snapshot: res.snapshot,
        ...(t.partyId ? { partyId: t.partyId, ...(t.dropId ? { dropId: t.dropId } : {}) } : {}),
        ...(t.tutorial && res.firstRaid ? { tutorial: true } : {}),
        ...(t.skin ? { skin: t.skin } : {}),
        ...(res.guild ? { guild: res.guild } : {}),
        ...(res.side ? { side: res.side } : {}),
        ...(res.gateFlags ? { gateFlags: res.gateFlags } : {}),
        ...(res.firstCrossing ? { firstCrossing: true } : {}),
        ...(res.guildId ? { guildId: res.guildId } : {}),
      });
    } catch (err) {
      console.error(`[tiles] admission ${e.matchId}/${t.entryId}: addHuman failed:`, err);
      throw joinErr(503, WORLD_JOIN_ERR.TILE_FULL);
    }
  }

  private warnedStandalone = false;

  private enter(req: EntryRequest): Promise<EntryResponse | null> {
    if (this.deps.webConfigured()) return this.deps.enterRaid(req);
    if (this.deps.production) return Promise.resolve(null);
    if (!this.warnedStandalone) {
      this.warnedStandalone = true;
      console.warn("[tiles] web API not configured: admitting entries standalone with free kits (nothing is settled)");
    }
    return Promise.resolve({ status: "accepted", snapshot: null, level: 0, guest: false, pool: [], bossFill: [], autosellMult: 1, firstRaid: true });
  }
}

function setEvacLeft(m: TileMatch, n: number): void {
  const v = Math.max(0, Math.floor(n));
  (m as { paidEvacLeft: number }).paidEvacLeft = v;
  m.state.evacLeft = v;
}
