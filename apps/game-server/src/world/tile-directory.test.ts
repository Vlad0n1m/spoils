/**
 * The hex host's TileDirectory (WP-7; HW §3.2, §5.4–§5.5, §7.4, §8.3) on an injected world clock, with
 * real tile Matches behind fake rooms and stubbed web calls: rooms open at their prewarm and wipe on their
 * own phases, a cycle that had a room reopens empty, W's refusals, layout_mismatch, the heartbeat body,
 * the assignment contract (plans and feed handed to their stubs), admission checks.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ServerError } from "@colyseus/core";
import {
  EVAC,
  PROTOCOL_V,
  RES_EVENTS,
  eventCapUnits,
  SEAT,
  TILE,
  WORLD_JOIN_ERR,
  hexLayout,
  mulberry32,
  tileCycleNow,
  tileCycleOf,
  worldMetaFile,
  type EntryRequest,
  type EntryResponse,
  type HostHeartbeat,
  type JoinTicket,
  type MapId,
  type ShardOpenRequest,
  type WorldAssignment,
  type WorldEventPlan,
} from "@extract/shared";
import { Match } from "../sim/match.js";
import { counterUid } from "../sim/test-utils.js";
import { asWorldEventPlan, type ShardOpenOutcome } from "../net/web-api.js";
import { resetEventRunner } from "./event-runner.js";
import { TileDirectory, roomSeats, type TileCreateOptions, type TileDirectoryDeps, type TileRoom } from "./tile-directory.js";

const L = hexLayout();
const META = worldMetaFile("s1a")!;
const A = "1,0";
const B = "1,-1";
const T2 = "2,0";
const IDENT = { worldId: "eu1", serverId: "eu1-h1", hostPath: "/h1" };

class FakeRoom implements TileRoom {
  disposed = false;
  wipes = 0;
  constructor(readonly match: Match) {}
  wipe(): void {
    this.wipes++;
    this.match.wipe();
  }
  async forceDispose(): Promise<void> {
    this.disposed = true;
  }
  takeStepP99(): number {
    return 2.5;
  }
}

interface Harness {
  dir: TileDirectory;
  clock: { t: number };
  created: TileCreateOptions[];
  opened: ShardOpenRequest[];
  entered: EntryRequest[];
  beats: HostHeartbeat[];
  set(a: WorldAssignment | "layout_mismatch"): void;
  openAnswer: (req: ShardOpenRequest) => ShardOpenOutcome;
  enterAnswer: (req: EntryRequest) => EntryResponse | null;
}

function harness(t0: number): Harness {
  const h = {
    clock: { t: t0 },
    created: [] as TileCreateOptions[],
    opened: [] as ShardOpenRequest[],
    entered: [] as EntryRequest[],
    beats: [] as HostHeartbeat[],
    assignment: null as WorldAssignment | "layout_mismatch" | null,
    openAnswer: ((): ShardOpenOutcome => ({ status: "opened", autosellMult: 1, mintMult: 1, legendaryToken: null, evacLeft: 3 })) as Harness["openAnswer"],
    enterAnswer: ((): EntryResponse => ({ status: "accepted", snapshot: null, level: 1, guest: false, pool: [], bossFill: [], autosellMult: 1, side: `u:${randomUUID()}` })) as Harness["enterAnswer"],
  };
  const deps: TileDirectoryDeps = {
    now: () => h.clock.t,
    setTimer: () => 0,
    clearTimer: () => undefined,
    createRoom: async (o) => {
      h.created.push(o);
      const m = new Match({
        roster: [],
        rng: mulberry32(3),
        mapId: o.tile.mapId as MapId,
        matchId: o.matchId,
        mapSeed: o.matchSeed,
        lootSeed: o.lootSeed,
        newUid: counterUid,
        now: () => h.clock.t,
        envSeed: o.envSeed,
        npcBrains: false,
        mode: o.mode,
        world: { cycleId: o.cycleId, shard: 0, cycleStartsAt: o.cycleStartsAt, entryCloseMs: o.entryCloseMs, bossEvent: null, tile: { ...o.tile } },
      });
      return { roomId: `room-${h.created.length}`, room: new FakeRoom(m) };
    },
    openRoom: async (req) => {
      h.opened.push(req);
      return h.openAnswer(req);
    },
    enterRaid: async (req) => {
      h.entered.push(req);
      return h.enterAnswer(req);
    },
    fetchAssignment: async () => h.assignment,
    postHeartbeat: async (hb) => {
      h.beats.push(hb);
      return true;
    },
    postEvacUse: async () => ({ status: "ok", left: 0 }),
    reserveHop: async () => null,
    commitHop: async () => null,
    abortHop: async () => null,
    arriveHop: async () => null,
    corruptHop: async () => null,
    webConfigured: () => true,
    mode: () => "live",
    identity: IDENT,
    instanceId: "inst-1",
    production: false,
  };
  const dir = new TileDirectory(deps);
  return {
    dir,
    clock: h.clock,
    created: h.created,
    opened: h.opened,
    entered: h.entered,
    beats: h.beats,
    set: (a) => (h.assignment = a),
    get openAnswer() {
      return h.openAnswer;
    },
    set openAnswer(f) {
      h.openAnswer = f;
    },
    get enterAnswer() {
      return h.enterAnswer;
    },
    set enterAnswer(f) {
      h.enterAnswer = f;
    },
  };
}

/** An assignment with `keys` open for their running and next cycle (rows per key: the running cycle's). */
function assignment(now: number, keys: string[], o: { rows?: Record<string, number>; closed?: string[]; plans?: WorldEventPlan[] } = {}): WorldAssignment {
  return {
    worldId: "eu1",
    layoutId: "s1a",
    worldDigest: META.worldDigest,
    protocolV: PROTOCOL_V,
    serverTime: now,
    level: 0,
    maintenance: "none",
    tiles: keys.map((k) => {
      const t = L.byKey.get(k)!;
      const cur = tileCycleNow(t.phase, now).cycle;
      return {
        key: k,
        mapId: t.mapId,
        tier: t.tier,
        cycles: [cur, cur + 1].map((cycle) => ({ cycle, open: !(o.closed ?? []).includes(k), rows: cycle === cur ? (o.rows?.[k] ?? 0) : 0, siteKind: "idle" as const })),
      };
    }),
    neighbours: [],
    hops: [],
    plans: o.plans ?? [],
    feed: { lines: [], cursor: 7 },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

const K = 50_000;
const TA = tileCycleOf(L.byKey.get(A)!.phase, K);

test("rooms open at their prewarm when W says so, wipe on their own phases and go at the hard stop", async () => {
  const h = harness(TA.startsAt + 60_000);
  h.set(assignment(h.clock.t, [A, B]));
  await h.dir.poll();
  await settle();
  const a0 = h.dir.roomOf(A, TA.cycle)!;
  assert.ok(a0 && a0.registered, "the running cycle of A");
  const bCur = tileCycleNow(L.byKey.get(B)!.phase, h.clock.t);
  assert.ok(h.dir.roomOf(B, bCur.cycle), "the running cycle of B");
  assert.equal(h.opened.length, 2);
  assert.deepEqual({ ...h.opened.find((r) => r.tile!.tileKey === A)!.tile!, mapHash: "x" }, {
    worldId: "eu1", tileKey: A, tileCycle: TA.cycle, layoutId: "s1a", mapHash: "x", siteKind: "idle", reopen: 0, reopenEmpty: false, protocolV: PROTOCOL_V, hostPath: "/h1",
  });
  assert.equal(h.opened.find((r) => r.tile!.tileKey === A)!.tile!.mapHash, META.tiles.find((t) => t.key === A)!.hash, "the map hash the web knows");
  // A's next cycle: created at its prewarm, while the running one still runs.
  const TA1 = tileCycleOf(L.byKey.get(A)!.phase, TA.cycle + 1);
  h.clock.t = TA1.prewarmAt - 1000;
  h.set(assignment(h.clock.t, [A, B]));
  await h.dir.poll();
  assert.equal(h.dir.roomOf(A, TA1.cycle), undefined);
  h.clock.t = TA1.prewarmAt;
  await h.dir.reconcile();
  await settle();
  assert.ok(h.dir.roomOf(A, TA1.cycle));
  // A's wipe: only A's room is wiped (B is in another phase).
  h.clock.t = TA.wipeAt;
  await h.dir.reconcile();
  assert.equal((a0.room as FakeRoom).wipes, 1);
  assert.equal(a0.room.match.ended, true);
  const bLive = h.dir.allRooms().filter((r) => r.key === B && h.clock.t < r.tc.wipeAt);
  assert.ok(bLive.length > 0, "B runs a cycle that wipes later");
  for (const r of bLive) assert.equal((r.room as FakeRoom).wipes, 0, "B is in another phase");
  h.clock.t = TA.hardStopAt;
  await h.dir.reconcile();
  assert.equal(h.dir.roomOf(A, TA.cycle), undefined);
  assert.ok(h.dir.roomOf(A, TA1.cycle), "the next cycle runs on");
});

test("a cycle that already had a room reopens empty; W's refusal drops the room until the rows change", async () => {
  const h = harness(TA.startsAt + 5 * 60_000);
  h.set(assignment(h.clock.t, [A], { rows: { [A]: 1 } }));
  await h.dir.poll();
  await settle();
  assert.equal(h.created[0]!.tile.reopen, 1);
  assert.equal(h.created[0]!.tile.reopenEmpty, true);
  assert.equal(h.opened[0]!.tile!.reopenEmpty, true);
  const room = h.dir.roomOf(A, TA.cycle)!;
  assert.equal(room.room.match.mint.enabled, false);
  // Refused (reopen_taken): the room goes, and is not created again for the same rows.
  const h2 = harness(TA.startsAt + 5 * 60_000);
  h2.openAnswer = () => "rejected";
  h2.set(assignment(h2.clock.t, [A], { rows: { [A]: 1 } }));
  await h2.dir.poll();
  await settle();
  assert.equal(h2.dir.roomOf(A, TA.cycle), undefined);
  await h2.dir.reconcile();
  await settle();
  assert.equal(h2.created.length, 1, "not retried for the same rows");
  h2.openAnswer = () => ({ status: "opened", autosellMult: 1 });
  h2.set(assignment(h2.clock.t, [A], { rows: { [A]: 2 } }));
  await h2.dir.poll();
  await settle();
  assert.equal(h2.created.length, 2);
  assert.equal(h2.created[1]!.tile.reopen, 2);
});

test("closed cycles get no room; layout_mismatch opens nothing; plans and the feed cursor go to their stubs", async () => {
  const h = harness(TA.startsAt + 60_000);
  h.set(assignment(h.clock.t, [A, B], { closed: [B] }));
  await h.dir.poll();
  await settle();
  assert.ok(h.dir.roomOf(A, TA.cycle));
  assert.equal(h.dir.allRooms().filter((r) => r.key === B).length, 0);
  const bad = harness(TA.startsAt + 60_000);
  bad.set("layout_mismatch");
  await bad.dir.poll();
  assert.equal(bad.dir.layoutMismatch, true);
  assert.equal(bad.created.length, 0);
});

test("WP-10 (HW §9.2): the raids/open answer's plan is the source of truth — the room runs it as it registers, not at the next poll", async () => {
  resetEventRunner();
  const t2 = L.byKey.get(T2)!;
  const h = harness(TA.startsAt + 60_000);
  const cur = tileCycleNow(t2.phase, h.clock.t);
  h.clock.t = cur.startsAt + 60_000;
  const a = assignment(h.clock.t, [T2]);
  for (const c of a.tiles[0]!.cycles) c.siteKind = "oilfield";
  h.set(a);
  const plan: WorldEventPlan = {
    id: "00000000-0000-4000-8000-00000000a001", worldId: "eu1", tileKey: T2, cycle: cur.cycle, tier: 2, kind: "oil",
    startsAt: cur.startsAt + RES_EVENTS.KINDS.oil.startMs, endsAt: cur.startsAt + RES_EVENTS.KINDS.oil.endMs, cap: eventCapUnits("oil", 2),
    seedHash: "0".repeat(64), state: "planned",
  };
  const other: WorldEventPlan = { ...plan, id: "00000000-0000-4000-8000-00000000a002", cycle: cur.cycle + 1 };
  h.openAnswer = (req) => ({ status: "opened", autosellMult: 1, evacLeft: 3, plan: req.tile!.tileCycle === cur.cycle ? plan : other });
  await h.dir.poll();
  await settle();
  const room = h.dir.roomOf(T2, cur.cycle)!;
  assert.ok(room && room.registered);
  // The assignment carried no plan: only the open answer did.
  assert.equal(a.plans.length, 0);
  assert.equal(room.room.match.resEvents.plan?.id, plan.id, "the room runs the open answer's plan");
  assert.equal(room.room.match.resEvents.cap, 200);
  // An answer's plan of another cycle never lands on this room.
  const next = h.dir.roomOf(T2, cur.cycle + 1);
  if (next) assert.notEqual(next.room.match.resEvents.plan?.id, plan.id);
  // The next assignment repeating it changes nothing (same plan).
  h.set({ ...a, plans: [plan] });
  await h.dir.poll();
  assert.equal(room.room.match.resEvents.plan?.id, plan.id);
  resetEventRunner();
});

test("WP-10: asWorldEventPlan keeps a well-formed open-answer plan and refuses a broken one", () => {
  const ok = { id: "p1", worldId: "eu1", tileKey: "2,0", cycle: 5, tier: 3, kind: "oil", startsAt: 10, endsAt: 20, cap: 300, seedHash: "ab", state: "planned" };
  assert.deepEqual(asWorldEventPlan(ok), ok);
  assert.equal(asWorldEventPlan({ ...ok, kind: "gold" }), null);
  assert.equal(asWorldEventPlan({ ...ok, tier: 1 }), null);
  assert.equal(asWorldEventPlan({ ...ok, cap: -1 }), null);
  assert.equal(asWorldEventPlan({ ...ok, endsAt: 5 }), null);
  assert.equal(asWorldEventPlan({ ...ok, state: "done" }), null);
  assert.equal(asWorldEventPlan("x"), null);
});

test("the heartbeat: one row per registered room — seats by side, runtimes left, step p99, paid extracts left", async () => {
  const h = harness(TA.startsAt + 60_000);
  const T2C = tileCycleNow(L.byKey.get(T2)!.phase, h.clock.t);
  h.set(assignment(h.clock.t, [A, T2]));
  await h.dir.poll();
  await settle();
  const a = h.dir.roomOf(A, TA.cycle)!;
  const ticket = (u: string): JoinTicket => ({ userId: u, nickname: u, issuedAt: 1, loadoutId: "", matchId: a.matchId, entryId: randomUUID(), worldId: "eu1", tileKey: A, protoV: PROTOCOL_V, sig: "" });
  h.enterAnswer = () => ({ status: "accepted", snapshot: null, level: 1, guest: false, pool: [], bossFill: [], autosellMult: 1, side: "u:11111111-1111-1111-1111-111111111111" });
  await h.dir.admit(ticket("u1"), { mapHash: a.room.match.mapRt.hash });
  await h.dir.admit(ticket("u2"), { mapHash: a.room.match.mapRt.hash });
  await h.dir.heartbeat();
  const hb = h.beats[0]!;
  assert.equal(hb.serverId, "eu1-h1");
  assert.equal(hb.worldId, "eu1");
  const row = hb.rooms.find((r) => r.tileKey === A)!;
  assert.equal(row.seatHolders, 2);
  assert.equal(row.humans, 2);
  assert.equal(row.bodies, 2, "admitted, not connected yet");
  assert.deepEqual(row.bySide, { "u:11111111-1111-1111-1111-111111111111": 2 });
  assert.equal(row.stepP99, 2.5);
  assert.ok(row.runtimesLeft > 0);
  const t2 = hb.rooms.find((r) => r.tileKey === T2)!;
  assert.equal(t2.tileCycle, T2C.cycle);
  assert.equal(t2.evacLeft, 3, "from raids/open");
  // A body without a client stops holding its seat after SEAT.IDLE_SEAT_MS.
  h.clock.t += SEAT.IDLE_SEAT_MS + 1000;
  assert.equal(roomSeats(a.room.match as Match, h.clock.t).holders, 0);
  assert.ok(EVAC.PAID_PER_CYCLE >= t2.evacLeft);
});

test("admission: map hash, ticket tile and protocol, T1 lobby close, T2 takes no lobby entries, W refusals, a sleeping room wakes", async () => {
  const h = harness(TA.startsAt + 60_000);
  h.set(assignment(h.clock.t, [A, T2]));
  await h.dir.poll();
  await settle();
  const a = h.dir.roomOf(A, TA.cycle)!;
  const t2 = h.dir.allRooms().find((r) => r.key === T2)!;
  const hash = a.room.match.mapRt.hash;
  const ticket = (o: Partial<JoinTicket> = {}): JoinTicket => ({
    userId: randomUUID(), nickname: "n", issuedAt: 1, loadoutId: "", matchId: a.matchId, entryId: randomUUID(), worldId: "eu1", tileKey: A, protoV: PROTOCOL_V, sig: "", ...o,
  });
  const code = async (p: Promise<void>): Promise<string> => {
    try {
      await p;
      return "ok";
    } catch (e) {
      return e instanceof ServerError ? e.message : String(e);
    }
  };
  assert.equal(await code(h.dir.admit(ticket(), { mapHash: "nope" })), `${WORLD_JOIN_ERR.MAP_MISMATCH}:${hash}`);
  assert.equal(await code(h.dir.admit(ticket({ protoV: PROTOCOL_V + 1 }), { mapHash: hash })), `${WORLD_JOIN_ERR.MAP_MISMATCH}:${hash}`);
  assert.equal(await code(h.dir.admit(ticket({ tileKey: B }), { mapHash: hash })), WORLD_JOIN_ERR.INVALID_TICKET);
  assert.equal(await code(h.dir.admit(ticket({ matchId: randomUUID() }), { mapHash: hash })), WORLD_JOIN_ERR.MAP_GONE);
  assert.equal(await code(h.dir.admit(ticket({ matchId: t2.matchId, tileKey: T2 }), { mapHash: t2.room.match.mapRt.hash })), WORLD_JOIN_ERR.ENTRY_CLOSED);
  h.enterAnswer = () => ({ status: "rejected", reason: "tile_full", snapshot: null, level: 0, guest: false, pool: [], bossFill: [], autosellMult: 1 });
  assert.equal(await code(h.dir.admit(ticket(), { mapHash: hash })), WORLD_JOIN_ERR.TILE_FULL);
  h.enterAnswer = () => ({ status: "rejected", reason: "entry_limit", waitMs: 90_000, snapshot: null, level: 0, guest: false, pool: [], bossFill: [], autosellMult: 1 });
  assert.equal(await code(h.dir.admit(ticket(), { mapHash: hash })), `${WORLD_JOIN_ERR.ENTRY_LIMIT}:90000`);
  h.enterAnswer = () => ({ status: "accepted", snapshot: null, level: 1, guest: false, pool: [], bossFill: [], autosellMult: 1 });
  // The rooms fell asleep meanwhile: a refused ticket leaves them asleep, an admission wakes its room.
  const m = a.room.match as Match;
  const m2 = t2.room.match as Match;
  for (let i = 0; i < 4; i++) {
    h.clock.t += 30_000;
    m.step(50);
    m2.step(50);
  }
  assert.equal(m.asleep, true);
  assert.equal(m2.asleep, true);
  assert.equal(await code(h.dir.admit(ticket({ entryId: undefined }), { mapHash: hash })), WORLD_JOIN_ERR.INVALID_TICKET);
  assert.equal(await code(h.dir.admit(ticket({ matchId: t2.matchId, tileKey: T2 }), { mapHash: m2.mapRt.hash })), WORLD_JOIN_ERR.ENTRY_CLOSED);
  assert.equal(m.asleep, true, "a ticket without an entry wakes nothing");
  assert.equal(m2.asleep, true, "a T2 lobby join wakes nothing");
  const t = ticket();
  assert.equal(await code(h.dir.admit(t, { mapHash: hash })), "ok");
  assert.equal(m.asleep, false);
  assert.ok(m.currentOf(t.userId)?.pub.alive);
  assert.equal(h.entered.at(-1)!.matchId, a.matchId);
  // After the lobby entry closes: entry_closed.
  h.clock.t = TA.lobbyCloseAt;
  assert.equal(await code(h.dir.admit(ticket(), { mapHash: hash })), WORLD_JOIN_ERR.ENTRY_CLOSED);
  assert.equal(TILE.LOBBY_ENTRY_CLOSE_MS, TA.wipeAt - TA.lobbyCloseAt);
});
