/**
 * The hop between real tile rooms and the real W (WP-8; docs/HEX_WORLD.md §7.6 «Сбои», plan WP-8 «Тесты»): the host's
 * rooms of apps/game-server (Match, GateSystem, HopDriver, arrivals) talk to the web's routes app/api/raids/hop/*
 * through the host's own client (net/web-api.ts: the HMAC, the answer parsing, 409 vs no answer) — `fetch` is routed in
 * process to the route handlers on the package's test database, and a fault is injected on any call: W down, the
 * request lost before W, the answer lost after W applied it. The in-memory W of the host's tests (game-server
 * world/fake-w.ts) and Postgres W (lib/inventory/hop.ts) answer the same scenarios here and there: this file keeps the
 * two from drifting apart. After every scenario: no uid on two living raiders at any tick, every carried uid's row in
 * the room that carries it (H2), every uid of the session in exactly one place at the end, the nightly transit check
 * clean.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_8_gates_hop \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/inventory/hop-rooms.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  EVAC,
  GATE,
  HOP,
  NEWBIE,
  PROTOCOL_V,
  TILE,
  hexLayout,
  mulberry32,
  tileCycleNow,
  worldMetaFile,
  type MapId,
  type MatchEndReport,
  type NeighbourState,
  type PlayerExitReport,
  type ShardOpenRequest,
  type TransitMsg,
} from "@extract/shared";
import { Match } from "../../../../game-server/src/sim/match.js";
import { carriedItems } from "../../../../game-server/src/sim/bag.js";
import { cloneItem, makeItem as simItem } from "../../../../game-server/src/sim/items.js";
import { onFungibleTaken } from "../../../../game-server/src/sim/found.js";
import { extractPlayer } from "../../../../game-server/src/sim/extraction.js";
import type { PlayerRuntime } from "../../../../game-server/src/sim/types.js";
import { HopDriver } from "../../../../game-server/src/world/hop.js";
import { arrive, newArrivalBook, type ArrivalBook, type ArrivalOutcome } from "../../../../game-server/src/world/arrivals.js";
import { postHopAbort, postHopArrive, postHopCommit, postHopCorrupt, postHopReserve } from "../../../../game-server/src/net/web-api.js";
import { TEST_DATABASE_URL, closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "./test-db";
import { addStack } from "./transition";
import { lockLoadout } from "./loadout";
import { applyEnd, applyExit, voidOrphans } from "./raids";
import { enterRaid, openTileRoom } from "./world";
import { hostAssignment } from "../world/assignment";
import { hexJoin } from "../lobby/join";
import { recordHeartbeat } from "../world/heartbeat";
import { transitCheck, transitMismatches } from "../admin/invariants/transit";
import { loadoutMatchCheck } from "../admin/invariants/loadout-match";
import { transitDetector } from "../integrity/detectors/events";

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.GAME_SERVER_HMAC_SECRET ??= "hop-rooms-test-secret-0123456789abcdef";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.SESSION_SECRET ??= "hop-rooms-test-session-secret-0123456789";
process.env.WORLD_HOSTS_PER_SERVER = "1";
/** The host's client posts here; the fetch below routes it to the route handlers. */
process.env.WEB_API_BASE_URL = "http://w.test";

type Handler = { POST: (req: Request) => Promise<Response> };
type Call = "reserve" | "commit" | "abort" | "arrive" | "corrupt";
const routes = {} as Record<Call, Handler>;
const { db, pool } = openTestDb();
const realFetch = globalThis.fetch;
const OFFSET = process.env.WORLD_DEV_CLOCK_OFFSET_MS;

const L = hexLayout();
const META = worldMetaFile("s1a")!;
const W_ID = "eu1";
const HOST = "eu1-h1";
const MIN = 60_000;
const TICK = 50;
/** As lib/inventory/hop.test.ts: 33 min into the 45-min grid — every room of these tests has 17+ min to its wipe. */
const NOW = (() => {
  const real = Date.now();
  const at = 33 * 60_000;
  return real - ((((real - at) % TILE.CYCLE_MS) + TILE.CYCLE_MS) % TILE.CYCLE_MS);
})();
const A = "1,0"; // T1
const B = "2,0"; // T2, a neighbour of A
const C = "1,-1"; // T1, a neighbour of A

// ---------------------------------------------------------------- W behind the host's client, with faults

type Fault = "drop_request" | "drop_answer";
interface FaultRule {
  call: Call;
  fault: Fault;
  left: number;
  match?: (body: Record<string, unknown>) => boolean;
}
interface CallLog {
  call: Call;
  /** W ran it (drop_request and W down: false). */
  applied: boolean;
  /** The host got the answer. */
  answered: boolean;
  code?: number;
}

/** One world: the wall clock, W's faults, the host's rooms (real Match + HopDriver + arrivals) on W's rooms. */
class World {
  readonly wall = { t: NOW };
  down = false;
  readonly faults: FaultRule[] = [];
  readonly calls: CallLog[] = [];
  readonly rooms = new Map<string, Room>();
  readonly transits = new Map<string, TransitMsg>();
  readonly denies: Array<{ userId: string; deny: string }> = [];
  readonly exits: PlayerExitReport[] = [];
  /** Users told their crossing closed (W closed the committed hop with B before the arrival: event hopSettled). */
  readonly settledOut = new Set<string>();
  /** Rooms whose host W must see as dead (no heartbeat). */
  readonly dead = new Set<string>();
  /** Rooms whose host process died: they step no more, their runtimes went with the process. */
  readonly crashed = new Set<string>();
  private readonly inflight = new Set<Promise<unknown>>();
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private timerSeq = 0;
  private nextBeat = 0;
  private seed = 11;

  fault(call: Call, fault: Fault, times = 1, match?: FaultRule["match"]): void {
    this.faults.push({ call, fault, left: times, match });
  }

  private take(call: Call, body: Record<string, unknown>): Fault | null {
    const i = this.faults.findIndex((f) => f.call === call && f.left > 0 && (!f.match || f.match(body)));
    if (i < 0) return null;
    const f = this.faults[i]!;
    if (--f.left <= 0) this.faults.splice(i, 1);
    return f.fault;
  }

  /** globalThis.fetch while a test runs: http://w.test/api/raids/hop/<call> → the route's POST, in process. */
  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.host !== "w.test") return realFetch(input, init);
    const call = url.pathname.replace(/^\/api\/raids\/hop\//, "") as Call;
    const route = routes[call];
    if (!route) throw new Error(`no route for ${url.pathname}`);
    const body = typeof init?.body === "string" ? init.body : "";
    const p = (async () => {
      const f = this.take(call, JSON.parse(body) as Record<string, unknown>);
      if (this.down || f === "drop_request") {
        this.calls.push({ call, applied: false, answered: false });
        throw new TypeError(`fetch failed (test: ${this.down ? "W down" : "the request lost"})`);
      }
      // W's clock (worldNow: Date.now() + the dev offset) is the test's wall clock.
      process.env.WORLD_DEV_CLOCK_OFFSET_MS = String(this.wall.t - Date.now());
      const res = await route.POST(new Request(url, { method: "POST", headers: init?.headers, body }));
      if (f === "drop_answer") {
        this.calls.push({ call, applied: true, answered: false, code: res.status });
        throw new TypeError("fetch failed (test: the answer lost)");
      }
      this.calls.push({ call, applied: true, answered: true, code: res.status });
      return res;
    })();
    this.inflight.add(p);
    void p.then(
      () => this.inflight.delete(p),
      () => this.inflight.delete(p),
    );
    return p;
  }) as typeof fetch;

  /** Every W call the host started has answered (or failed) and its continuation ran. */
  async settle(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      for (let k = 0; k < 8; k++) await new Promise((r) => setImmediate(r));
      if (this.inflight.size === 0) return;
      await Promise.allSettled([...this.inflight]);
    }
    throw new Error("W calls never settled");
  }

  async open(key: string): Promise<Room> {
    const t = L.byKey.get(key)!;
    const c = tileCycleNow(t.phase, NOW);
    const matchId = randomUUID();
    const m = new Match({
      roster: [],
      rng: mulberry32(this.seed++),
      mapId: t.mapId as MapId,
      mapSeed: 5,
      lootSeed: 99,
      newUid: () => randomUUID(),
      now: () => this.wall.t,
      strictLedger: true,
      envSeed: 1,
      weatherOverride: "clear",
      npcBrains: false,
      marauders: false,
      bosses: false,
      mode: "live",
      matchId,
      world: {
        cycleId: c.cycle,
        shard: 0,
        cycleStartsAt: c.startsAt,
        entryCloseMs: TILE.CYCLE_MS - TILE.LOBBY_ENTRY_CLOSE_MS,
        bossEvent: null,
        tile: { worldId: W_ID, key, tier: t.tier, siteKind: "idle", reopenEmpty: false, evacLeft: 0 },
      },
    });
    const req: ShardOpenRequest = {
      matchId,
      cycleId: c.cycle,
      shard: 0,
      roomId: `room-${key}`,
      mode: "live",
      mapId: t.mapId as ShardOpenRequest["mapId"],
      matchSeed: 7,
      startsAt: c.startsAt,
      entryClosesAt: c.lobbyCloseAt,
      endsAt: c.wipeAt,
      boss: null,
      nextBoss: null,
      serverId: HOST,
      instanceId: "inst-1",
      tile: { worldId: W_ID, tileKey: key, tileCycle: c.cycle, layoutId: "s1a", mapHash: META.tiles.find((x) => x.key === key)!.hash, siteKind: "idle", reopen: 0, reopenEmpty: false, protocolV: PROTOCOL_V, hostPath: "/h1" },
    };
    const r = await openTileRoom(db, req, new Date(NOW));
    assert.ok(r.ok, JSON.stringify(r));
    await db.execute(sql`update raids set ends_at = ${new Date(NOW + 30 * MIN)} where match_id = ${matchId}`);
    const driver = new HopDriver(m.gates, matchId, {
      reserve: postHopReserve,
      commit: postHopCommit,
      abort: postHopAbort,
      now: () => this.wall.t,
      setTimer: (fn, ms) => {
        const id = ++this.timerSeq;
        this.timers.push({ at: this.wall.t + ms, fn, id });
        return id;
      },
      clearTimer: (id) => {
        this.timers = this.timers.filter((x) => x.id !== id);
      },
    });
    m.gates.port = driver;
    m.step(0);
    m.drainEvents();
    const room: Room = { key, matchId, cycle: c.cycle, m, book: newArrivalBook(), driver };
    this.rooms.set(key, room);
    return room;
  }

  /** W's heartbeat of every live room and the host's neighbours (the assignment's view), every 2 s of the wall. */
  async beat(): Promise<void> {
    const live = [...this.rooms.values()].filter((r) => !this.dead.has(r.key) && !this.crashed.has(r.key) && !r.m.ended);
    if (live.length > 0) {
      await recordHeartbeat(db, {
        serverId: HOST,
        instanceId: "inst-1",
        worldId: W_ID,
        at: this.wall.t,
        rooms: live.map((r) => ({ matchId: r.matchId, tileKey: r.key, tileCycle: r.cycle, seatHolders: 0, humans: 0, bodies: 0, runtimesLeft: 400, stepP99: 3, bySide: {}, active: 0, asleep: false, evacLeft: EVAC.PAID_PER_CYCLE })),
      }, this.wall.t);
    }
    const ns: NeighbourState[] = [...this.rooms.values()].map((r) => ({
      key: r.key, alive: true, sealed: false, cycle: r.cycle, wipeAt: NOW + 30 * MIN, held: 0, cap: 24, protocolV: PROTOCOL_V, matchId: r.m.ended ? null : r.matchId, hostPath: "/h1",
    }));
    for (const r of this.rooms.values()) if (!this.crashed.has(r.key)) r.m.gates.setNeighbours(ns, this.wall.t);
  }

  /**
   * The host of room `key` dies (HW §7.6 «Сбои»): its room steps no more, and its next boot's void-orphans voids it at W
   * (the room's row moved to a host id of its own first, so only this room is voided).
   */
  async crash(key: string): Promise<void> {
    const r = this.room(key);
    r.driver.stop();
    this.crashed.add(key);
    const host = `eu1-crash-${key.replace(",", "_")}`;
    await db.execute(sql`update raids set server_id = ${host}, instance_id = 'inst-1', started = true where match_id = ${r.matchId}`);
    const v = await voidOrphans(db, { serverId: host, instanceId: "inst-2", bootedAt: this.wall.t }, new Date(this.wall.t));
    assert.deepEqual(v.voided, [r.matchId]);
  }

  room(key: string): Room {
    return this.rooms.get(key)!;
  }
  byMatch(matchId: string): Room | undefined {
    return [...this.rooms.values()].find((r) => r.matchId === matchId);
  }

  async tick(ms = TICK): Promise<void> {
    this.wall.t += ms;
    for (const r of this.rooms.values()) if (!r.m.ended && !this.crashed.has(r.key)) r.m.step(ms);
    const due = this.timers.filter((x) => x.at <= this.wall.t).sort((a, b) => a.at - b.at || a.id - b.id);
    this.timers = this.timers.filter((x) => x.at > this.wall.t);
    for (const t of due) t.fn();
    await this.settle();
    for (const r of this.rooms.values()) {
      if (this.crashed.has(r.key)) continue;
      for (const e of r.m.drainEvents()) {
        if (e.type === "transit") this.transits.set(e.userId, e.msg);
        else if (e.type === "hopSettled") this.settledOut.add(e.userId);
        else if (e.type === "exit") {
          this.exits.push(e.report);
          await applyExit(db, e.report, new Date(this.wall.t));
        } else if (e.type === "gate") this.denies.push({ userId: r.m.allRuntimes()[e.to]?.userId ?? "", deny: e.msg.deny });
      }
    }
    if (this.wall.t >= this.nextBeat) {
      this.nextBeat = this.wall.t + 2_000;
      await this.beat();
    }
    this.assertNoDuplicates();
  }

  async run(ms: number): Promise<void> {
    for (let t = 0; t < ms; t += TICK) await this.tick(TICK);
  }

  async until(cond: () => boolean, maxMs = 30_000, what = "condition"): Promise<void> {
    for (let t = 0; t < maxMs && !cond(); t += TICK) await this.tick(TICK);
    assert.ok(cond(), `${what} reached in time`);
  }

  /** raids/enter on W, then the room's admission (TileDirectory.runAdmission's addHuman). */
  async enter(key: string, p: Player): Promise<PlayerRuntime> {
    const r = this.room(key);
    const entryId = randomUUID();
    const res = await enterRaid(db, { matchId: r.matchId, entryId, userId: p.userId, loadoutId: p.loadoutId, atMs: MIN, targets: 0, bossAlive: false }, new Date(this.wall.t));
    assert.equal(res.status, "accepted", res.status === "rejected" ? res.reason : "");
    if (res.status !== "accepted") throw new Error("not admitted");
    p.entryId = entryId;
    return r.m.addHuman({
      entryId,
      userId: p.userId,
      nickname: p.nick,
      loadoutId: res.snapshot ? p.loadoutId : "",
      guest: res.guest,
      level: res.level,
      snapshot: res.snapshot,
      ...(res.gateFlags ? { gateFlags: res.gateFlags } : {}),
      ...(res.firstCrossing ? { firstCrossing: true } : {}),
      ...(res.guildId ? { guildId: res.guildId } : {}),
    });
  }

  /** C2S.GATE of `rt` in room `from` toward `to`, standing inside the gate's half-circle. */
  gate(rt: PlayerRuntime, from: string, to: string): void {
    const m = this.room(from).m;
    const v = m.gates.views.find((g) => g.to === to)!;
    const cx = m.map.shape!.cx;
    const cy = m.map.shape!.cy;
    const d = Math.hypot(cx - v.x, cy - v.y);
    rt.pub.x = v.x + ((cx - v.x) / d) * 120;
    rt.pub.y = v.y + ((cy - v.y) / d) * 120;
    m.gateStart(rt.id, v.slot, v.mapHash);
  }

  /** The transit ticket's join into B (TileDirectory.admitArrival → arrivals.arrive → POST hop/arrive). */
  join(userId: string, by: "client" | "server" = "client"): Promise<ArrivalOutcome> {
    const msg = this.transits.get(userId)!;
    const r = this.byMatch(msg.toMatch)!;
    return arrive(r.book, r.m, { hopId: msg.ticket.hopId!, entryId: msg.ticket.entryId!, matchId: msg.toMatch, by }, postHopArrive, postHopCorrupt);
  }

  rtIn(key: string, userId: string): PlayerRuntime | undefined {
    const rt = this.room(key).m.currentOf(userId);
    return rt?.pub.alive ? rt : undefined;
  }

  /** H1/H3: no uid on two living raiders (frozen ones included) across every room at once. */
  assertNoDuplicates(): void {
    const seen = new Map<string, string>();
    for (const r of this.rooms.values()) {
      if (this.crashed.has(r.key)) continue;
      for (const rt of r.m.allRuntimes()) {
        if (rt.isNpc || !rt.pub.alive) continue;
        for (const { item } of carriedItems(rt)) {
          if (!item.uid) continue;
          const at = `${r.key}/${rt.userId}`;
          assert.ok(!seen.has(item.uid), `uid ${item.uid} on two raiders: ${seen.get(item.uid)} and ${at}`);
          seen.set(item.uid, at);
        }
      }
    }
  }

  /** H2: every uid a living, unfrozen raider carries is in_raid in W in that raider's room. */
  async assertRowsFollowRooms(): Promise<void> {
    for (const r of this.rooms.values()) {
      if (r.m.ended || this.crashed.has(r.key)) continue;
      for (const rt of r.m.allRuntimes()) {
        if (rt.isNpc || !rt.pub.alive || rt.transit) continue;
        for (const { item } of carriedItems(rt)) {
          if (!item.uid) continue;
          const row = await itemRow(item.uid);
          if (!row) continue;
          assert.deepEqual({ state: row.state, match_id: row.match_id }, { state: "in_raid", match_id: r.matchId }, `${item.def} ${item.uid} of ${rt.userId} in ${r.key}`);
        }
      }
    }
  }

  /** A's wipe: the end report (with `inflight`) to W; the answer's transit tickets. */
  async wipe(key: string): Promise<{ report: MatchEndReport; transit: string[] }> {
    const r = this.room(key);
    r.driver.stop();
    r.m.wipe();
    await this.settle();
    for (const e of r.m.drainEvents()) {
      if (e.type === "exit") {
        this.exits.push(e.report);
        await applyExit(db, e.report, new Date(this.wall.t));
      }
    }
    const report = r.m.report!;
    const end = await applyEnd(db, report, new Date(this.wall.t));
    assert.notEqual(end.status, "voided");
    return { report, transit: (end.transit ?? []).map((t) => t.userId) };
  }
}

interface Room {
  key: string;
  matchId: string;
  cycle: number;
  m: Match;
  book: ArrivalBook;
  driver: HopDriver;
}

interface Player {
  userId: string;
  nick: string;
  uids: string[];
  loadoutId: string;
  entryId: string;
}

/** A veteran (NEWBIE.RAIDS counted raids) with a rifle, armor_2, backpack_1 and 60 light ammo, locked. */
async function player(): Promise<Player> {
  const nick = `p${randomUUID().slice(0, 8)}`;
  const userId = await makeUser(db, nick);
  const rifle = await makeItem(db, { def: "rifle", rarity: 1, ownerId: userId, lockRaids: 2 });
  const armor = await makeItem(db, { def: "armor_2", rarity: 1, dur: 90, ownerId: userId });
  const bp = await makeItem(db, { def: "backpack_1", rarity: 0, ownerId: userId });
  await db.transaction((tx) => addStack(tx, userId, "ammo_light", 100));
  const lock = await lockLoadout(db, userId, [
    { key: "w1", itemId: rifle, def: "rifle", qty: 1 },
    { key: "armor", itemId: armor, def: "armor_2", qty: 1 },
    { key: "bp", itemId: bp, def: "backpack_1", qty: 1 },
    { key: "p0", def: "ammo_light", qty: 60 },
  ]);
  assert.ok(lock.ok, JSON.stringify(lock));
  for (let i = 0; i < NEWBIE.RAIDS; i++) {
    await db.execute(sql`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at)
      values (${randomUUID()}, ${randomUUID()}, ${userId}, 'extract', '{"firstRaid": 4}'::jsonb, ${10 * MIN}, ${new Date(NOW - 86_400_000)})`);
  }
  return { userId, nick, uids: [rifle, armor, bp], loadoutId: lock.ok ? lock.loadoutId : "", entryId: "" };
}

async function itemRow(id: string): Promise<{ state: string; match_id: string | null; owner_id: string | null } | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  const r = await db.execute<{ state: string; match_id: string | null; owner_id: string | null }>(sql`select state, match_id, owner_id from items where id = ${id}`);
  return r.rows[0];
}
async function hopRows(entryId: string): Promise<Array<{ state: string; reason: string | null }>> {
  const r = await db.execute<{ state: string; reason: string | null }>(sql`select state, reason from raid_hops where entry_id = ${entryId} order by reserved_at`);
  return r.rows.map((x) => ({ ...x }));
}
async function entryOf(entryId: string): Promise<{ status: string; match_id: string; leg_no: number }> {
  const r = await db.execute<{ status: string; match_id: string; leg_no: number }>(sql`select status, match_id, leg_no from raid_entries where entry_id = ${entryId}`);
  return { ...r.rows[0]! };
}
/** Every uid of the player in one place: back in its owner's stash (in_stash) or gone (lost_pool / destroyed) — never in_raid. */
async function settledOnce(p: Player, want?: "in_stash" | "destroyed"): Promise<void> {
  for (const id of p.uids) {
    const row = (await itemRow(id))!;
    assert.notEqual(row.state, "in_raid", `${id} still in a raid after the session ended`);
    if (want) assert.equal(row.state, want, `${id}`);
    if (row.state === "in_stash") assert.equal(row.owner_id, p.userId);
  }
  const exits = await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_exits where entry_id = ${p.entryId}`);
  assert.ok(exits.rows[0]!.n <= 1, "H4: one exit row per session");
}
/** The nightly checks on W's rows: transit conservation (invariant, A-13 detector) and loadout = entry room. */
async function nightlyClean(): Promise<void> {
  assert.deepEqual(await transitMismatches(db, new Date(0)), []);
  const tc = await db.transaction((tx) => transitCheck.run(tx));
  assert.equal(tc.count, 0, tc.sample.join(", "));
  const lm = await db.transaction((tx) => loadoutMatchCheck.run(tx));
  assert.equal(lm.count, 0, lm.sample.join(", "));
  const run = await transitDetector.run({ db, now: new Date(), seasonId: "s", seasonEndsAt: null, rosterLockAt: null });
  const r = Array.isArray(run) ? { drafts: run, status: "ok" } : { status: "ok", ...run };
  assert.equal(r.status, "ok");
  assert.equal(r.drafts.length, 0, "no transit_conservation flag");
}

let world: World;
async function newWorld(keys: string[]): Promise<World> {
  const w = new World();
  world = w;
  globalThis.fetch = w.fetch;
  const a = await hostAssignment(db, { host: HOST, world: W_ID, digest: META.worldDigest }, NOW);
  assert.ok(a.ok);
  for (const k of keys) await w.open(k);
  await w.beat();
  return w;
}

before(async () => {
  await lockTestDb(pool);
  // Imported only now: db/client.ts builds its pool from DATABASE_URL at import time.
  routes.reserve = await import("../../app/api/raids/hop/reserve/route");
  routes.commit = await import("../../app/api/raids/hop/commit/route");
  routes.abort = await import("../../app/api/raids/hop/abort/route");
  routes.arrive = await import("../../app/api/raids/hop/arrive/route");
  routes.corrupt = await import("../../app/api/raids/hop/corrupt/route");
});
after(async () => {
  globalThis.fetch = realFetch;
  if (OFFSET === undefined) delete process.env.WORLD_DEV_CLOCK_OFFSET_MS;
  else process.env.WORLD_DEV_CLOCK_OFFSET_MS = OFFSET;
  const appPool = (globalThis as { pool?: { end(): Promise<void> } }).pool;
  await appPool?.end();
  await closeTestDb(pool);
});
beforeEach(async () => {
  globalThis.fetch = realFetch;
  await resetDb(db);
  await db.execute(sql`truncate table chat_messages, chat_channel_settings restart identity`);
});

describe("real rooms × real W, a fault at every step (HW §7.6 «Сбои»)", () => {
  test("T1 → T2 → T1 → extract: every W call answered once, the gear in the stash, one exit, the nightly checks clean", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.gate(rt, A, B);
    await w.until(() => w.transits.has(p.userId), GATE.CHANNEL_MS + 2_000, "TRANSIT");
    assert.equal(rt.hopped, true);
    assert.deepEqual(await entryOf(p.entryId), { status: "active", match_id: w.room(B).matchId, leg_no: 1 });
    assert.equal(await w.join(p.userId), "here");
    const inB = w.rtIn(B, p.userId)!;
    assert.ok(inB);
    await w.assertRowsFollowRooms();
    await w.run(GATE.COOLDOWN_MS + 500);
    w.gate(inB, B, A);
    await w.until(() => w.transits.get(p.userId)?.toMatch === w.room(A).matchId, GATE.CHANNEL_MS + 2_000, "TRANSIT back");
    assert.equal(await w.join(p.userId), "here");
    const back = w.rtIn(A, p.userId)!;
    assert.equal(back.legNo, 2);
    await w.assertRowsFollowRooms();
    extractPlayer(w.room(A).m, back);
    await w.tick();
    assert.equal(w.exits.length, 1);
    assert.deepEqual(await hopRows(p.entryId), [{ state: "arrived", reason: null }, { state: "arrived", reason: null }]);
    const legs = await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_legs where entry_id = ${p.entryId}`);
    assert.equal(legs.rows[0]!.n, 3);
    assert.equal(w.calls.filter((c) => c.call === "reserve").length, 2);
    assert.equal(w.calls.filter((c) => c.call === "commit").length, 2);
    assert.equal(w.calls.filter((c) => c.call === "arrive").length, 2);
    await settledOnce(p, "in_stash");
    await nightlyClean();
  });

  test("a tile key and the session's junk finds cross the real W as they are: the key opens its own room on a return within the cycle, the extract counts junk found three legs earlier (plan WP-8 «От WP-7», GS P-2)", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const mA = w.room(A).m;
    const mB = w.room(B).m;
    /** One crossing of the raider's runtime `rt` from `from` to `to`, joined; the runtime in `to`. */
    const cross = async (rt: PlayerRuntime, from: string, to: string): Promise<PlayerRuntime> => {
      w.transits.delete(p.userId);
      w.gate(rt, from, to);
      await w.until(() => w.transits.get(p.userId)?.toMatch === w.room(to).matchId, GATE.CHANNEL_MS + 2_000, `TRANSIT ${from} → ${to}`);
      assert.equal(await w.join(p.userId), "here");
      await w.run(GATE.COOLDOWN_MS + 500);
      return w.rtIn(to, p.userId)!;
    };
    const rt = await w.enter(A, p);
    // Found in A: 3 bolts out of a container (the room's FoundBook).
    rt.self.slots.set("p2", cloneItem(simItem("junk_bolts", { qty: 3 })));
    onFungibleTaken(rt, "junk_bolts", 3, "game");
    const inB = await cross(rt, A, B);
    // B's own key (T2: one locked room), as a container gives it out.
    const l = mB.objectives.locks[0]!;
    const ref = mB.objectives.keyRef(l);
    assert.equal(ref, `${B}@${w.room(B).cycle}#${l.id}`);
    const key = cloneItem(simItem(l.key, { ref }));
    inB.self.slots.set("p1", key);
    mB.objectives.onKeysSeen([key]);
    const inA = await cross(inB, B, A);
    assert.equal([...inA.self.slots.values()].find((i) => i.def === l.key)?.ref, ref, "the key kept its ref through W");
    assert.equal(mA.objectives.lockOfKey(l.key, ref), null, "junk on another tile");
    const back = await cross(inA, A, B);
    assert.ok(mB.objectives.hasKey(back, l), "back on its tile in its cycle: the key opens its room");
    const home = await cross(back, B, A);
    extractPlayer(mA, home);
    await w.tick();
    const ex = w.exits.at(-1)!;
    assert.equal(ex.legNo, 4);
    assert.equal(ex.extracted.filter((x) => x.def === "junk_bolts").reduce((n, x) => n + (x.foundQty ?? 0), 0), 3, "found on leg 0, counted at the exit of leg 4");
    const stored = await db.execute<{ report: PlayerExitReport }>(sql`select report from raid_exits where entry_id = ${p.entryId}`);
    assert.equal(stored.rows[0]!.report.extracted.find((x) => x.def === "junk_bolts")?.foundQty, 3, "W keeps the find marks");
    await settledOnce(p, "in_stash");
    await nightlyClean();
  });

  test("the reserve is lost before W: the channel gives up, the abort leaves a tombstone, the raider keeps everything in A", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.fault("reserve", "drop_request");
    w.gate(rt, A, B);
    await w.run(GATE.CHANNEL_MS + HOP.RESERVE_WAIT_MS + 2_000);
    assert.equal(rt.gate ?? null, null);
    assert.equal(rt.transit ?? null, null);
    assert.equal(rt.pub.alive, true);
    assert.ok(w.denies.some((d) => d.userId === p.userId && d.deny === "busy"));
    assert.deepEqual(await hopRows(p.entryId), [{ state: "aborted", reason: "tombstone" }], "W saw only the abort: a tombstone");
    await w.assertRowsFollowRooms();
    // The next try crosses.
    await w.run(1_000);
    w.gate(rt, A, B);
    await w.until(() => w.transits.has(p.userId), GATE.CHANNEL_MS + 2_000, "TRANSIT");
    assert.equal(await w.join(p.userId), "here");
    await w.assertRowsFollowRooms();
  });

  test("the reserve's answer is lost: W holds the seat, the channel gives up and its abort returns it", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.fault("reserve", "drop_answer");
    w.gate(rt, A, B);
    await w.run(GATE.CHANNEL_MS + HOP.RESERVE_WAIT_MS + 2_000);
    assert.equal(rt.transit ?? null, null);
    assert.equal(rt.pub.alive, true);
    assert.deepEqual(await hopRows(p.entryId), [{ state: "aborted", reason: "abort" }]);
    const claims = await db.execute<{ n: number }>(sql`select count(*)::int as n from seat_claims where entry_id = ${p.entryId} and kind = 'hop'`);
    assert.equal(claims.rows[0]!.n, 0, "the seat in B is free again");
    await w.assertRowsFollowRooms();
  });

  test("the commit is lost twice: the retries land it once — one committed hop, the gear journaled once", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.fault("commit", "drop_request", 2);
    w.gate(rt, A, B);
    await w.until(() => w.transits.has(p.userId), GATE.CHANNEL_MS + HOP.ABORT_AFTER_MS, "TRANSIT");
    assert.ok(w.calls.filter((c) => c.call === "commit").length >= 3);
    const hopId = w.transits.get(p.userId)!.ticket.hopId!;
    const ev = await db.execute<{ n: number }>(sql`select count(*)::int as n from item_events where ref_id = ${hopId} and reason = 'hop'`);
    assert.equal(ev.rows[0]!.n, 3);
    assert.equal(await w.join(p.userId), "here");
    await w.assertRowsFollowRooms();
  });

  test("the commit's answer is always lost: the abort answers with the commit — the raider goes to B, never unfreezes in A", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.fault("commit", "drop_answer", 99);
    w.gate(rt, A, B);
    await w.until(() => w.transits.has(p.userId), GATE.CHANNEL_MS + HOP.ABORT_AFTER_MS + 6_000, "TRANSIT via the abort");
    assert.equal(rt.hopped, true);
    assert.ok(w.calls.filter((c) => c.call === "commit" && c.applied).length >= 2, "commit retried (W applied it once, then answered the repeat)");
    assert.ok(w.calls.some((c) => c.call === "abort" && c.answered), "the abort got the stored answer");
    assert.equal(w.denies.filter((d) => d.userId === p.userId && d.deny === "failed").length, 0);
    const hopId = w.transits.get(p.userId)!.ticket.hopId!;
    const ev = await db.execute<{ n: number }>(sql`select count(*)::int as n from item_events where ref_id = ${hopId} and reason = 'hop'`);
    assert.equal(ev.rows[0]!.n, 3, "moved once");
    assert.equal(await w.join(p.userId), "here");
    await w.assertRowsFollowRooms();
  });

  test("W down for longer than ABORT_AFTER_MS during the freeze: frozen and safe; W back — aborted, the raider at the gate with everything", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.gate(rt, A, B);
    await w.until(() => rt.gate?.reserve === "ok", GATE.CHANNEL_MS, "reserved");
    w.down = true;
    await w.until(() => !!rt.transit, GATE.CHANNEL_MS, "frozen");
    await w.run(HOP.ABORT_AFTER_MS + 2_000);
    assert.ok(rt.transit, "still frozen: only an answer unfreezes");
    assert.ok(w.calls.some((c) => c.call === "abort"));
    w.down = false;
    await w.until(() => !rt.transit, 6_000, "unfrozen");
    assert.equal(rt.pub.alive, true);
    assert.ok(w.denies.some((d) => d.userId === p.userId && d.deny === "failed"));
    assert.deepEqual((await hopRows(p.entryId)).map((h) => h.state), ["aborted"]);
    await w.assertRowsFollowRooms();
  });

  test("a commit past RESERVE_TTL_MS → 409 expired: the raider stands at the gate again with everything", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.fault("commit", "drop_request", 1);
    w.gate(rt, A, B);
    await w.until(() => !!rt.transit, GATE.CHANNEL_MS + 1_000, "frozen");
    await db.execute(sql`update raid_hops set reserved_at = reserved_at - ${`${HOP.RESERVE_TTL_MS} milliseconds`}::interval where entry_id = ${p.entryId}`);
    await w.until(() => !rt.transit, 4_000, "unfrozen");
    assert.deepEqual((await hopRows(p.entryId)).map((h) => h.state), ["expired"]);
    assert.equal(rt.pub.alive, true);
    await w.assertRowsFollowRooms();
  });

  test("host B dead between reserve and commit → 409, the raider in A loses nothing", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.gate(rt, A, B);
    await w.until(() => rt.gate?.reserve === "ok", GATE.CHANNEL_MS, "reserved");
    w.dead.add(B);
    await db.execute(sql`update room_heartbeats set at = ${new Date(w.wall.t - 10 * MIN)} where match_id = ${w.room(B).matchId}`);
    await w.until(() => w.denies.some((d) => d.userId === p.userId && d.deny === "failed"), GATE.CHANNEL_MS + 2_000, "Gate failed");
    assert.equal(rt.transit ?? null, null);
    assert.equal(rt.pub.alive, true);
    assert.equal((await entryOf(p.entryId)).match_id, w.room(A).matchId);
    await w.assertRowsFollowRooms();
  });

  test("the arrive's answer is lost: W marked it arrived; B asks again and gets the snapshot — placed once (п. 562)", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.gate(rt, A, B);
    await w.until(() => w.transits.has(p.userId), GATE.CHANNEL_MS + 2_000, "TRANSIT");
    w.fault("arrive", "drop_answer");
    assert.equal(await w.join(p.userId), "unavailable");
    assert.deepEqual((await hopRows(p.entryId)).map((h) => h.state), ["arrived"], "W applied it");
    assert.equal(w.rtIn(B, p.userId), undefined);
    const rB = w.room(B);
    assert.equal(rB.book.unanswered.size, 1);
    // The room's own retry (TileDirectory on the next assignment) and the client's join in one tick.
    const [hopId, entryId] = [...rB.book.unanswered][0]!;
    const [x, y] = await Promise.all([
      arrive(rB.book, rB.m, { hopId, entryId, matchId: rB.matchId, by: "server" }, postHopArrive, postHopCorrupt),
      w.join(p.userId, "client"),
    ]);
    assert.deepEqual([x, y], ["here", "here"]);
    assert.equal(rB.m.allRuntimes().filter((r) => r.userId === p.userId).length, 1);
    await w.assertRowsFollowRooms();
    // Out on T2's paid extract is not possible without a flare: MIA at B's wipe — the gear gone once, not twice.
    await w.run(500);
    const { report } = await w.wipe(B);
    assert.ok(report.participants.some((x) => x.userId === p.userId));
    await settledOnce(p);
    await nightlyClean();
  });

  test("double arrive (client and server) in one tick: one runtime, one W arrive", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.gate(rt, A, B);
    await w.until(() => w.transits.has(p.userId), GATE.CHANNEL_MS + 2_000, "TRANSIT");
    const [a, b] = await Promise.all([w.join(p.userId, "client"), w.join(p.userId, "server")]);
    assert.deepEqual([a, b], ["here", "here"]);
    assert.equal(w.room(B).m.allRuntimes().filter((r) => r.userId === p.userId).length, 1);
    assert.equal(w.calls.filter((c) => c.call === "arrive").length, 1);
  });

  test("A's wipe with one hop committed (answer lost) and one reserved (commit lost): the ticket in the end's answer, MIA by the leg", async () => {
    const w = await newWorld([A, B]);
    const p1 = await player();
    const p2 = await player();
    const r1 = await w.enter(A, p1);
    const r2 = await w.enter(A, p2);
    // p1: W commits, every answer to A is lost (commit and abort). p2: the commits never reach W.
    w.fault("commit", "drop_answer", 99, (b) => (b as { snapshot: { userId: string } }).snapshot.userId === p1.userId);
    w.fault("abort", "drop_answer", 99, (b) => (b as { entryId: string }).entryId === p1.entryId);
    w.fault("commit", "drop_request", 99, (b) => (b as { snapshot: { userId: string } }).snapshot.userId === p2.userId);
    w.gate(r1, A, B);
    w.gate(r2, A, B);
    await w.until(() => !!r1.transit && !!r2.transit, GATE.CHANNEL_MS + 1_000, "both frozen");
    await w.run(2_000);
    const { report, transit } = await w.wipe(A);
    assert.deepEqual(report.inflight!.map((h) => h.userId).sort(), [p1.userId, p2.userId].sort());
    assert.deepEqual(transit, [p1.userId], "the committed hop's ticket in the end's answer (A sends TRANSIT, not WIPED)");
    const e2 = await entryOf(p2.entryId);
    assert.equal(e2.status, "exited", "p2: MIA by its leg (W answered recently, not a void)");
    await settledOnce(p2, "destroyed");
    assert.deepEqual(await entryOf(p1.entryId), { status: "active", match_id: w.room(B).matchId, leg_no: 1 });
    for (const id of p1.uids) assert.equal((await itemRow(id))!.match_id, w.room(B).matchId);
    assert.deepEqual(w.room(A).m.ledgerGaps(), []);
    await nightlyClean();
  });
});

describe("a host crash at every step (real rooms × real W, HW §7.6 «Сбои»)", () => {
  /** The rejoin of the player's session (POST /api/world/join {rejoinOnly}) by its last hop's state. */
  const rejoin = (p: Player, at: number) => hexJoin(db, { kind: "user", userId: p.userId, nickname: p.nick }, { protocolV: PROTOCOL_V, rejoinOnly: true }, at);

  for (const point of ["channel", "frozen"] as const) {
    test(`A's host dies after the reserve, before any commit (${point === "channel" ? "in the channel" : "frozen, every commit lost"}): void of A — the gear back, the find lost, the hop expired, nothing in B`, async () => {
      const w = await newWorld([A, B]);
      const p = await player();
      const rt = await w.enter(A, p);
      const mA = w.room(A).m;
      // A find in A: a Worn field find (no row at W until a commit would create one).
      const find = mA.mint.field({ def: "pistol", rarity: 1, dur: 50 });
      mA.mint.onPick(rt, find);
      rt.self.slots.set("w2", cloneItem(find));
      if (point === "frozen") w.fault("commit", "drop_request", 99);
      w.gate(rt, A, B);
      await w.until(() => rt.gate?.reserve === "ok", GATE.CHANNEL_MS, "reserved");
      if (point === "frozen") {
        await w.until(() => !!rt.transit, GATE.CHANNEL_MS + 1_000, "frozen");
        await w.run(500);
        assert.ok(rt.transit);
      }
      assert.deepEqual((await hopRows(p.entryId)).map((h) => h.state), ["reserved"]);
      await w.crash(A);
      // HW §7.6 «Сбои» «Хост A упал до commit»: void-orphans A — the gear in A back, the finds lost; the hop expires.
      assert.deepEqual((await hopRows(p.entryId)).map((h) => h.state), ["expired"]);
      assert.equal((await entryOf(p.entryId)).status, "voided");
      await settledOnce(p, "in_stash");
      assert.equal(await itemRow(find.uid), undefined, "the find is lost: it never got a row");
      const claims = await db.execute<{ n: number }>(sql`select count(*)::int as n from seat_claims where entry_id = ${p.entryId} and kind = 'hop'`);
      assert.equal(claims.rows[0]!.n, 0, "the seat in B is free again");
      const j = await rejoin(p, w.wall.t);
      assert.equal(j.ok, false, "nothing to rejoin");
      await w.run(500);
      assert.equal(w.room(B).m.allRuntimes().some((r) => r.userId === p.userId), false, "nothing placed in B");
      await nightlyClean();
    });
  }

  test("B's end closes a hop committed out of a still-frozen A (every answer to A lost): A's next call answers `settled` — the raider leaves A, no ticket, never back at the gate (п. 570)", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.fault("commit", "drop_answer", 99);
    w.fault("abort", "drop_answer", 99);
    w.gate(rt, A, B);
    await w.until(() => !!rt.transit, GATE.CHANNEL_MS + 1_000, "frozen");
    await w.run(200);
    assert.deepEqual((await hopRows(p.entryId)).map((h) => h.state), ["committed"]);
    await w.wipe(B);
    assert.deepEqual(await hopRows(p.entryId), [{ state: "arrived", reason: "mia_unarrived" }], "B's end: MIA, the hop closed");
    assert.ok(rt.transit, "A still waits, frozen");
    w.faults.length = 0;
    await w.until(() => !rt.transit, HOP.ABORT_AFTER_MS + 6_000, "let go");
    assert.equal(rt.hopped, true);
    assert.equal(rt.pub.alive, false);
    assert.equal(w.transits.has(p.userId), false, "no ticket into the ended room");
    assert.ok(w.settledOut.has(p.userId), "the client is told its raid is over");
    assert.equal(w.denies.some((d) => d.userId === p.userId && d.deny === "failed"), false, "never back at the gate");
    await settledOnce(p, "destroyed");
    const { transit } = await w.wipe(A);
    assert.deepEqual(transit, []);
    assert.deepEqual(w.room(A).m.ledgerGaps(), []);
    await nightlyClean();
  });

  test("A's host dies after W committed (every answer lost): the void of A leaves the session in B; the rejoin's transit ticket places it once", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.fault("commit", "drop_answer", 99);
    w.gate(rt, A, B);
    await w.until(() => !!rt.transit, GATE.CHANNEL_MS + 1_000, "frozen");
    await w.run(200);
    assert.deepEqual((await hopRows(p.entryId)).map((h) => h.state), ["committed"]);
    await w.crash(A);
    assert.deepEqual(await entryOf(p.entryId), { status: "active", match_id: w.room(B).matchId, leg_no: 1 }, "the void of A never touches a session the commit moved");
    for (const id of p.uids) assert.equal((await itemRow(id))!.match_id, w.room(B).matchId);
    const j = await rejoin(p, w.wall.t);
    assert.ok(j.ok && j.body.matchId === w.room(B).matchId && !!j.body.ticket.hopId, `committed → a transit ticket into B (${JSON.stringify(j.ok ? j.body.ticket : j)})`);
    const t = j.ok ? j.body.ticket : null;
    const rB = w.room(B);
    const go = () => arrive(rB.book, rB.m, { hopId: t!.hopId!, entryId: t!.entryId!, matchId: t!.matchId!, by: "client" }, postHopArrive, postHopCorrupt);
    assert.equal(await go(), "here");
    assert.equal(await go(), "here");
    assert.equal(rB.m.allRuntimes().filter((r) => r.userId === p.userId).length, 1);
    assert.equal(w.calls.filter((c) => c.call === "arrive").length, 1);
    await w.assertRowsFollowRooms();
    await w.run(500);
    await w.wipe(B);
    await settledOnce(p, "destroyed");
    await nightlyClean();
  });

  test("A's host dies after the commit and nobody comes back: the assignment lists the hop with W's commit time; past ARRIVE_GRACE_MS B claims it (by: server)", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.fault("commit", "drop_answer", 99);
    w.gate(rt, A, B);
    await w.until(() => !!rt.transit, GATE.CHANNEL_MS + 1_000, "frozen");
    await w.run(200);
    await w.crash(A);
    const hopsNow = async () => {
      const a = await hostAssignment(db, { host: HOST, world: W_ID, digest: META.worldDigest }, w.wall.t);
      assert.ok(a.ok);
      return a.ok ? a.body.hops : [];
    };
    const [h] = await hopsNow();
    assert.ok(h && h.state === "committed" && h.toMatch === w.room(B).matchId && h.committedAt !== null);
    assert.ok(w.wall.t - h.committedAt! < HOP.ARRIVE_GRACE_MS, "not yet: the client may still come");
    await w.run(HOP.ARRIVE_GRACE_MS);
    assert.ok(w.wall.t - h.committedAt! >= HOP.ARRIVE_GRACE_MS);
    const rB = w.room(B);
    assert.equal(await arrive(rB.book, rB.m, { hopId: h.hopId, entryId: h.entryId, matchId: h.toMatch, by: "server" }, postHopArrive, postHopCorrupt), "here");
    const body = w.rtIn(B, p.userId)!;
    assert.equal(body.connected, false, "a body without a client");
    const by = await db.execute<{ arrived_by: string }>(sql`select arrived_by from raid_hops where hop_id = ${h.hopId}`);
    assert.equal(by.rows[0]!.arrived_by, "server");
    assert.deepEqual(await hopsNow(), [], "closed for the assignment");
    const j = await rejoin(p, w.wall.t);
    assert.ok(j.ok && j.body.matchId === rB.matchId && !j.body.ticket.hopId, "arrived → a plain rejoin into B");
    await w.wipe(B);
    await settledOnce(p, "destroyed");
    await nightlyClean();
  });

  test("B's host dies between W's arrive (arrived, the answer lost) and the placement: void of B — the gear back in the stash, nothing placed", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.gate(rt, A, B);
    await w.until(() => w.transits.has(p.userId), GATE.CHANNEL_MS + 2_000, "TRANSIT");
    w.fault("arrive", "drop_answer");
    assert.equal(await w.join(p.userId), "unavailable");
    assert.deepEqual((await hopRows(p.entryId)).map((h) => h.state), ["arrived"]);
    await w.crash(B);
    assert.equal((await entryOf(p.entryId)).status, "voided");
    await settledOnce(p, "in_stash");
    const j = await rejoin(p, w.wall.t);
    assert.equal(j.ok, false, "nothing to rejoin");
    await nightlyClean();
  });

  test("B's host dies after the commit, before any arrive: the hop closes (room_void), the gear back; A's wipe hands out no ticket", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.gate(rt, A, B);
    await w.until(() => w.transits.has(p.userId), GATE.CHANNEL_MS + 2_000, "TRANSIT");
    await w.crash(B);
    assert.deepEqual(await hopRows(p.entryId), [{ state: "arrived", reason: "room_void" }]);
    assert.equal((await entryOf(p.entryId)).status, "voided");
    await settledOnce(p, "in_stash");
    const { transit } = await w.wipe(A);
    assert.deepEqual(transit, []);
    await nightlyClean();
  });

  test("B wipes before it asked again after a lost arrive answer: void — the gear back, not MIA (п. 563)", async () => {
    const w = await newWorld([A, B]);
    const p = await player();
    const rt = await w.enter(A, p);
    w.gate(rt, A, B);
    await w.until(() => w.transits.has(p.userId), GATE.CHANNEL_MS + 2_000, "TRANSIT");
    w.fault("arrive", "drop_answer");
    assert.equal(await w.join(p.userId), "unavailable");
    const { report } = await w.wipe(B);
    assert.equal(report.entries!.includes(p.entryId), false);
    assert.equal((await entryOf(p.entryId)).status, "voided");
    await settledOnce(p, "in_stash");
    const ex = await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_exits where entry_id = ${p.entryId}`);
    assert.equal(ex.rows[0]!.n, 0);
    await nightlyClean();
  });
});

describe("soak (real rooms × real W)", () => {
  test("random hops between three rooms with random faults: no uid on two raiders at any tick, every uid ends in exactly one place", async () => {
    const w = await newWorld([A, B, C]);
    const rng = mulberry32(Number(process.env.HOP_SOAK_SEED ?? 808));
    const players: Player[] = [];
    for (let i = 0; i < 10; i++) {
      const p = await player();
      await w.enter(rng() < 0.5 ? A : C, p);
      players.push(p);
    }
    const nbr: Record<string, string[]> = { [A]: [B, C], [B]: [A], [C]: [A] };
    const pendingJoin = new Map<string, number>();
    for (let step = 0; step < 1_500; step++) {
      if (rng() < 0.015) w.fault((["reserve", "commit", "abort", "arrive"] as const)[Math.floor(rng() * 4)]!, rng() < 0.5 ? "drop_request" : "drop_answer", 1 + Math.floor(rng() * 3));
      if (!w.down && rng() < 0.003) w.down = true;
      else if (w.down && rng() < 0.03) w.down = false;
      for (const p of players) {
        const t = w.transits.get(p.userId);
        if (t && !pendingJoin.has(p.userId) && !w.byMatch(t.toMatch)!.m.currentOf(p.userId)?.pub.alive) pendingJoin.set(p.userId, w.wall.t + Math.floor(rng() * 6_000));
        const at = pendingJoin.get(p.userId);
        if (at !== undefined && w.wall.t >= at) {
          const r = await w.join(p.userId, rng() < 0.3 ? "server" : "client");
          if (r !== "unavailable") pendingJoin.delete(p.userId);
          if (r === "here") w.transits.delete(p.userId);
        }
        for (const key of [A, B, C]) {
          const rt = w.rtIn(key, p.userId);
          if (!rt || rt.gate || rt.transit || rt.self.gateReadyAt > w.room(key).m.clock) continue;
          if (rng() < 0.03) w.gate(rt, key, nbr[key]![Math.floor(rng() * nbr[key]!.length)]!);
        }
      }
      await w.tick(100);
      if (step % 100 === 99) await w.assertRowsFollowRooms();
    }
    w.down = false;
    w.faults.length = 0;
    await w.run(HOP.ABORT_AFTER_MS + 4_000);
    for (const p of players) if (w.transits.has(p.userId)) await w.join(p.userId, "server");
    for (const r of w.rooms.values()) {
      for (const [hopId, entryId] of [...r.book.unanswered]) await arrive(r.book, r.m, { hopId, entryId, matchId: r.matchId, by: "server" }, postHopArrive, postHopCorrupt);
    }
    await w.assertRowsFollowRooms();
    // Everyone still on a map leaves: extract on T1, the rest at the wipes.
    for (const key of [A, C]) {
      const m = w.room(key).m;
      for (const rt of [...m.allRuntimes()]) if (!rt.isNpc && rt.pub.alive && !rt.transit) extractPlayer(m, rt);
    }
    await w.tick();
    for (const key of [A, B, C]) {
      await w.wipe(key);
      assert.deepEqual(w.room(key).m.ledgerGaps(), [], `${key}: every uid resolved once`);
    }
    for (const p of players) await settledOnce(p);
    const hops = await db.execute<{ state: string; n: number }>(sql`select state, count(*)::int as n from raid_hops group by state`);
    const by = Object.fromEntries(hops.rows.map((x) => [x.state, Number(x.n)]));
    const lost = w.calls.filter((c) => !c.answered).length;
    console.log(`[soak] hops by state ${JSON.stringify(by)}; W calls ${w.calls.length}, ${lost} without an answer (${w.calls.filter((c) => c.applied && !c.answered).length} applied, answer lost)`);
    assert.ok((by.arrived ?? 0) >= 10, `the soak crossed gates (${JSON.stringify(by)})`);
    assert.ok(lost >= 10, "the soak lost calls on the way");
    await nightlyClean();
  });
});
