/**
 * The hop paths of the hex host's TileDirectory (WP-8; docs/HEX_WORLD.md §7.6 steps 8–9, «Сбои»): one host with a T1 room
 * (A) and a T2 room (B) — real tile Matches behind fake rooms, the directory's own HopDriver and arrival books — whose W
 * calls and assignment go to the in-memory W (fake-w.ts: the web's verdicts):
 *   - applyWorld → claimHop: B claims a hop committed HOP.ARRIVE_GRACE_MS ago itself (`assignment.hops[].committedAt`,
 *     by: "server") — a body without a client; never before the grace; W down at the claim → asked again on a later poll;
 *     the client's transit ticket afterwards takes over that body without a second W call;
 *   - the re-ask of `arrivals.unanswered` on every assignment: the client's join whose arrive answer was lost (W marked the
 *     hop arrived) is placed by the room's own ask, once;
 *   - B's wipe before it asks again: nothing more is asked, W voids the session (the gear back, п. 563);
 *   - a reserve into B wakes the sleeping room.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ServerError } from "@colyseus/core";
import {
  GATE,
  HOP,
  PROTOCOL_V,
  TILE,
  WORLD_JOIN_ERR,
  hexLayout,
  mulberry32,
  tileCycleNow,
  worldMetaFile,
  type JoinTicket,
  type MapId,
  type NeighbourState,
  type TransitMsg,
  type WorldAssignment,
} from "@extract/shared";
import { Match } from "../sim/match.js";
import { counterUid, snapshotOf } from "../sim/test-utils.js";
import { carriedItems } from "../sim/bag.js";
import type { PlayerRuntime } from "../sim/types.js";
import { FakeW } from "./fake-w.js";
import { TileDirectory, type TileDirectoryDeps, type TileRoom, type TileRoomEntry } from "./tile-directory.js";

const L = hexLayout();
const META = worldMetaFile("s1a")!;
const A = "1,0"; // T1
const B = "2,0"; // T2, behind A's gate
const IDENT = { worldId: "eu1", serverId: "eu1-h1", hostPath: "/h1" };
const TICK = 50;

class FakeRoom implements TileRoom {
  disposed = false;
  constructor(readonly match: Match) {}
  wipe(): void {
    this.match.wipe();
  }
  async forceDispose(): Promise<void> {
    this.disposed = true;
  }
}

/** A world time where A and B both run a cycle with 15+ min to its wipe, past their first minute, A's lobby open. */
function startTime(): number {
  for (let t = 1_900_000_000_000; t < 1_900_000_000_000 + 2 * TILE.CYCLE_MS; t += 5_000) {
    const ok = [A, B].every((k) => {
      const c = tileCycleNow(L.byKey.get(k)!.phase, t);
      return c.wipeAt - t >= 15 * 60_000 && t - c.startsAt >= 60_000;
    });
    if (ok && tileCycleNow(L.byKey.get(A)!.phase, t).lobbyCloseAt - t >= 5 * 60_000) return t;
  }
  throw new Error("no start time");
}

class Host {
  readonly clock = { t: startTime() };
  readonly w = new FakeW(() => this.clock.t);
  readonly dir: TileDirectory;
  readonly transits = new Map<string, TransitMsg>();
  /** Gate refusals the clients got (ev {t:"gate"}). */
  readonly denies: string[] = [];
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private seq = 0;
  private nextPoll = 0;
  /** The directory polls its assignment every 2 s of the clock (off: only the test's own polls). */
  autoPoll = true;

  constructor() {
    const deps: TileDirectoryDeps = {
      now: () => this.clock.t,
      setTimer: (fn, ms) => {
        const id = ++this.seq;
        this.timers.push({ at: this.clock.t + ms, fn, id });
        return id;
      },
      clearTimer: (id) => {
        this.timers = this.timers.filter((x) => x.id !== id);
      },
      createRoom: async (o) => {
        const m = new Match({
          roster: [],
          rng: mulberry32(this.seq + 3),
          mapId: o.tile.mapId as MapId,
          matchId: o.matchId,
          mapSeed: o.matchSeed,
          lootSeed: o.lootSeed,
          newUid: counterUid,
          now: () => this.clock.t,
          strictLedger: true,
          envSeed: o.envSeed,
          weatherOverride: "clear",
          npcBrains: false,
          marauders: false,
          bosses: false,
          mode: o.mode,
          world: { cycleId: o.cycleId, shard: 0, cycleStartsAt: o.cycleStartsAt, entryCloseMs: o.entryCloseMs, bossEvent: null, tile: { ...o.tile } },
        });
        return { roomId: `room-${o.tile.key}`, room: new FakeRoom(m) };
      },
      openRoom: async (req) => {
        this.w.addRoom(req.matchId, req.tile!.tileKey, req.endsAt, { roomId: req.roomId, mapId: req.mapId, mapHash: req.tile!.mapHash });
        return { status: "opened", autosellMult: 1, mintMult: 1, legendaryToken: null, evacLeft: 3 };
      },
      enterRaid: async (req) => {
        const uids = [`${req.userId}-rifle`, `${req.userId}-armor`];
        this.w.admit(req.entryId, req.userId, req.matchId, uids);
        const snapshot = snapshotOf(req.userId, [
          { def: "rifle", key: "w1", uid: uids[0]!, rarity: 1, dur: 100 },
          { def: "armor_2", key: "armor", uid: uids[1]!, rarity: 1, dur: 60 },
          { def: "ammo_light", key: "p0", qty: 60 },
        ]);
        return { status: "accepted", snapshot, level: 3, guest: false, pool: [], bossFill: [], autosellMult: 1, side: `u:${req.userId}` };
      },
      fetchAssignment: async () => this.assignment(),
      postHeartbeat: async () => true,
      postEvacUse: async () => ({ status: "ok", left: 0 }),
      reserveHop: (r) => this.w.reserve(r),
      commitHop: (r) => this.w.commit(r),
      abortHop: (r) => this.w.abort(r),
      arriveHop: (r) => this.w.arrive(r),
      corruptHop: (r) => this.w.corrupt(r),
      webConfigured: () => true,
      mode: () => "live",
      identity: IDENT,
      instanceId: "inst-1",
      production: false,
    };
    this.dir = new TileDirectory(deps);
  }

  /** W's assignment: A and B open for their running cycle, the neighbours from the rooms, the open hops into them. */
  assignment(): WorldAssignment {
    const now = this.clock.t;
    const rooms = this.dir.allRooms().filter((e) => e.registered);
    const neighbours: NeighbourState[] = rooms.map((e) => ({
      key: e.key, alive: true, sealed: false, cycle: e.tc.cycle, wipeAt: e.tc.wipeAt, held: 0, cap: 24, protocolV: PROTOCOL_V, matchId: mt(e).ended ? null : e.matchId, hostPath: IDENT.hostPath,
    }));
    return {
      worldId: "eu1",
      layoutId: "s1a",
      worldDigest: META.worldDigest,
      protocolV: PROTOCOL_V,
      serverTime: now,
      level: 0,
      maintenance: "none",
      tiles: [A, B].map((k) => {
        const t = L.byKey.get(k)!;
        const cur = tileCycleNow(t.phase, now).cycle;
        return { key: k, mapId: t.mapId, tier: t.tier, cycles: [{ cycle: cur, open: true, rows: 0, siteKind: "idle" as const }] };
      }),
      neighbours,
      hops: this.w.assigned(rooms.map((e) => e.matchId)),
      plans: [],
      feed: { lines: [], cursor: 0 },
    };
  }

  room(key: string): TileRoomEntry {
    return this.dir.allRooms().find((e) => e.key === key && !e.wiped)!;
  }

  async boot(): Promise<void> {
    await this.dir.poll();
    await flush();
    assert.ok(this.room(A)?.registered && this.room(B)?.registered, "A and B open");
    // The room clocks follow the wall from their first step (the rooms' own ticks, not run by fake rooms).
    for (const e of this.dir.allRooms()) {
      mt(e).step(0);
      mt(e).drainEvents();
    }
    await this.dir.poll();
  }

  /** One tick of every room; the directory polls its assignment every 2 s (the gates stay fresh). */
  async tick(ms = TICK): Promise<void> {
    this.clock.t += ms;
    for (const e of this.dir.allRooms()) if (!mt(e).ended) mt(e).step(ms);
    const due = this.timers.filter((x) => x.at <= this.clock.t).sort((a, b) => a.at - b.at || a.id - b.id);
    this.timers = this.timers.filter((x) => x.at > this.clock.t);
    for (const t of due) t.fn();
    await flush();
    for (const e of this.dir.allRooms()) {
      for (const ev of mt(e).drainEvents()) {
        if (ev.type === "transit") this.transits.set(ev.userId, ev.msg);
        else if (ev.type === "exit") this.w.exit(ev.report);
        else if (ev.type === "gate") this.denies.push(ev.msg.deny);
      }
    }
    if (this.autoPoll && this.clock.t >= this.nextPoll) {
      this.nextPoll = this.clock.t + 2_000;
      await this.dir.poll();
      await flush();
    }
  }

  async run(ms: number): Promise<void> {
    for (let t = 0; t < ms; t += TICK) await this.tick();
  }

  async until(cond: () => boolean, maxMs = 30_000): Promise<void> {
    for (let t = 0; t < maxMs && !cond(); t += TICK) await this.tick();
    assert.ok(cond(), `condition reached in time (gate refusals: ${this.denies.join(", ") || "none"}; W calls: ${this.w.calls.map((c) => `${c.call}${c.answered ? "" : "!"}`).join(" ")}; hops: ${JSON.stringify([...this.w.hops.values()].map((x) => [x.hopId.slice(0, 6), x.state]))})`);
  }

  /** A lobby PLAY into A through the directory's admission (raids/enter at W), the runtime on A's map. */
  async enter(userId: string): Promise<PlayerRuntime> {
    const a = this.room(A);
    const t: JoinTicket = { userId, nickname: userId, issuedAt: Date.now(), loadoutId: `lo-${userId}`, matchId: a.matchId, entryId: randomUUID(), worldId: "eu1", tileKey: A, protoV: PROTOCOL_V, sig: "" };
    await this.dir.admit(t, { mapHash: mt(a).mapRt.hash });
    // The client's socket (BattleRoom.onJoin): a connected raider, not a body in the disconnect shelter.
    return mt(a).attachHuman(userId, `s-${userId}`)!;
  }

  /** The raider walks into A's gate toward B and starts the channel (C2S.GATE). */
  gate(rt: PlayerRuntime): void {
    const m = mt(this.room(A));
    const v = m.gates.views.find((g) => g.to === B)!;
    const cx = m.map.shape!.cx;
    const cy = m.map.shape!.cy;
    const d = Math.hypot(cx - v.x, cy - v.y);
    rt.pub.x = v.x + ((cx - v.x) / d) * 120;
    rt.pub.y = v.y + ((cy - v.y) / d) * 120;
    m.gateStart(rt.id, v.slot, v.mapHash);
    assert.ok(rt.gate, "the channel runs");
  }

  /** The client follows its TRANSIT: the transit ticket's join into B (BattleRoom.onAuth → TileDirectory.admit). */
  async joinB(userId: string): Promise<string> {
    const msg = this.transits.get(userId)!;
    try {
      await this.dir.admit(msg.ticket, { mapHash: mt(this.room(B)).mapRt.hash });
      return "ok";
    } catch (e) {
      return e instanceof ServerError ? e.message : String(e);
    }
  }

  arrives(by?: "client" | "server"): number {
    return this.w.calls.filter((c) => c.call === "arrive" && (!by || (c.body as { by: string }).by === by)).length;
  }
}

/** The real Match behind a fake room (TileMatch is the directory's narrow view of it). */
const mt = (e: TileRoomEntry): Match => e.room.match as Match;

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

test("B claims a hop committed HOP.ARRIVE_GRACE_MS ago itself (assignment.hops, by: server) — never before; W down at the claim → asked again; the client then takes over the body", async () => {
  const h = new Host();
  await h.boot();
  const rt = await h.enter("c1");
  h.gate(rt);
  await h.until(() => h.transits.has("c1"), GATE.CHANNEL_MS + 3_000);
  const hop = [...h.w.hops.values()].find((x) => x.userId === "c1")!;
  assert.equal(hop.state, "committed");
  const b = h.room(B);
  // Nobody joins. Polls before the grace claim nothing.
  await h.run(HOP.ARRIVE_GRACE_MS - 3_000);
  assert.equal(h.arrives(), 0, "no claim before ARRIVE_GRACE_MS");
  assert.equal(mt(b).currentOf("c1"), undefined);
  // W is down at the first poll past the grace: the claim gets no answer, the room keeps it to ask again.
  h.w.down = true;
  await h.until(() => h.clock.t - hop.committedAt! >= HOP.ARRIVE_GRACE_MS + 2_100);
  assert.ok(h.arrives("server") >= 1);
  assert.equal(b.arrivals.unanswered.get(hop.hopId), rt.entryId);
  assert.equal(hop.state, "committed");
  h.w.down = false;
  await h.run(2_100);
  const body = mt(b).currentOf("c1")!;
  assert.ok(body?.pub.alive, "a body without a client stands in B");
  assert.equal(body.connected, false);
  assert.equal(hop.state, "arrived");
  assert.equal(b.arrivals.accepted.has(hop.hopId), true);
  assert.equal(b.arrivals.unanswered.size, 0);
  assert.deepEqual(carriedItems(body).filter((c) => c.item.uid).map((c) => c.item.uid).sort(), ["c1-armor", "c1-rifle"]);
  // Later polls: the hop is no longer open, nothing more is asked.
  const n = h.arrives();
  await h.run(4_100);
  assert.equal(h.arrives(), n);
  // The client comes back with its transit ticket (within HOP.TICKET_TTL_MS): the body B placed, no second W call.
  assert.equal(await h.joinB("c1"), "ok");
  assert.equal(h.arrives(), n);
  assert.equal(mt(b).allRuntimes().filter((r) => r.userId === "c1").length, 1);
  assert.equal(mt(b).attachHuman("c1", "s-c1"), body);
});

test("an arrival W left unanswered is asked again by the room on the next assignment: placed once; the client's retry rejoins it", async () => {
  const h = new Host();
  await h.boot();
  const rt = await h.enter("c2");
  h.gate(rt);
  await h.until(() => h.transits.has("c2"), GATE.CHANNEL_MS + 3_000);
  const b = h.room(B);
  const hopId = h.transits.get("c2")!.ticket.hopId!;
  h.w.fault("arrive", "drop_answer", 1);
  assert.equal(await h.joinB("c2"), WORLD_JOIN_ERR.WEB_UNAVAILABLE);
  assert.equal(h.w.hops.get(hopId)!.state, "arrived", "W handed the snapshot out; the answer was lost");
  assert.equal(b.arrivals.unanswered.get(hopId), rt.entryId);
  assert.equal(mt(b).currentOf("c2"), undefined);
  // The next assignment: the room asks W again (by: server) — the same snapshot (already_arrived), placed once.
  await h.dir.poll();
  await flush();
  const inB = mt(b).currentOf("c2")!;
  assert.ok(inB?.pub.alive);
  assert.equal(h.arrives("server"), 1);
  assert.equal(b.arrivals.unanswered.size, 0);
  assert.equal(mt(b).allRuntimes().filter((r) => r.userId === "c2").length, 1);
  // The client's retry: the runtime B placed (no W call).
  assert.equal(await h.joinB("c2"), "ok");
  assert.equal(h.arrives(), 2);
  await h.dir.poll();
  await flush();
  assert.equal(h.arrives(), 2, "nothing left to ask");
});

test("B wipes before it asks again after a lost arrive answer: nothing more is asked, W voids the session — the gear back (п. 563)", async () => {
  const h = new Host();
  await h.boot();
  const rt = await h.enter("c3");
  h.gate(rt);
  await h.until(() => h.transits.has("c3"), GATE.CHANNEL_MS + 3_000);
  const b = h.room(B);
  h.w.fault("arrive", "drop_answer", 1);
  assert.equal(await h.joinB("c3"), WORLD_JOIN_ERR.WEB_UNAVAILABLE);
  // B's wipe comes before the next assignment (its wipe time: the directory's reconcile wipes it).
  h.clock.t = b.tc.wipeAt;
  await h.dir.reconcile();
  assert.equal(mt(b).ended, true);
  const n = h.arrives();
  await h.dir.poll();
  await flush();
  assert.equal(h.arrives(), n, "an ended room asks nothing");
  const report = mt(b).report!;
  assert.equal(report.entries!.includes(rt.entryId), false, "never on B's map");
  h.w.end(b.matchId, report.inflight ?? [], report.entries);
  assert.equal(h.w.entries.get(rt.entryId)!.status, "voided");
  for (const u of ["c3-rifle", "c3-armor"]) assert.equal(h.w.items.get(u), "stash:c3");
});

test("a reserve into B wakes the sleeping room (assignment.hops state reserved)", async () => {
  const h = new Host();
  await h.boot();
  const b = h.room(B);
  const rt = await h.enter("c4");
  // B falls asleep (nobody alive there); the raider in A keeps A awake.
  await h.until(() => mt(b).asleep, 180_000);
  assert.equal(mt(h.room(A)).asleep, false);
  await h.dir.poll();
  h.autoPoll = false;
  h.gate(rt);
  await h.until(() => [...h.w.hops.values()].some((x) => x.userId === "c4" && x.state === "reserved"), HOP.RESERVE_AT_MS + 1_000);
  assert.equal(mt(b).asleep, true, "the reserve itself wakes nothing on its own");
  // The assignment that lists the reserved hop wakes it.
  await h.dir.poll();
  await flush();
  assert.equal(mt(b).asleep, false);
});

test("a lobby ticket replayed into A while the session is committed back into A (B → A, not yet placed) is refused in_transit: no second runtime from the lobby's loadout; the transit ticket places the session once", async () => {
  const h = new Host();
  await h.boot();
  const a = h.room(A);
  const b = h.room(B);
  // The lobby ticket the client keeps (JOIN_TICKET_TTL_MS: 5 min).
  const lobby: JoinTicket = { userId: "c6", nickname: "c6", issuedAt: Date.now(), loadoutId: "lo-c6", matchId: a.matchId, entryId: randomUUID(), worldId: "eu1", tileKey: A, protoV: PROTOCOL_V, sig: "" };
  await h.dir.admit(lobby, { mapHash: mt(a).mapRt.hash });
  const rt = mt(a).attachHuman("c6", "s-c6")!;
  // A → B: placed in B by the transit ticket, the client attached.
  h.gate(rt);
  await h.until(() => h.transits.has("c6"), GATE.CHANNEL_MS + 3_000);
  assert.equal(await h.joinB("c6"), "ok");
  const inB = mt(b).attachHuman("c6", "s-c6b")!;
  assert.ok(inB.pub.alive);
  // The lobby ticket into A while the session lives in B: refused by A itself, before any raids/enter.
  await assert.rejects(h.dir.admit(lobby, { mapHash: mt(a).mapRt.hash }), (e: unknown) => e instanceof ServerError && e.message === WORLD_JOIN_ERR.IN_TRANSIT);
  assert.equal(mt(a).allRuntimes().filter((r) => r.userId === "c6" && r.pub.alive).length, 0);
  assert.equal(h.w.entries.get(lobby.entryId!)!.matchId, b.matchId, "raids/enter never ran again");
  h.transits.delete("c6");
  // B → A after the arrival cooldown.
  await h.run(GATE.COOLDOWN_MS + 500);
  const mb = mt(b);
  const back = mb.gates.views.find((g) => g.to === A)!;
  const cx = mb.map.shape!.cx;
  const cy = mb.map.shape!.cy;
  const d = Math.hypot(cx - back.x, cy - back.y);
  inB.pub.x = back.x + ((cx - back.x) / d) * 120;
  inB.pub.y = back.y + ((cy - back.y) / d) * 120;
  mb.gateStart(inB.id, back.slot, back.mapHash);
  assert.ok(inB.gate, "the channel back to A runs");
  await h.until(() => h.transits.has("c6"), GATE.CHANNEL_MS + 3_000);
  const hop = h.w.hops.get(h.transits.get("c6")!.ticket.hopId!)!;
  assert.equal(hop.state, "committed");
  assert.equal(h.w.entries.get(lobby.entryId!)!.matchId, a.matchId, "the session is committed back into A");
  // The client (or a script) replays the old lobby ticket into A before it joins with the transit ticket.
  let err = "";
  try {
    await h.dir.admit(lobby, { mapHash: mt(a).mapRt.hash });
  } catch (e) {
    err = e instanceof ServerError ? e.message : String(e);
  }
  assert.equal(err, WORLD_JOIN_ERR.IN_TRANSIT, "a stale lobby ticket never admits a session that left this room through a gate");
  assert.equal(mt(a).allRuntimes().filter((r) => r.userId === "c6" && r.pub.alive).length, 0, "no runtime from the lobby's loadout");
  // The transit ticket places it once, with what it carried.
  const msg = h.transits.get("c6")!;
  await h.dir.admit(msg.ticket, { mapHash: mt(a).mapRt.hash });
  assert.equal(hop.state, "arrived");
  assert.equal(mt(a).allRuntimes().filter((r) => r.userId === "c6" && r.pub.alive).length, 1);
  // Back on A's map, the same lobby ticket is a plain rejoin of that runtime.
  await h.dir.admit(lobby, { mapHash: mt(a).mapRt.hash });
  assert.equal(mt(a).allRuntimes().filter((r) => r.userId === "c6" && r.pub.alive).length, 1);
});
