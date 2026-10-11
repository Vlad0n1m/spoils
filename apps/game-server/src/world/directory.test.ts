/**
 * T17 (WORLD v6, spec §9): the WorldDirectory on a fake world clock and fake timers, with small real
 * world-mode Matches (test map, no NPCs) behind fake rooms and stubbed web calls.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  PARTY,
  WORLD,
  cycleEnvSeed,
  mulberry32,
  worldCycleOf,
  type EntryRequest,
  type EntryResponse,
  type JoinTicket,
  type ShardOpenRequest,
} from "@extract/shared";
import { Match } from "../sim/match.js";
import { counterUid, testMap } from "../sim/test-utils.js";
import type { ShardOpenOutcome } from "../net/web-api.js";
import { HARD_STOP_AFTER_MS, OPEN_RETRY_MS, PARTY_FULL_DETAIL, WorldDirectory, dropSeatCount, type DirectoryDeps, type ShardRoom, type WorldCreateOptions } from "./directory.js";
import { PARTY_SPAWN_MAX_PX, PARTY_SPAWN_MIN_PX } from "../sim/spawn.js";

const K = 663_000;
const WC = worldCycleOf(K);

/** Fake world clock + timers: advance() fires due timers in time order and lets their promises settle. */
class FakeTime {
  t: number;
  private seq = 0;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  constructor(t: number) {
    this.t = t;
  }
  now = (): number => this.t;
  setTimer = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + Math.max(0, ms), fn });
    return id;
  };
  clearTimer = (h: unknown): void => {
    this.timers = this.timers.filter((x) => x.id !== h);
  };
  get pending(): number {
    return this.timers.length;
  }
  async settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  }
  async advanceTo(target: number): Promise<void> {
    await this.settle();
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fn();
      await this.settle();
    }
    this.t = Math.max(this.t, target);
    await this.settle();
  }
  advance(ms: number): Promise<void> {
    return this.advanceTo(this.t + ms);
  }
}

class FakeRoom implements ShardRoom {
  readonly match: Match;
  disposed = false;
  forced = 0;
  constructor(readonly opts: WorldCreateOptions, now: () => number) {
    this.match = new Match({
      roster: [],
      rng: mulberry32(7),
      map: testMap(),
      newUid: counterUid,
      now,
      emptyWorld: true,
      envSeed: opts.envSeed,
      weatherOverride: "clear",
      matchId: opts.matchId,
      mode: opts.mode,
      world: { cycleId: opts.cycleId, shard: opts.shard, cycleStartsAt: opts.cycleStartsAt, entryCloseMs: opts.entryCloseMs, bossEvent: opts.bossEvent },
    });
  }
  wipe(): void {
    this.match.wipe();
  }
  async forceDispose(): Promise<void> {
    this.forced++;
    this.disposed = true;
  }
}

const accepted = (o: Partial<EntryResponse> = {}): EntryResponse => ({
  status: "accepted", snapshot: null, level: 2, guest: false, pool: [], bossFill: [], autosellMult: 1, ...o,
});

interface Harness {
  dir: WorldDirectory;
  time: FakeTime;
  rooms: FakeRoom[];
  opens: ShardOpenRequest[];
  enters: EntryRequest[];
}

function harness(startAt: number, deps: Partial<DirectoryDeps> = {}): Harness {
  const time = new FakeTime(startAt);
  const rooms: FakeRoom[] = [];
  const opens: ShardOpenRequest[] = [];
  const enters: EntryRequest[] = [];
  let n = 0;
  const dir = new WorldDirectory({
    now: time.now,
    setTimer: time.setTimer,
    clearTimer: time.clearTimer,
    createRoom: async (opts) => {
      const room = new FakeRoom(opts, time.now);
      rooms.push(room);
      return { roomId: `room-${++n}`, room };
    },
    openShard: async (req) => {
      opens.push(req);
      return { status: "opened", autosellMult: 1 };
    },
    enterRaid: async (req) => {
      enters.push(req);
      return accepted();
    },
    webConfigured: () => true,
    bossOf: (c) => (c % 3 === 0 ? "warden" : null),
    mode: () => "live",
    serverId: "srv",
    instanceId: "inst-1",
    production: false,
    ...deps,
  });
  return { dir, time, rooms, opens, enters };
}

const ticket = (matchId: string, userId: string = randomUUID(), entryId: string = randomUUID()): JoinTicket => ({
  userId, nickname: "Tester", issuedAt: 1, loadoutId: "", matchId, entryId, sig: "0".repeat(64),
});

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const [log, err] = [console.log, console.error];
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = err;
  }
};

test("overlapping maps: k + 1 opens exactly at k's entry close, both run, k wipes at its own time, k + 1 runs on; rejoin to k", () =>
  quiet(async () => {
    const h = harness(WC.openAt + 10 * 60_000);
    await h.dir.start();
    const cur = h.dir.shardOfCycle(K)!;
    assert.ok(cur, "the open cycle's shard 0 opens at once");
    assert.equal(h.rooms.length, 1);
    const o = h.rooms[0]!.opts;
    assert.equal(o.cycleId, K);
    assert.equal(o.shard, 0);
    assert.equal(o.cycleStartsAt, WC.startAt, "match clock 0 = the map's opening");
    assert.equal(WC.startAt, WC.wipeAt - WORLD.MAP_MS);
    assert.equal(o.entryCloseMs, WORLD.MAP_MS - WORLD.ENTRY_CLOSE_MS);
    assert.equal(o.envSeed, cycleEnvSeed(K));
    assert.equal(o.bossEvent, K % 3 === 0 ? "warden" : null);
    assert.match(o.matchId, /^[0-9a-f-]{36}$/);
    await h.time.settle();
    assert.equal(cur.registered, true);
    assert.equal(h.opens[0]!.matchId, cur.matchId);
    assert.equal(h.opens[0]!.startsAt, WC.startAt);
    assert.equal(h.opens[0]!.entryClosesAt, WC.entryClosesAt);
    assert.equal(h.opens[0]!.endsAt, WC.wipeAt);
    assert.equal(h.opens[0]!.instanceId, "inst-1");
    const cm = cur.room.match as Match;
    cm.step(50);
    assert.equal(cm.clock, 10 * 60_000, "the map clock counts from the opening");
    assert.equal(cm.world!.durationMs, WORLD.MAP_MS);

    // A raider on k (enters late, stays through the overlap).
    const stay = ticket(cur.matchId);
    await h.dir.admit(stay);

    // k + 1 is prewarmed PREWARM_MS before entry to k closes, and opens at that very instant.
    const N = worldCycleOf(K + 1);
    assert.equal(N.openAt, WC.entryClosesAt);
    await h.time.advanceTo(WC.entryClosesAt - WORLD.PREWARM_MS - 1);
    assert.equal(h.dir.shardOfCycle(K + 1), undefined, "not prewarmed yet");
    await h.time.advanceTo(WC.entryClosesAt - WORLD.PREWARM_MS);
    const next = h.dir.shardOfCycle(K + 1)!;
    assert.ok(next, "prewarmed 30 s before the entry close");
    assert.equal(h.rooms[1]!.opts.cycleStartsAt, WC.entryClosesAt);
    const nm = next.room.match as Match;
    nm.step(50);
    assert.equal(nm.clock, 0, "the prewarmed match idles until it opens");
    assert.equal(h.dir.current(), cur, "k still takes entries");

    await h.time.advanceTo(WC.entryClosesAt);
    assert.equal(h.dir.current(), next, "k + 1 takes entries from k's entry close on");
    await assert.rejects(h.dir.admit(ticket(cur.matchId)), /entry_closed/, "no new entries on k");
    const fresh = ticket(next.matchId);
    await h.dir.admit(fresh);
    assert.ok(nm.currentOf(fresh.userId)?.pub.alive, "no waiting: the new map takes the player at once");

    // Both maps run for ENTRY_CLOSE_MS; a raider of k rejoins k (no web call).
    await h.time.advanceTo(WC.wipeAt - 60_000);
    cm.step(50);
    nm.step(50);
    assert.equal(cm.clock, WORLD.MAP_MS - 60_000);
    assert.equal(nm.clock, WORLD.ENTRY_CLOSE_MS - 60_000);
    const enters = h.enters.length;
    await h.dir.admit(ticket(cur.matchId, stay.userId));
    assert.equal(h.enters.length, enters, "rejoin to the closing map");
    assert.equal(cm.ended || nm.ended, false);

    // k wipes at its own wipeAt (the raider still on it is MIA); k + 1 runs on to its own wipe.
    await h.time.advanceTo(WC.wipeAt);
    assert.equal(cm.ended, true, "k wiped at wipeAt(k)");
    assert.equal(cm.report?.cycleId, K);
    assert.ok(cm.report?.participants.some((x) => x.userId === stay.userId && x.exitType === "mia"), "MIA at its own shard's wipe");
    assert.equal(nm.ended, false, "k + 1 keeps running");
    assert.ok(nm.currentOf(fresh.userId)?.pub.alive);
    await assert.rejects(h.dir.admit(ticket(cur.matchId, stay.userId)), /map_gone/);

    // Hard stop of k; k + 1 opens k + 2 at its own entry close and wipes at wipeAt(k + 1).
    await h.time.advanceTo(N.entryClosesAt - WORLD.PREWARM_MS);
    assert.ok(h.dir.shardOfCycle(K + 2));
    assert.equal(h.rooms[0]!.forced, 1, "k's room outlived its wipe by 60 s (the fake never disposes itself)");
    assert.equal(h.dir.shardOfCycle(K), undefined);
    assert.equal(h.dir.shardByMatch(cur.matchId), undefined);
    await h.time.advanceTo(N.wipeAt - 1);
    nm.step(50);
    assert.equal(nm.ended, false);
    assert.equal(nm.clock, WORLD.MAP_MS - 1, "the first raiders of k + 1 got 55 minutes");
    await h.time.advanceTo(N.wipeAt);
    assert.equal(nm.ended, true);
    h.dir.stop();
    assert.equal(h.time.pending, 0, "stop clears every timer");
  }));

test("boot: seconds before entry close opens the open cycle and prewarms the next at once; during the overlap only the open cycle", () =>
  quiet(async () => {
    const h = harness(WC.entryClosesAt - 5_000);
    await h.dir.start();
    await h.time.settle();
    await h.time.advance(0);
    assert.ok(h.dir.shardOfCycle(K));
    assert.ok(h.dir.shardOfCycle(K + 1));
    await h.time.advanceTo(WC.wipeAt);
    assert.equal(h.dir.shardOfCycle(K)!.room.match.ended, true);
    h.dir.stop();

    const o = harness(WC.entryClosesAt + 60_000);
    await o.dir.start();
    assert.equal(o.dir.shardOfCycle(K), undefined, "a closing cycle is never reopened (nobody could enter it)");
    assert.ok(o.dir.shardOfCycle(K + 1));
    assert.equal(o.rooms.length, 1);
    o.dir.stop();
  }));

test("raids/open: retried every 10 s until it lands; a 4xx stops; nothing after the wipe", () =>
  quiet(async () => {
    const answers: ShardOpenOutcome[] = [null, null, { status: "exists", autosellMult: 1 }];
    const h = harness(WC.startAt + 60_000, { openShard: async (req) => (h.opens.push(req), answers.shift() ?? null) });
    await h.dir.start();
    const s = h.dir.shardOfCycle(K)!;
    await h.time.settle();
    assert.equal(h.opens.length, 1);
    assert.equal(s.registered, false);
    await h.time.advance(OPEN_RETRY_MS);
    assert.equal(h.opens.length, 2);
    await h.time.advance(OPEN_RETRY_MS);
    assert.equal(h.opens.length, 3);
    assert.equal(s.registered, true);
    await h.time.advance(5 * OPEN_RETRY_MS);
    assert.equal(h.opens.filter((r) => r.matchId === s.matchId).length, 3, "no more posts once registered");
    h.dir.stop();

    const r = harness(WC.startAt + 60_000, { openShard: async (req) => (r.opens.push(req), "rejected") });
    await r.dir.start();
    await r.time.advance(5 * OPEN_RETRY_MS);
    assert.equal(r.opens.length, 1, "a refused body is not retried");
    r.dir.stop();

    const late = harness(WC.entryClosesAt - 15_000, { openShard: async (req) => (late.opens.push(req), null) });
    await late.dir.start();
    await late.time.advanceTo(WC.wipeAt);
    const atWipe = late.opens.filter((q) => q.cycleId === K).length;
    assert.ok(atWipe >= 2, "retried until the wipe");
    await late.time.advanceTo(WC.wipeAt + 5 * OPEN_RETRY_MS);
    assert.equal(late.opens.filter((q) => q.cycleId === K).length, atWipe, "retries stop at the wipe");
    late.dir.stop();
  }));

test("admission: dedupe per user, in-flight entries count toward capacity, the admission time is authoritative", () =>
  quiet(async () => {
    let release!: (r: EntryResponse | null) => void;
    const h = harness(WC.entryClosesAt - 1_000, {
      enterRaid: (req) => {
        h.enters.push(req);
        return new Promise((r) => (release = r));
      },
    });
    await h.dir.start();
    const s = h.dir.shardOfCycle(K)!;
    const t = ticket(s.matchId);
    const a = h.dir.admit(t);
    const b = h.dir.admit({ ...t });
    await h.time.settle();
    assert.equal(h.enters.length, 1, "one raids/enter for two PLAYs of the same user");
    assert.equal(s.inflight.size, 1);
    assert.equal(h.enters[0]!.atMs, WORLD.MAP_MS - WORLD.ENTRY_CLOSE_MS - 1_000, "atMs = map clock (0 = the opening)");
    // 23 on the map + 1 in flight = full.
    const m = s.room.match as Match;
    while (m.humansOnMap() < WORLD.CAPACITY - 1) {
      m.addHuman({ entryId: randomUUID(), userId: randomUUID(), nickname: "F", loadoutId: "", guest: false, level: 0, snapshot: null, pool: [], bossFill: [] });
    }
    await assert.rejects(h.dir.admit(ticket(s.matchId)), /world_full/);
    assert.equal(h.enters.length, 1);
    // Entry closes while the web answers: the admission still completes (D: admission time is authoritative).
    await h.time.advanceTo(WC.entryClosesAt + 5_000);
    release(accepted({ level: 9 }));
    await Promise.all([a, b]);
    const rt = s.room.match.currentOf(t.userId)!;
    assert.ok(rt.pub.alive);
    assert.equal(rt.entryId, t.entryId);
    assert.equal(rt.level, 9);
    assert.equal(s.inflight.size, 0);
    // A later PLAY of the same user is a rejoin (no web), even after entry closed.
    await h.dir.admit(ticket(s.matchId, t.userId));
    assert.equal(h.enters.length, 1);
    // A new user now: entry closed.
    await assert.rejects(h.dir.admit(ticket(s.matchId)), /entry_closed/);
    h.dir.stop();
  }));

test("admission: entry_closed after T − 10 min and on a prewarmed map; map_gone, exit_settling, world_full, web errors", () =>
  quiet(async () => {
    const h = harness(WC.openAt);
    await h.dir.start();
    const s = h.dir.shardOfCycle(K)!;
    await h.dir.admit(ticket(s.matchId));
    await h.time.advanceTo(WC.entryClosesAt - WORLD.PREWARM_MS);
    const n = h.dir.shardOfCycle(K + 1)!;
    await assert.rejects(h.dir.admit(ticket(n.matchId)), /entry_closed/, "the prewarmed next map is not open yet");
    await h.time.advanceTo(WC.entryClosesAt - 1);
    await h.dir.admit(ticket(s.matchId));
    await h.time.advanceTo(WC.entryClosesAt);
    await assert.rejects(h.dir.admit(ticket(s.matchId)), /entry_closed/);
    await h.dir.admit(ticket(n.matchId));
    await assert.rejects(h.dir.admit(ticket(randomUUID())), /map_gone/);
    await assert.rejects(h.dir.admit({ ...ticket(s.matchId), matchId: undefined }), /map_gone/);
    await assert.rejects(h.dir.admit({ ...ticket(s.matchId), entryId: undefined }), /invalid_ticket/);
    h.dir.stop();

    const g = harness(WC.startAt + 60_000);
    await g.dir.start();
    const gs = g.dir.shardOfCycle(K)!;
    const m = gs.room.match as Match;
    const t = ticket(gs.matchId);
    await g.dir.admit(t);
    m.allRuntimes().find((r) => r.entryId === t.entryId)!.pub.alive = false;
    await assert.rejects(g.dir.admit(ticket(gs.matchId, t.userId, t.entryId)), /exit_settling/);
    while (m.humansOnMap() < WORLD.CAPACITY) await g.dir.admit(ticket(gs.matchId));
    const before = g.enters.length;
    await assert.rejects(g.dir.admit(ticket(gs.matchId)), /world_full/);
    assert.equal(g.enters.length, before, "no web call when full");
    gs.room.wipe();
    await assert.rejects(g.dir.admit(ticket(gs.matchId)), /map_gone/);
    g.dir.stop();
  }));

test("admission: web rejections, web down, wiped meanwhile, standalone dev", () =>
  quiet(async () => {
    let reply: EntryResponse | null = null;
    let onEnter: () => void = () => {};
    const h = harness(WC.startAt + 60_000, { enterRaid: async () => (onEnter(), reply) });
    await h.dir.start();
    const s = h.dir.shardOfCycle(K)!;
    const rej = (reason: EntryResponse["reason"]) => ({ ...accepted(), status: "rejected" as const, reason });
    const cases: Array<[EntryResponse | null, RegExp]> = [
      [null, /web_unavailable/],
      [rej("entry_limit"), /entry_limit/],
      [rej("already_active"), /in_raid/],
      [rej("shard_closed"), /map_gone/],
      [rej("wrong_user"), /loadout_rejected:wrong_user/],
    ];
    for (const [r, re] of cases) {
      reply = r;
      const t = ticket(s.matchId);
      await assert.rejects(h.dir.admit(t), re);
      assert.equal(s.room.match.currentOf(t.userId), undefined);
    }
    // Wiped while raids/enter was in flight: nobody is put on the dead map.
    reply = accepted();
    onEnter = () => s.room.wipe();
    const t = ticket(s.matchId);
    await assert.rejects(h.dir.admit(t), /map_gone/);
    assert.equal(s.room.match.currentOf(t.userId), undefined);
    h.dir.stop();

    // Web not configured: dev admits standalone with a free kit; production refuses.
    const dev = harness(WC.startAt + 60_000, { webConfigured: () => false, enterRaid: async () => assert.fail("no web") });
    await dev.dir.start();
    const ds = dev.dir.shardOfCycle(K)!;
    const dt = ticket(ds.matchId);
    await dev.dir.admit(dt);
    assert.ok(ds.room.match.currentOf(dt.userId)?.pub.alive);
    assert.equal(ds.registered, false, "nothing to register without the web");
    dev.dir.stop();
    const prod = harness(WC.startAt + 60_000, { webConfigured: () => false, production: true });
    await prod.dir.start();
    await assert.rejects(prod.dir.admit(ticket(prod.dir.shardOfCycle(K)!.matchId)), /web_unavailable/);
    prod.dir.stop();
  }));

test("first raid: a tutorial ticket runs the chain only when the web confirms the first raid at admission", () =>
  quiet(async () => {
    let first = true;
    const h = harness(WC.startAt + 60_000, { enterRaid: async () => accepted(first ? { firstRaid: true } : {}) });
    await h.dir.start();
    const s = h.dir.shardOfCycle(K)!;
    const a = { ...ticket(s.matchId), tutorial: true };
    await h.dir.admit(a);
    const ra = s.room.match.currentOf(a.userId)!;
    assert.equal(ra.firstRaid, true, "ticket + web: the chain runs");
    assert.ok(h.rooms[0]!.match.firstRaid.runOf(ra));
    // A second ticket taken before the first admission: the web no longer finds it the first raid.
    first = false;
    const b = { ...ticket(s.matchId), tutorial: true };
    await h.dir.admit(b);
    const rb = s.room.match.currentOf(b.userId)!;
    assert.equal(rb.firstRaid, false, "no second first raid");
    assert.equal(rb.self.quest, "");
    // The web alone never makes one: a ticket without the flag stays a normal entry.
    first = true;
    const c = ticket(s.matchId);
    await h.dir.admit(c);
    assert.equal(s.room.match.currentOf(c.userId)!.firstRaid, false);
    h.dir.stop();
  }));

test("a failed room creation is retried while the cycle lasts", () =>
  quiet(async () => {
    let fail = 1;
    const time = new FakeTime(WC.startAt + 60_000);
    const rooms: FakeRoom[] = [];
    const dir = new WorldDirectory({
      now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer,
      createRoom: async (opts) => {
        if (fail-- > 0) throw new Error("boom");
        const room = new FakeRoom(opts, time.now);
        rooms.push(room);
        return { roomId: "r", room };
      },
      openShard: async () => ({ status: "opened", autosellMult: 1 }),
      enterRaid: async () => accepted(),
      webConfigured: () => true, bossOf: () => null, mode: () => "demo", serverId: "s", instanceId: "i", production: false,
    });
    await dir.start();
    assert.equal(dir.shardOfCycle(K), undefined);
    await time.advance(10_000);
    assert.ok(dir.shardOfCycle(K));
    assert.equal(rooms[0]!.opts.mode, "demo");
    dir.stop();
  }));

test("party drop admission: the first member needs room for a whole party; held seats, refusals give them back, expiry", () =>
  quiet(async () => {
    let refuse: string | null = null;
    const h = harness(WC.startAt + 60_000);
    await h.dir.start();
    const s = h.dir.shardOfCycle(K)!;
    const m = s.room.match as Match;
    const fill = (n: number) => {
      while (m.humansOnMap() < n) {
        m.addHuman({ entryId: randomUUID(), userId: randomUUID(), nickname: "F", loadoutId: "", guest: false, level: 0, snapshot: null, pool: [], bossFill: [] });
      }
    };
    const partyId = randomUUID();
    const dropId = randomUUID();
    const member = (userId = randomUUID()): JoinTicket => ({ ...ticket(s.matchId, userId), partyId, dropId });

    // 21 on the map: a party of up to 4 does not fit → the first member is refused with a clear code.
    fill(WORLD.CAPACITY - PARTY.MAX_SIZE + 1);
    const before = h.enters.length;
    await assert.rejects(h.dir.admit(member()), { message: `world_full:${PARTY_FULL_DETAIL}` });
    assert.equal(h.enters.length, before, "no web call");
    assert.equal(s.drops.size, 0, "a refused first member holds nothing");
    // A solo raider still fits in the last seats.
    await h.dir.admit(ticket(s.matchId));

    // A fresh shard with exactly a party's room left: the first member gets in and holds 3 seats.
    const g = harness(WC.startAt + 60_000);
    await g.dir.start();
    const gs = g.dir.shardOfCycle(K)!;
    const gm = gs.room.match as Match;
    while (gm.humansOnMap() < WORLD.CAPACITY - PARTY.MAX_SIZE) {
      gm.addHuman({ entryId: randomUUID(), userId: randomUUID(), nickname: "F", loadoutId: "", guest: false, level: 0, snapshot: null, pool: [], bossFill: [] });
    }
    const gm2 = (userId = randomUUID()): JoinTicket => ({ ...ticket(gs.matchId, userId), partyId, dropId });
    const lead = gm2();
    await g.dir.admit(lead);
    assert.equal(gs.drops.get(dropId)?.users.size, 1);
    const leadRt = gm.currentOf(lead.userId)!;
    const anchor = { x: leadRt.pub.x, y: leadRt.pub.y };
    // The fillers stay where they spawned (the test map's spawns all sit within 1050 px, so strangers
    // stand next to the landing zone, as on a full shard): the members still land together.
    // Everyone else sees the held seats as taken.
    await assert.rejects(g.dir.admit(ticket(gs.matchId)), { message: "world_full" });
    // The members take their held seats (no capacity refusal) and land next to the leader.
    for (let i = 0; i < PARTY.MAX_SIZE - 1; i++) {
      const t = gm2();
      await g.dir.admit(t);
      const rt = gm.currentOf(t.userId)!;
      const d = Math.hypot(rt.pub.x - anchor.x, rt.pub.y - anchor.y);
      assert.ok(d >= PARTY_SPAWN_MIN_PX && d <= PARTY_SPAWN_MAX_PX, `member ${i + 1} ${d.toFixed(0)} px from the leader`);
      assert.equal(rt.self.side, leadRt.self.side, "the leader's side (same extracts)");
      assert.equal(rt.self.extractMask, leadRt.self.extractMask);
      assert.equal(rt.partyId, partyId);
      assert.equal(rt.dropId, dropId);
    }
    assert.equal(gm.humansOnMap(), WORLD.CAPACITY);
    // A fifth ticket of the drop has no held seat left: the normal check.
    await assert.rejects(g.dir.admit(gm2()), /world_full/);
    g.dir.stop();

    // A refused first member gives the drop back; a refused later member gives their seat back.
    const r = harness(WC.startAt + 60_000, {
      enterRaid: async (req) => (req.userId === refuse ? { ...accepted(), status: "rejected", reason: "entry_limit" } : accepted()),
    });
    await r.dir.start();
    const rs = r.dir.shardOfCycle(K)!;
    const rDrop = randomUUID();
    const rt = (userId = randomUUID()): JoinTicket => ({ ...ticket(rs.matchId, userId), partyId, dropId: rDrop });
    const first = rt();
    refuse = first.userId;
    await assert.rejects(r.dir.admit(first), /entry_limit/);
    assert.equal(rs.drops.size, 0);
    refuse = null;
    await r.dir.admit(first);
    const late = rt();
    refuse = late.userId;
    await assert.rejects(r.dir.admit(late), /entry_limit/);
    assert.deepEqual([...rs.drops.get(rDrop)!.users], [first.userId]);

    // Held seats expire with the drop window.
    const e = harness(WC.startAt + 60_000);
    await e.dir.start();
    const es = e.dir.shardOfCycle(K)!;
    const em = es.room.match as Match;
    while (em.humansOnMap() < WORLD.CAPACITY - PARTY.MAX_SIZE) {
      em.addHuman({ entryId: randomUUID(), userId: randomUUID(), nickname: "F", loadoutId: "", guest: false, level: 0, snapshot: null, pool: [], bossFill: [] });
    }
    await e.dir.admit({ ...ticket(es.matchId), partyId, dropId });
    await assert.rejects(e.dir.admit(ticket(es.matchId)), /world_full/);
    await e.time.advance(PARTY.DROP_TTL_MS + 1);
    await e.dir.admit(ticket(es.matchId));
    assert.equal(es.drops.size, 0);
    e.dir.stop();
    r.dir.stop();
    h.dir.stop();
  }));

test("party drop admission: a signed dropSize holds exactly that many seats (a pair never blocks four)", () =>
  quiet(async () => {
    assert.equal(dropSeatCount({}), PARTY.MAX_SIZE, "an older ticket without dropSize holds a full party");
    assert.equal(dropSeatCount({ dropSize: 2 }), 2);
    assert.equal(dropSeatCount({ dropSize: 99 }), PARTY.MAX_SIZE);
    const h = harness(WC.startAt + 60_000);
    await h.dir.start();
    const s = h.dir.shardOfCycle(K)!;
    const m = s.room.match as Match;
    // 21 on the map: a pair (2 seats) fits, and a solo raider still gets the seat a 4-seat hold took.
    while (m.humansOnMap() < WORLD.CAPACITY - 3) {
      m.addHuman({ entryId: randomUUID(), userId: randomUUID(), nickname: "F", loadoutId: "", guest: false, level: 0, snapshot: null, pool: [], bossFill: [] });
    }
    const partyId = randomUUID();
    const dropId = randomUUID();
    const pair = (): JoinTicket => ({ ...ticket(s.matchId), partyId, dropId, dropSize: 2 });
    await h.dir.admit(pair());
    assert.equal(s.drops.get(dropId)?.size, 2);
    await h.dir.admit(ticket(s.matchId));
    // The mate takes the one held seat; the shard is now full.
    await h.dir.admit(pair());
    assert.equal(m.humansOnMap(), WORLD.CAPACITY);
    await assert.rejects(h.dir.admit(ticket(s.matchId)), /world_full/);
    h.dir.stop();
  }));

test("party drop admission after the entry close: later members of a drop admitted before it still land on the closing map while its window runs", () =>
  quiet(async () => {
    const h = harness(WC.entryClosesAt - 20_000);
    await h.dir.start();
    const s = h.dir.shardOfCycle(K)!;
    const m = s.room.match as Match;
    const partyId = randomUUID();
    const dropId = randomUUID();
    const mate = (userId: string = randomUUID()): JoinTicket => ({ ...ticket(s.matchId, userId), partyId, dropId, dropSize: 3 });
    const first = mate();
    await h.dir.admit(first);
    const anchor = m.currentOf(first.userId)!;

    await h.time.advanceTo(WC.entryClosesAt + 5_000);
    assert.notEqual(h.dir.current(), s, "k + 1 takes entries now");
    await assert.rejects(h.dir.admit(ticket(s.matchId)), /entry_closed/, "a solo raider cannot enter the closing map");
    await assert.rejects(h.dir.admit({ ...ticket(s.matchId), partyId, dropId: randomUUID() }), /entry_closed/, "nor a drop that never landed here");
    await assert.rejects(h.dir.admit({ ...ticket(s.matchId), partyId: randomUUID(), dropId }), /entry_closed/, "nor another party's ticket with this dropId");

    const late = mate();
    await h.dir.admit(late);
    const rt = m.currentOf(late.userId)!;
    assert.ok(rt.pub.alive, "the late member is on the closing map");
    const d = Math.hypot(rt.pub.x - anchor.pub.x, rt.pub.y - anchor.pub.y);
    assert.ok(d >= PARTY_SPAWN_MIN_PX && d <= PARTY_SPAWN_MAX_PX, `${d.toFixed(0)} px from the landing zone`);
    assert.equal(rt.dropId, dropId);

    // A member who already took a seat of the drop does not re-enter the closing map.
    rt.pub.alive = false;
    await assert.rejects(h.dir.admit({ ...mate(late.userId), entryId: randomUUID() }), /entry_closed/);

    // The window ends: the third seat is no longer open after the entry close.
    await h.time.advanceTo(WC.entryClosesAt - 20_000 + PARTY.DROP_TTL_MS + 1);
    await assert.rejects(h.dir.admit(mate()), /entry_closed/);
    h.dir.stop();
  }));

test("admission: bodies without a client hold a seat only WORLD.IDLE_SEAT_MS; a short disconnect keeps it, rejoin always works (security audit)", () =>
  quiet(async () => {
    const h = harness(WC.openAt + 60_000);
    await h.dir.start();
    const s = h.dir.shardOfCycle(K)!;
    const m = s.room.match as Match;
    // Throwaway accounts fill the shard and never open a WebSocket.
    const idle: JoinTicket[] = [];
    while (m.seatHolders() < WORLD.CAPACITY) {
      const t = ticket(s.matchId);
      await h.dir.admit(t);
      idle.push(t);
    }
    assert.equal(m.humansOnMap(), WORLD.CAPACITY);
    await assert.rejects(h.dir.admit(ticket(s.matchId)), /world_full/, "full while the seats are fresh");
    await h.time.advance(WORLD.IDLE_SEAT_MS - 1_000);
    await assert.rejects(h.dir.admit(ticket(s.matchId)), /world_full/, "still inside the idle window");
    await h.time.advance(1_000);
    assert.equal(m.seatHolders(), 0, "never-attached bodies no longer hold seats");
    assert.equal(m.humansOnMap(), WORLD.CAPACITY, "their bodies stay on the map");
    // Honest players get in again; one of them plays (attached), one drops briefly.
    const a = ticket(s.matchId);
    const b = ticket(s.matchId);
    await h.dir.admit(a);
    await h.dir.admit(b);
    m.attachHuman(a.userId, "sa");
    m.attachHuman(b.userId, "sb");
    m.detach("sb");
    assert.equal(m.seatHolders(), 2, "a fresh disconnect keeps its seat");
    await h.time.advance(WORLD.IDLE_SEAT_MS);
    assert.equal(m.seatHolders(), 1, "only the connected player still holds a seat");
    // The owner of an idle body can always come back to it (rejoin: no capacity check, no web call).
    const enters = h.enters.length;
    while (m.seatHolders() < WORLD.CAPACITY) await h.dir.admit(ticket(s.matchId));
    await h.dir.admit(ticket(s.matchId, idle[0]!.userId));
    await h.dir.admit(ticket(s.matchId, b.userId));
    assert.equal(h.enters.length, enters + WORLD.CAPACITY - 1, "rejoins made no raids/enter");
    assert.ok(m.attachHuman(idle[0]!.userId, "back"), "the idle body is attachable again");
    assert.equal(m.seatHolders(), WORLD.CAPACITY + 1, "a rejoin may go past CAPACITY (never refused)");
    h.dir.stop();
  }));

// ---------------------------------------------------------------- several shards per cycle

const filler = (m: Match) =>
  m.addHuman({ entryId: randomUUID(), userId: randomUUID(), nickname: "F", loadoutId: "", guest: false, level: 0, snapshot: null, pool: [], bossFill: [] });

test("on-demand shards: the next opens once every shard has < SPARE_SEATS free seats, up to MAX_SHARDS; same boss, own seeds, wiped with the cycle", () =>
  quiet(async () => {
    const h = harness(WC.openAt + 60_000);
    await h.dir.start();
    const s0 = h.dir.shardOfCycle(K)!;
    const m0 = s0.room.match as Match;
    while (m0.humansOnMap() < WORLD.CAPACITY - WORLD.SPARE_SEATS - 1) filler(m0);
    // 19 + this admission = 20: still SPARE_SEATS free → nothing opens.
    await h.dir.admit(ticket(s0.matchId));
    await h.time.settle();
    assert.equal(h.dir.shardsOfCycle(K).length, 1, "4 free seats: no new shard yet");
    // 20 + this admission = 21: fewer than SPARE_SEATS free → shard 1 opens while the player enters.
    await h.dir.admit(ticket(s0.matchId));
    await h.time.settle();
    const s1 = h.dir.shardOfCycle(K, 1)!;
    assert.ok(s1, "shard 1 opened on demand");
    assert.equal(s1.cycle, K);
    assert.equal(s1.wc.wipeAt, WC.wipeAt, "it wipes with its cycle");
    const o0 = h.rooms[0]!.opts;
    const o1 = h.rooms[1]!.opts;
    assert.equal(o1.shard, 1);
    assert.equal(o1.cycleStartsAt, o0.cycleStartsAt, "the same map clock as shard 0");
    assert.equal(o1.bossEvent, o0.bossEvent, "the cycle's boss event on every shard");
    assert.equal(o1.envSeed, o0.envSeed, "same weather / time of day");
    assert.notEqual(o1.matchId, o0.matchId);
    assert.ok(h.opens.some((r) => r.matchId === s1.matchId && r.shard === 1 && r.cycleId === K), "registered as (cycle, shard 1)");
    assert.ok(s1.registered);
    // Admissions on shard 0 while shard 1 has room open nothing more.
    while (m0.humansOnMap() < WORLD.CAPACITY) await h.dir.admit(ticket(s0.matchId));
    assert.equal(h.dir.shardsOfCycle(K).length, 2);
    await assert.rejects(h.dir.admit(ticket(s0.matchId)), /world_full/, "a full shard is full; the web sends the next player to shard 1");
    // Fill shards 1..3 the same way: shard 3 is the last one.
    for (let i = 1; i < WORLD.MAX_SHARDS; i++) {
      const s = h.dir.shardOfCycle(K, i)!;
      assert.ok(s, `shard ${i} open`);
      const m = s.room.match as Match;
      while (m.humansOnMap() < WORLD.CAPACITY) await h.dir.admit(ticket(s.matchId));
      await h.time.settle();
    }
    assert.equal(h.dir.shardsOfCycle(K).length, WORLD.MAX_SHARDS, "never more than MAX_SHARDS");
    for (const s of h.dir.shardsOfCycle(K)) await assert.rejects(h.dir.admit(ticket(s.matchId)), /world_full/);
    await h.time.settle();
    assert.equal(h.rooms.filter((r) => r.opts.cycleId === K).length, WORLD.MAX_SHARDS, "world_full only when all MAX_SHARDS are full");
    // The wipe of the cycle wipes every shard; the hard stop forgets all of them.
    await h.time.advanceTo(WC.wipeAt);
    for (const s of h.dir.shardsOfCycle(K)) assert.equal(s.room.match.ended, true, `shard ${s.idx} wiped`);
    await h.time.advanceTo(WC.wipeAt + HARD_STOP_AFTER_MS);
    assert.equal(h.dir.shardsOfCycle(K).length, 0);
    assert.equal(h.rooms.filter((r) => r.opts.cycleId === K && r.forced === 1).length, WORLD.MAX_SHARDS);
    h.dir.stop();
  }));

test("on-demand shards: a world_full refusal opens the next shard; nothing opens once entry closed; a party lands together on the new shard", () =>
  quiet(async () => {
    const h = harness(WC.openAt + 60_000);
    await h.dir.start();
    const s0 = h.dir.shardOfCycle(K)!;
    const m0 = s0.room.match as Match;
    // 21 raiders put on the map without any admission (no trigger ran): a party of 4 does not fit.
    while (m0.humansOnMap() < WORLD.CAPACITY - PARTY.MAX_SIZE + 1) filler(m0);
    assert.equal(h.dir.shardsOfCycle(K).length, 1);
    const partyId = randomUUID();
    const dropId = randomUUID();
    await assert.rejects(h.dir.admit({ ...ticket(s0.matchId), partyId, dropId, dropSize: 4 }), { message: `world_full:${PARTY_FULL_DETAIL}` });
    await h.time.settle();
    const s1 = h.dir.shardOfCycle(K, 1)!;
    assert.ok(s1, "the refusal opened shard 1");
    // The retry of the party goes to shard 1 (the web picks a shard with room for all of it): all four together.
    const m1 = s1.room.match as Match;
    const lead = { ...ticket(s1.matchId), partyId, dropId, dropSize: 4 };
    await h.dir.admit(lead);
    for (let i = 0; i < 3; i++) await h.dir.admit({ ...ticket(s1.matchId), partyId, dropId, dropSize: 4 });
    assert.equal(m1.humansOnMap(), 4);
    assert.ok(m1.allRuntimes().filter((r) => !r.isNpc).every((r) => r.dropId === dropId));
    assert.equal(s1.drops.get(dropId)?.users.size, 4);
    h.dir.stop();

    // Closing phase: entry is closed, so nothing opens however full the shard is.
    const c = harness(WC.entryClosesAt - 30_000);
    await c.dir.start();
    const cs = c.dir.shardOfCycle(K)!;
    const cm = cs.room.match as Match;
    while (cm.humansOnMap() < WORLD.CAPACITY) filler(cm);
    await c.time.advanceTo(WC.entryClosesAt);
    assert.equal(c.dir.ensureRoom(K), null, "entry to k closed: no new shard of k");
    await assert.rejects(c.dir.admit(ticket(cs.matchId)), /entry_closed/);
    await c.time.settle();
    assert.equal(c.dir.shardsOfCycle(K).length, 1);
    c.dir.stop();
  }));
