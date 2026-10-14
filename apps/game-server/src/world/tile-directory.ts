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
  tilesAtLevel,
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
  type RoomHeartbeat,
  type ShardOpenRequest,
  type SiteKind,
  type TileCycle,
  type TileTier,
  type WorldAssignment,
} from "@extract/shared";
import type { HostIdentity } from "./host.js";
import {
  SERVER_INSTANCE,
  enterRaid,
  fetchAssignment,
  openShard,
  postEvacUse,
  postHeartbeat,
  webApiConfigured,
  type ShardOpenOutcome,
} from "../net/web-api.js";
import { LAUNCH_KEY } from "../rooms/room-auth.js";
import type { Match } from "../sim/match.js";
import { stakeCentsOfRuntime } from "../sim/stake.js";
import type { PlayerRuntime } from "../sim/types.js";
import { worldNow } from "./clock.js";
import { economyMode } from "./directory.js";
import { applyEventPlans } from "./event-runner.js";
import { relayFeed } from "./feed-relay.js";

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
  | "ended" | "clock" | "map" | "mapRt" | "currentOf" | "entryById" | "humansOnMap" | "seatHolders" | "allRuntimes" | "addHuman"
  | "configureLoot" | "wake" | "asleep" | "runtimesLeft" | "paidEvacLeft" | "state" | "tile" | "onPaidEvac" | "mintTargetCount" | "bossAlive"
  | "boundUids" | "ledger" | "mint"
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
    webConfigured: webApiConfigured,
    mode: economyMode,
    identity,
    instanceId: SERVER_INSTANCE.instanceId,
    production: process.env.NODE_ENV === "production",
  };
}

/** Seat holders of one room by HW §7.4: connected with input within SEAT.INPUT_HOLD_MS, or a body without a client < SEAT.IDLE_SEAT_MS. */
export function roomSeats(m: Pick<Match, "allRuntimes" | "boundUids" | "ledger" | "mint">, now: number): { holders: number; humans: number; bodies: number; bySide: Record<string, number>; active: number } {
  let holders = 0, humans = 0, bodies = 0, active = 0;
  const bySide: Record<string, number> = {};
  for (const rt of m.allRuntimes()) {
    if (rt.isNpc || !rt.pub.alive) continue;
    humans++;
    if (!rt.connected) bodies++;
    // Admission and every (re)attach count as input (Match sets lastInputAt), so a fresh raider holds its seat.
    const input = rt.lastInputAt ?? -Infinity;
    const holds = rt.connected ? now - input < SEAT.INPUT_HOLD_MS : rt.idleSince >= 0 && now - rt.idleSince < SEAT.IDLE_SEAT_MS;
    if (holds) {
      holders++;
      const side = rt.side ?? `u:${rt.userId ?? rt.id}`;
      bySide[side] = (bySide[side] ?? 0) + 1;
    }
    if (isActiveSession(m as Match, rt, now)) active++;
  }
  return { holders, humans, bodies, bySide, active };
}

/** SERVER.ACTIVE: level ≥ MIN_LEVEL, stake ≥ MIN_STAKE_CENTS (the room's stake of what is worn), input within INPUT_WITHIN_MS. */
export function isActiveSession(m: Match, rt: PlayerRuntime, now: number): boolean {
  const A = SERVER.ACTIVE;
  if (rt.isNpc || !rt.pub.alive || rt.level < A.MIN_LEVEL) return false;
  if (!(now - (rt.lastInputAt ?? -Infinity) <= A.INPUT_WITHIN_MS)) return false;
  return stakeCentsOfRuntime(m, rt) >= A.MIN_STAKE_CENTS;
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

  /** One assignment poll; a fresh answer is applied at once (reconcile). */
  async poll(): Promise<void> {
    if (!this.deps.webConfigured()) {
      // Dev without a web: a one-host world of every L0 tile, no settlement (rooms register nothing).
      if (!this.assignment) this.assignment = standaloneAssignment(this.deps.identity, this.deps.now());
      await this.reconcile();
      return;
    }
    const a = await this.deps.fetchAssignment({ host: this.deps.identity.serverId, world: this.deps.identity.worldId, digest: this.digest, feedAfter: this.feedCursor });
    if (a === "layout_mismatch") {
      if (!this.layoutMismatch) console.error(`[tiles] layout_mismatch: W's world meta is not this build's (${this.digest}); no room opens`);
      this.layoutMismatch = true;
      return;
    }
    if (!a || a === "rejected") return;
    this.layoutMismatch = false;
    this.assignment = a;
    if (a.feed) {
      this.feedCursor = a.feed.cursor;
      relayFeed(this, a.feed.lines);
    }
    applyEventPlans(this, a.plans);
    await this.reconcile();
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
        // HW §3.2: the sky is the world's — the env of the grid cycle the room starts in (environment.ts).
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
      };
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

  /** The heartbeat of every registered room still running (HW §5.4). */
  heartbeatBody(): HostHeartbeat {
    const now = this.deps.now();
    const rooms: RoomHeartbeat[] = [];
    for (const e of this.rooms.values()) {
      if (!e.registered || e.room.disposed || e.room.match.ended) continue;
      const m = e.room.match;
      const s = roomSeats(m, now);
      rooms.push({
        matchId: e.matchId,
        tileKey: e.key,
        tileCycle: e.tc.cycle,
        seatHolders: s.holders,
        humans: s.humans,
        bodies: s.bodies,
        runtimesLeft: m.runtimesLeft(),
        stepP99: e.room.takeStepP99?.() ?? 0,
        bySide: s.bySide,
        active: s.active,
        asleep: m.asleep,
        evacLeft: m.paidEvacLeft,
      });
    }
    return { serverId: this.deps.identity.serverId, instanceId: this.deps.instanceId, worldId: this.deps.identity.worldId, at: now, rooms };
  }

  async heartbeat(): Promise<void> {
    if (!this.deps.webConfigured()) return;
    await this.deps.postHeartbeat(this.heartbeatBody());
  }

  // ---------------------------------------------------------------- paid extract

  /** Match.onPaidEvac: W counts the use under its lock (EVAC.PAID_PER_CYCLE); the room's own count already dropped. */
  private async paidEvac(e: TileRoomEntry, rt: PlayerRuntime): Promise<void> {
    if (!this.deps.webConfigured() || !rt.entryId || !rt.userId) return;
    const r = await this.deps.postEvacUse({ matchId: e.matchId, entryId: rt.entryId, userId: rt.userId });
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
    m.wake();
    // Rejoin: the user's runtime still stands on the map.
    if (m.currentOf(t.userId)?.pub.alive) return;
    if (!t.entryId) throw joinErr(401, WORLD_JOIN_ERR.INVALID_TICKET);
    if (m.entryById(t.entryId)) throw joinErr(409, WORLD_JOIN_ERR.EXIT_SETTLING);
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

/**
 * Dev without a web (WEB_API_BASE_URL unset): a one-host world of the L0 tiles of the layout (OPEN_LEVEL
 * Core), every cycle open, no rows (nothing registers, nothing settles).
 */
export function standaloneAssignment(identity: HostIdentity, now: number): WorldAssignment {
  const layout = hexLayout(TILE.LAYOUT_ID);
  const core = new Set(tilesAtLevel(0, layout));
  return {
    worldId: identity.worldId,
    layoutId: layout.id,
    worldDigest: worldMetaFile(layout.id)?.worldDigest ?? "",
    protocolV: PROTOCOL_V,
    serverTime: now,
    level: 0,
    maintenance: "none",
    tiles: layout.tiles.filter((t) => core.has(t.key)).map((t) => {
      const k = Math.floor((now - t.phase * TILE.PHASE_STEP_MS) / TILE.CYCLE_MS);
      return { key: t.key, mapId: t.mapId, tier: t.tier, cycles: [k, k + 1].map((cycle) => ({ cycle, open: true, rows: 0, siteKind: "idle" as SiteKind })) };
    }),
    neighbours: [],
    hops: [],
    plans: [],
    feed: { lines: [], cursor: 0 },
  };
}
