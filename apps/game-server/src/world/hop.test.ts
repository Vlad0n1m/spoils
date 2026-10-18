/**
 * The hop protocol end to end in one process (WP-8; docs/HEX_WORLD.md §7.6, plan WP-8 «Тесты»): two and three tile
 * rooms (real s1a maps, real Match, GateSystem, HopDriver, arrivals) against the in-memory W (fake-w.ts: the web's
 * state machine with the shared verdicts), a crash or a lost message injected at every step of the protocol:
 *   - the happy path T1 → T2 and back, the parked index on the return, the ledger's `transferred`;
 *   - double arrive (client and server) in one tick; a dead raider's transit ticket used again;
 *   - a reconnect on every tick of the freeze (`in_transit`);
 *   - W down for HOP.ABORT_AFTER_MS and longer (frozen and safe, then abort until a clear answer);
 *   - the commit's answer lost (the abort answers the commit: the raider goes to B, never unfreezes);
 *   - a commit past RESERVE_TTL_MS (409 expired: unfreeze); host B dead between reserve and commit (409);
 *   - room A's end with a reserved and a committed hop (inflight: MIA by the leg, or void when W was unreachable);
 *   - a host crash at every step: A after the reserve (in the channel, frozen with its commits lost) and after the
 *     commit, B after the commit and after W's arrive; a commit W closed with B before the arrival answers `settled`;
 *   - the leg report (kills with the victim's session) carried in the snapshot;
 *   - a soak of random hops with random faults: no uid is ever on two raiders at once, every uid ends in exactly
 *     one place.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GATE,
  HOP,
  TILE,
  XP,
  hexLayout,
  mulberry32,
  type GateEvMsg,
  type JoinTicket,
  type MapId,
  type NeighbourState,
  type PlayerExitReport,
  type TransitMsg,
} from "@extract/shared";
import { Match } from "../sim/match.js";
import { counterUid, snapshotOf } from "../sim/test-utils.js";
import { killPlayer } from "../sim/death.js";
import { extractPlayer } from "../sim/extraction.js";
import { carriedItems } from "../sim/bag.js";
import { cloneItem } from "../sim/items.js";
import { creditRaidXp } from "../sim/xp.js";
import type { PlayerRuntime } from "../sim/types.js";
import { HopDriver } from "./hop.js";
import { arrive, newArrivalBook, type ArrivalBook, type ArrivalOutcome } from "./arrivals.js";
import { FakeW } from "./fake-w.js";

const L = hexLayout();
const A = "1,0"; // T1
const B = "2,0"; // T2 (a neighbour of A)
const C = "1,-1"; // T1 (a neighbour of A)
const T0 = 1_900_000_000_000;
const TICK = 50;

interface Room {
  key: string;
  m: Match;
  book: ArrivalBook;
  driver: HopDriver;
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

class World {
  readonly wall = { t: T0 };
  readonly w = new FakeW(() => this.wall.t);
  readonly rooms = new Map<string, Room>();
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private timerSeq = 0;
  /** TRANSIT messages the clients got, by user (the newest). */
  readonly transits = new Map<string, TransitMsg>();
  readonly denies: Array<GateEvMsg & { userId: string }> = [];
  readonly exits: PlayerExitReport[] = [];
  /** Users told their crossing closed (W closed the committed hop with B before the arrival: event hopSettled). */
  readonly settled = new Set<string>();
  /** Checked every tick: no uid on two living raiders at once (HW §7.6 H1, H3). */
  dupCheck = true;
  /** Rooms whose host process died (crash): they step no more, their runtimes are gone with it. */
  readonly crashed = new Set<string>();
  private nextBeat = 0;

  constructor(keys: string[], private seed = 7) {
    for (const key of keys) {
      const t = L.byKey.get(key)!;
      const m = new Match({
        roster: [],
        rng: mulberry32(this.seed++),
        mapId: t.mapId as MapId,
        mapSeed: 5,
        lootSeed: 99,
        newUid: counterUid,
        now: () => this.wall.t,
        strictLedger: true,
        envSeed: 1,
        weatherOverride: "clear",
        npcBrains: false,
        marauders: false,
        bosses: false,
        mode: "live",
        world: {
          cycleId: 1000,
          shard: 0,
          cycleStartsAt: T0 - 60_000,
          entryCloseMs: TILE.CYCLE_MS - TILE.LOBBY_ENTRY_CLOSE_MS,
          bossEvent: null,
          tile: { worldId: "eu1", key, tier: t.tier, siteKind: "idle", reopenEmpty: false, evacLeft: 0 },
        },
      });
      const driver = new HopDriver(m.gates, m.state.matchId, {
        reserve: (r) => this.w.reserve(r),
        commit: (r) => this.w.commit(r),
        abort: (r) => this.w.abort(r),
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
      this.w.addRoom(m.state.matchId, key, T0 - 60_000 + TILE.CYCLE_MS);
      this.rooms.set(key, { key, m, book: newArrivalBook(), driver });
      // The room clock follows the wall from its first step.
      m.step(0);
      m.drainEvents();
    }
    this.beat();
  }

  room(key: string): Room {
    return this.rooms.get(key)!;
  }
  byMatch(matchId: string): Room | undefined {
    return [...this.rooms.values()].find((r) => r.m.state.matchId === matchId);
  }

  /** The assignment's neighbours as the host would get them (every room's state from W's view). */
  beat(): void {
    const ns: NeighbourState[] = [];
    for (const r of this.rooms.values()) {
      const wr = this.w.rooms.get(r.m.state.matchId)!;
      ns.push({ key: r.key, alive: wr.alive, sealed: false, cycle: 1000, wipeAt: wr.endsAt, held: 0, cap: 24, protocolV: 2, matchId: wr.running ? r.m.state.matchId : null, hostPath: "" });
    }
    for (const r of this.rooms.values()) if (!this.crashed.has(r.key)) r.m.gates.setNeighbours(ns, this.wall.t);
  }

  /** The host of room `key` dies (HW §7.6 «Сбои»): its room steps no more, and its next boot's void-orphans voids it at W. */
  crash(key: string): void {
    const r = this.room(key);
    r.driver.stop();
    this.crashed.add(key);
    this.w.voidRoom(r.m.state.matchId);
  }

  async tick(ms = TICK): Promise<void> {
    this.wall.t += ms;
    for (const r of this.rooms.values()) if (!this.crashed.has(r.key)) r.m.step(ms);
    const due = this.timers.filter((x) => x.at <= this.wall.t).sort((a, b) => a.at - b.at || a.id - b.id);
    this.timers = this.timers.filter((x) => x.at > this.wall.t);
    for (const t of due) t.fn();
    await flush();
    for (const r of this.rooms.values()) {
      if (this.crashed.has(r.key)) continue;
      for (const e of r.m.drainEvents()) {
        if (e.type === "transit") this.transits.set(e.userId, e.msg);
        else if (e.type === "hopSettled") this.settled.add(e.userId);
        else if (e.type === "exit") {
          this.exits.push(e.report);
          this.w.exit(e.report);
        } else if (e.type === "gate") {
          const rt = r.m.allRuntimes()[e.to];
          this.denies.push({ ...e.msg, userId: rt?.userId ?? "" });
        }
      }
    }
    if (this.wall.t >= this.nextBeat) {
      this.nextBeat = this.wall.t + 2_000;
      this.beat();
    }
    if (this.dupCheck) this.assertNoDuplicates();
  }

  async run(ms: number): Promise<void> {
    for (let t = 0; t < ms; t += TICK) await this.tick(TICK);
  }

  async until(cond: () => boolean, maxMs = 30_000): Promise<void> {
    for (let t = 0; t < maxMs && !cond(); t += TICK) await this.tick(TICK);
    assert.ok(cond(), "condition reached in time");
  }

  /** A lobby entry with a rifle, armor and a backpack (uids W tracks) and 60 rounds. */
  enter(key: string, userId: string, o: { gateFlags?: number; firstCrossing?: boolean } = {}): PlayerRuntime {
    const r = this.room(key);
    const n = this.w.entries.size;
    const snap = snapshotOf(userId, [
      { def: "rifle", key: "w1", uid: `${userId}-rifle`, rarity: 1, dur: 100 },
      { def: "armor_2", key: "armor", uid: `${userId}-armor`, rarity: 1, dur: 60 },
      { def: "backpack_1", key: "bp", uid: `${userId}-bp`, dur: 100 },
      { def: "ammo_light", key: "p0", qty: 60 },
    ]);
    const entryId = `entry-${userId}-${n}`;
    const rt = r.m.addHuman({ entryId, userId, nickname: userId.toUpperCase(), loadoutId: snap.loadoutId, guest: false, level: 3, snapshot: snap, ...o });
    this.w.admit(entryId, userId, r.m.state.matchId, [`${userId}-rifle`, `${userId}-armor`, `${userId}-bp`]);
    return rt;
  }

  /** Stand `rt` inside the half-circle of the gate of `from` toward `to`. */
  toGate(rt: PlayerRuntime, from: string, to: string): number {
    const m = this.room(from).m;
    const v = m.gates.views.find((g) => g.to === to)!;
    const cx = m.map.shape!.cx;
    const cy = m.map.shape!.cy;
    const d = Math.hypot(cx - v.x, cy - v.y);
    rt.pub.x = v.x + ((cx - v.x) / d) * 120;
    rt.pub.y = v.y + ((cy - v.y) / d) * 120;
    return v.slot;
  }

  /** C2S.GATE of `rt` in room `from` toward `to` (the client's map hash = the world meta's). */
  gate(rt: PlayerRuntime, from: string, to: string): void {
    const m = this.room(from).m;
    const slot = this.toGate(rt, from, to);
    const v = m.gates.view(slot)!;
    m.gateStart(rt.id, slot, v.mapHash);
  }

  /** The client follows its TRANSIT: joins B with the transit ticket (the arrival path of B's admission). */
  join(userId: string, by: "client" | "server" = "client"): Promise<ArrivalOutcome> {
    const msg = this.transits.get(userId)!;
    const r = this.byMatch(msg.toMatch)!;
    return arrive(r.book, r.m, { hopId: msg.ticket.hopId!, entryId: msg.ticket.entryId!, matchId: msg.toMatch, by }, (q) => this.w.arrive(q), (q) => this.w.corrupt(q));
  }

  /** A join with ticket `t` (a rejoin's transit ticket): the arrival path of the ticket's room. */
  joinWith(t: JoinTicket, by: "client" | "server" = "client"): Promise<ArrivalOutcome> {
    const r = this.byMatch(t.matchId!)!;
    return arrive(r.book, r.m, { hopId: t.hopId!, entryId: t.entryId!, matchId: t.matchId!, by }, (q) => this.w.arrive(q), (q) => this.w.corrupt(q));
  }

  /** Room `key`'s wipe as its host reports it: the MIA exits, then raids/end (with `inflight` and the listed entries). */
  async wipeAndEnd(key: string): Promise<ReturnType<FakeW["end"]>> {
    const m = this.room(key).m;
    this.room(key).driver.stop();
    m.wipe();
    await this.tick();
    return this.w.end(m.state.matchId, m.report!.inflight ?? [], m.report!.entries);
  }

  /** The runtime of `userId` on the map of `key` (alive), or undefined. */
  rtIn(key: string, userId: string): PlayerRuntime | undefined {
    const rt = this.room(key).m.currentOf(userId);
    return rt?.pub.alive ? rt : undefined;
  }

  /** No uid is carried by two living raiders (frozen ones included) across every room at once. */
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
}

const uidsOf = (u: string) => [`${u}-rifle`, `${u}-armor`, `${u}-bp`];

test("T1 → T2 → T1: reserve at 3 s, freeze at 5 s, commit moves everything once; the return takes the parked index", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "u1");
  const indexA = rt.rosterIndex;
  W.gate(rt, A, B);
  assert.ok(rt.gate, "the channel runs");
  assert.ok(rt.self.gateChannelAt > 0);
  await W.run(HOP.RESERVE_AT_MS - TICK);
  assert.equal(W.w.calls.filter((c) => c.call === "reserve").length, 0);
  await W.run(2 * TICK);
  assert.equal(W.w.calls.filter((c) => c.call === "reserve").length, 1, "one reserve at RESERVE_AT_MS");
  await W.until(() => W.transits.has("u1"), GATE.CHANNEL_MS + 2_000);
  const mA = W.room(A).m;
  assert.equal(rt.hopped, true);
  assert.equal(rt.pub.alive, false);
  for (const u of uidsOf("u1")) {
    assert.equal(mA.ledger.resolved.get(u), "transferred");
    assert.equal(W.w.items.get(u), W.room(B).m.state.matchId);
  }
  assert.equal(await W.join("u1"), "here");
  const inB = W.rtIn(B, "u1")!;
  assert.ok(inB, "on B's map");
  assert.equal(inB.legNo, 1);
  assert.deepEqual(carriedItems(inB).filter((c) => c.item.uid).map((c) => c.item.uid).sort(), uidsOf("u1").sort());
  assert.equal(inB.self.shieldUntil > W.room(B).m.clock, true, "the arrival shield holds");
  assert.ok(inB.self.gateReadyAt > W.room(B).m.clock, "GATE.COOLDOWN_MS");
  assert.equal(W.room(B).m.gates.shielded(inB), true);
  // READY: the shield ends SHIELD_READY_MS later.
  W.room(B).m.gateReady(inB.id);
  assert.ok(inB.self.shieldUntil - W.room(B).m.clock <= GATE.SHIELD_READY_MS);
  // Back to A (after the cooldown): the same index, a new life.
  await W.run(GATE.COOLDOWN_MS + 500);
  W.gate(inB, B, A);
  await W.until(() => W.transits.get("u1")?.toMatch === mA.state.matchId, GATE.CHANNEL_MS + 2_000);
  assert.equal(await W.join("u1"), "here");
  const back = W.rtIn(A, "u1")!;
  assert.equal(back.rosterIndex, indexA, "the parked index (HW §7.8)");
  assert.equal(back.legNo, 2);
  assert.equal(back.life, 1);
  // Extract on T1: one exit of the session, its leg.
  extractPlayer(mA, back);
  await W.tick();
  assert.equal(W.exits.length, 1);
  assert.equal(W.exits[0]!.legNo, 2);
  for (const u of uidsOf("u1")) assert.equal(W.w.items.get(u), "stash:u1");
});

test("double arrive (client and server) in one tick: one runtime; a dead raider's transit ticket used again places nothing", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "u2");
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("u2"));
  const [a, b] = await Promise.all([W.join("u2", "client"), W.join("u2", "server")]);
  assert.deepEqual([a, b], ["here", "here"]);
  const mB = W.room(B).m;
  assert.equal(mB.allRuntimes().filter((r) => r.userId === "u2").length, 1);
  assert.equal(W.w.calls.filter((c) => c.call === "arrive").length, 1, "one W call: the second waited for the first");
  // Dies in B; the same transit ticket again: W says already_arrived, nobody to rejoin → exit settling.
  killPlayer(mB, W.rtIn(B, "u2")!, null, "");
  await W.tick();
  assert.equal(await W.join("u2"), "settling");
  assert.equal(mB.allRuntimes().filter((r) => r.userId === "u2").length, 1);
});

test("the arrive's answer is lost: W marked the hop arrived; the repeat brings the snapshot again — placed once, never twice", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "r1");
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("r1"));
  const hopId = W.transits.get("r1")!.ticket.hopId!;
  const rB = W.room(B);
  W.w.fault("arrive", "drop_answer", 1);
  assert.equal(await W.join("r1"), "unavailable");
  assert.equal(W.w.hops.get(hopId)!.state, "arrived", "W applied it");
  assert.equal(W.rtIn(B, "r1"), undefined, "nobody on B's map yet");
  assert.equal(rB.book.unanswered.get(hopId), rt.entryId, "the room keeps it to ask again");
  // The client's join again and the room's own retry in one tick: the same snapshot, one runtime.
  const msg = W.transits.get("r1")!;
  const [a, b] = await Promise.all([
    W.join("r1", "client"),
    arrive(rB.book, rB.m, { hopId, entryId: msg.ticket.entryId!, matchId: msg.toMatch, by: "server" }, (q) => W.w.arrive(q), (q) => W.w.corrupt(q)),
  ]);
  assert.deepEqual([a, b], ["here", "here"]);
  assert.equal(rB.m.allRuntimes().filter((r) => r.userId === "r1").length, 1);
  assert.equal(rB.book.unanswered.size, 0);
  const inB = W.rtIn(B, "r1")!;
  assert.deepEqual(carriedItems(inB).filter((c) => c.item.uid).map((c) => c.item.uid).sort(), uidsOf("r1").sort());
  // Killed in B, the exit not yet at W (the entry still active on that leg): W sends the snapshot again, B places nothing.
  killPlayer(rB.m, inB, null, "");
  assert.equal(await W.join("r1"), "settling");
  assert.equal(rB.m.allRuntimes().filter((r) => r.userId === "r1").length, 1);
  await W.tick();
  assert.equal(await W.join("r1"), "settling");
  assert.equal(rB.m.allRuntimes().filter((r) => r.userId === "r1").length, 1);
});

test("a reconnect on every tick of the freeze answers in_transit; the frozen raider is hidden, unhurt and takes no input", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "u3");
  const mA = W.room(A).m;
  W.w.fault("commit", "drop_request", 3);
  W.gate(rt, A, B);
  await W.until(() => !!rt.transit);
  let ticks = 0;
  while (rt.transit) {
    assert.equal(mA.gates.inTransit("u3"), true);
    assert.equal(mA.currentOf("u3"), undefined, "not in the rejoin maps");
    assert.equal(mA.attachHuman("u3", `s${ticks}`), null);
    assert.equal(mA.enqueueInput(rt.id, { seq: 100 + ticks, mx: 1, my: 0, aim: 0, fire: true }), false);
    await W.tick();
    ticks++;
  }
  assert.ok(ticks > 3);
  assert.ok(W.transits.has("u3"));
});

test("W down for longer than ABORT_AFTER_MS: frozen and safe, abort until a clear answer — aborted unfreezes at the gate", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "u4");
  W.gate(rt, A, B);
  await W.until(() => rt.gate?.reserve === "ok");
  W.w.down = true;
  await W.until(() => !!rt.transit);
  await W.run(HOP.ABORT_AFTER_MS + 2_000);
  assert.ok(rt.transit, "still frozen: only an answer unfreezes");
  assert.equal(rt.pub.alive, true);
  assert.ok(W.w.calls.some((c) => c.call === "abort"), "aborts after ABORT_AFTER_MS");
  // An attacker meanwhile: nothing lands on a frozen raider.
  const hp = rt.pub.hp;
  const { damagePlayer } = await import("../sim/combat.js");
  damagePlayer(W.room(A).m, rt, 50, null, "", rt.pub.x, rt.pub.y);
  assert.equal(rt.pub.hp, hp);
  W.w.down = false;
  await W.until(() => !rt.transit);
  assert.equal(rt.pub.alive, true);
  assert.equal(rt.hopped, undefined);
  assert.ok(W.denies.some((d) => d.userId === "u4" && d.deny === "failed"), "Gate failed — try again");
  for (const u of uidsOf("u4")) assert.equal(W.w.items.get(u), W.room(A).m.state.matchId);
  assert.equal(W.room(A).m.currentOf("u4"), rt, "back in the rejoin maps");
});

test("the commit's answer is lost: the abort answers with the commit — the raider goes to B, never unfreezes", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "u5");
  W.w.fault("commit", "drop_answer", 99);
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("u5"), GATE.CHANNEL_MS + HOP.ABORT_AFTER_MS + 4_000);
  assert.equal(rt.hopped, true);
  const commits = W.w.calls.filter((c) => c.call === "commit").length;
  assert.ok(commits >= 2, "commit retried");
  assert.ok(W.w.calls.some((c) => c.call === "abort" && c.answered), "the abort got the stored answer");
  assert.equal(W.denies.filter((d) => d.userId === "u5" && d.deny === "failed").length, 0);
  assert.equal(await W.join("u5"), "here");
});

test("a commit past RESERVE_TTL_MS → 409 expired: the raider stands at the gate again with everything", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "u6");
  W.w.fault("commit", "drop_request", 1);
  W.gate(rt, A, B);
  await W.until(() => !!rt.transit);
  const hop = [...W.w.hops.values()].find((h) => h.userId === "u6")!;
  hop.reservedAt -= HOP.RESERVE_TTL_MS;
  await W.until(() => !rt.transit);
  assert.equal(W.w.hops.get(hop.hopId)!.state, "expired");
  assert.equal(rt.pub.alive, true);
  for (const u of uidsOf("u6")) assert.equal(W.w.items.get(u), W.room(A).m.state.matchId);
});

test("host B dead between reserve and commit → 409, the raider in A loses nothing", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "u7");
  W.gate(rt, A, B);
  await W.until(() => rt.gate?.reserve === "ok");
  W.w.rooms.get(W.room(B).m.state.matchId)!.alive = false;
  // The freeze, the commit's 409 and the unfreeze can happen within one tick.
  await W.until(() => W.denies.some((d) => d.userId === "u7" && d.deny === "failed"));
  assert.equal(rt.transit, null);
  assert.equal(rt.pub.alive, true);
  for (const u of uidsOf("u7")) assert.equal(W.w.items.get(u), W.room(A).m.state.matchId);
});

test("room A ends with a reserved and a committed hop: inflight MIA by the leg, the committed one's ticket; W unreachable ≥ ABORT_AFTER_MS → void", async () => {
  const W = new World([A, B, C]);
  const mA = W.room(A).m;
  const p1 = W.enter(A, "u8");
  const p2 = W.enter(A, "u9");
  const p3 = W.enter(A, "u10");
  // u9 crosses; u8 freezes with its commits lost before W (reserved at W); u10 freezes with W down.
  W.gate(p2, A, B);
  await W.until(() => W.transits.has("u9"));
  W.w.fault("commit", "drop_request", 99, (b) => (b as { snapshot: { userId: string } }).snapshot.userId === "u8");
  await W.run(GATE.COOLDOWN_MS);
  W.gate(p1, A, B);
  await W.until(() => !!p1.transit);
  W.gate(p3, A, C);
  await W.run(HOP.RESERVE_AT_MS + 2 * TICK);
  W.w.down = true;
  await W.until(() => !!p3.transit);
  await W.run(HOP.ABORT_AFTER_MS + 1_000);
  assert.ok(p1.transit && p3.transit);
  W.w.down = false;
  W.w.faults.length = 0;
  // The wipe: no MIA exit for the frozen ones; the end report lists them in `inflight`.
  // (u8's commits are lost on the way in: W sees only its abort-free reserve — the abort comes next tick, so end first.)
  for (const r of W.rooms.values()) r.driver.stop();
  mA.wipe();
  const ended = mA.report!;
  assert.deepEqual(ended.participants.map((p) => p.userId).sort(), [], "no participant: one left, two frozen");
  const inflight = ended.inflight!;
  assert.deepEqual(inflight.map((h) => h.userId).sort(), ["u10", "u8"]);
  const u8 = inflight.find((h) => h.userId === "u8")!;
  const u10 = inflight.find((h) => h.userId === "u10")!;
  assert.ok(u8.commitUnreachableMs >= HOP.ABORT_AFTER_MS, "u8's commits never reached W either");
  assert.ok(u10.commitUnreachableMs >= HOP.ABORT_AFTER_MS);
  assert.equal(u8.report.exit, "mia");
  assert.deepEqual(u8.report.lost.filter((s) => s.uid).map((s) => s.uid).sort(), uidsOf("u8").sort());
  const transit = W.w.end(mA.state.matchId, inflight, ended.entries);
  assert.deepEqual(transit.map((t) => t.userId), ["u9"], "the committed hop's ticket in the end's answer");
  for (const u of [...uidsOf("u8"), ...uidsOf("u10")]) assert.equal(W.w.items.get(u)?.startsWith("stash:"), true, "void: W was unreachable");
  for (const u of uidsOf("u9")) assert.equal(W.w.items.get(u), W.room(B).m.state.matchId);
  assert.deepEqual(mA.ledgerGaps(), []);
});

test("the commit's answer lands after A's wipe: the client still gets TRANSIT, the ledger resolves once", async () => {
  const W = new World([A, B]);
  const mA = W.room(A).m;
  const p = W.enter(A, "u12");
  W.w.fault("commit", "drop_request", 1);
  W.gate(p, A, B);
  await W.until(() => !!p.transit);
  // The wipe while the retry is pending (strict ledger: a second resolution would throw).
  mA.wipe();
  assert.equal(mA.report!.inflight!.length, 1);
  await W.until(() => W.transits.has("u12"), 5_000);
  assert.deepEqual(mA.ledgerGaps(), []);
  assert.equal(mA.ledger.anomalies.length, 0);
});

test("room A ends with a frozen hop W did answer recently: MIA by its attached leg", async () => {
  const W = new World([A, B]);
  const mA = W.room(A).m;
  const p = W.enter(A, "u11");
  W.w.fault("commit", "drop_request", 2);
  W.gate(p, A, B);
  await W.until(() => !!p.transit);
  for (const r of W.rooms.values()) r.driver.stop();
  mA.wipe();
  const inflight = mA.report!.inflight!;
  assert.equal(inflight.length, 1);
  assert.ok(inflight[0]!.commitUnreachableMs < HOP.ABORT_AFTER_MS);
  W.w.end(mA.state.matchId, inflight, mA.report!.entries);
  for (const u of uidsOf("u11")) assert.equal(W.w.items.get(u), "destroyed", "MIA");
});

test("a kill in A rides in the hop's leg with the victim's session; B's exit report holds only its own leg", async () => {
  const W = new World([A, B]);
  const mA = W.room(A).m;
  const killer = W.enter(A, "k1");
  const victim = W.enter(A, "v1");
  killPlayer(mA, victim, killer, "rifle");
  await W.tick();
  let snapLeg: unknown = null;
  const commit = W.w.commit.bind(W.w);
  W.w.commit = async (req) => {
    snapLeg = req.snapshot.leg;
    return commit(req);
  };
  W.gate(killer, A, B);
  await W.until(() => W.transits.has("k1"));
  const leg = snapLeg as { kills: Array<{ victimUserId: string; victimEntryId?: string; tier: number }>; victims: string[]; legNo: number };
  assert.equal(leg.legNo, 0);
  assert.deepEqual(leg.victims, ["v1"]);
  assert.equal(leg.kills[0]!.victimUserId, "v1");
  assert.equal(leg.kills[0]!.victimEntryId, victim.entryId);
  assert.equal(leg.kills[0]!.tier, 1);
  await W.join("k1");
  const inB = W.rtIn(B, "k1")!;
  assert.equal(inB.self.kills, 0, "B's leg starts at zero");
  await W.run(1_000);
  extractPlayer(W.room(B).m, inB);
  await W.tick();
  const r = W.exits.find((x) => x.userId === "k1")!;
  assert.deepEqual(r.victims, []);
  assert.equal(r.legNo, 1);
  assert.equal(r.tierMs![1]! > 0, true, "time on T2");
});

test("B refuses a snapshot damaged on the way and tells W: the severity-3 flag, the session voided (gear back), nothing placed", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "c1");
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("c1"));
  const hopId = W.transits.get("c1")!.ticket.hopId!;
  W.w.fault("arrive", "tamper_answer");
  assert.equal(await W.join("c1"), "corrupt");
  assert.equal(W.rtIn(B, "c1"), undefined, "never placed");
  assert.equal(W.room(B).m.allRuntimes().filter((r) => r.userId === "c1").length, 0);
  assert.deepEqual(W.w.flags, [{ hopId, severity: 3, by: "B", reason: "items_hash" }]);
  assert.equal(W.w.entries.get(rt.entryId)!.status, "voided");
  for (const u of uidsOf("c1")) assert.equal(W.w.items.get(u), "stash:c1", "the player loses nothing to it");
  // The ticket again (a reconnect): the hop is closed — nothing placed, no second flag.
  assert.equal(await W.join("c1"), "settling");
  assert.equal(W.w.flags.length, 1);
});

test("W's own check at the arrive: a stored snapshot that does not add up is refused and settled (W flags it)", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "c2");
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("c2"));
  const hopId = W.transits.get("c2")!.ticket.hopId!;
  const h = W.w.hops.get(hopId)!;
  h.snapshot = { ...h.snapshot!, items: h.snapshot!.items.filter((i) => i.uid !== "c2-armor") };
  assert.equal(await W.join("c2"), "refused");
  assert.equal(W.rtIn(B, "c2"), undefined);
  assert.deepEqual(W.w.flags, [{ hopId, severity: 3, by: "W", reason: "items_hash" }]);
  assert.equal(W.w.entries.get(rt.entryId)!.status, "voided");
});

test("the leg carries its boss lives and the session's arrivals; the next leg starts with none of the bosses", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "b1");
  // A boss life this leg killed (death.ts records it; tile rooms of this test run without bosses).
  const life = { bossId: `${W.room(A).m.state.matchId}#n9`, kind: "warden" as const, tier: 1 as const, dmgBps: 10_000 };
  rt.bossHits = [life];
  rt.stats.bossKills = 1;
  let leg: { bossHits: unknown[]; stats: { bossKills: number } } | null = null;
  let arrivals: string[] | undefined;
  const commit = W.w.commit.bind(W.w);
  W.w.commit = async (req) => {
    leg = req.snapshot.leg as never;
    arrivals = req.snapshot.arrivals;
    return commit(req);
  };
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("b1"));
  assert.deepEqual(leg!.bossHits, [life]);
  assert.equal(leg!.stats.bossKills, 1);
  assert.equal(arrivals, undefined, "a lobby entry has crossed nothing yet");
  assert.equal(await W.join("b1"), "here");
  const inB = W.rtIn(B, "b1")!;
  assert.deepEqual(inB.bossHits, [], "B's leg starts empty");
  assert.deepEqual(inB.arrivals, [`${B}#1000`], "this arrival");
  await W.run(GATE.COOLDOWN_MS + 500);
  W.gate(inB, B, A);
  await W.until(() => W.transits.get("b1")?.toMatch === W.room(A).m.state.matchId);
  assert.deepEqual(arrivals, [`${B}#1000`], "carried in the snapshot");
  assert.equal(await W.join("b1"), "here");
  assert.deepEqual(W.rtIn(A, "b1")!.arrivals, [`${B}#1000`, `${A}#1000`]);
  extractPlayer(W.room(A).m, W.rtIn(A, "b1")!);
  await W.tick();
  assert.deepEqual(W.exits.find((x) => x.userId === "b1")!.bossHits, [], "the final leg's report: its own boss lives only");
});

test("crash: A's host dies after W committed (the answer lost) — the session is in B; the rejoin's fresh transit ticket places it once", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "x1");
  W.w.fault("commit", "drop_answer", 99);
  W.gate(rt, A, B);
  await W.until(() => [...W.w.hops.values()].some((h) => h.userId === "x1" && h.state === "committed"));
  const hop = [...W.w.hops.values()].find((h) => h.userId === "x1")!;
  assert.ok(rt.transit, "A still waits for an answer, frozen");
  W.crash(A);
  // void-orphans of A: the session moved to B with the commit, so nothing of it is in A any more.
  const mB = W.room(B).m.state.matchId;
  assert.equal(W.w.entries.get(rt.entryId)!.status, "active");
  for (const u of uidsOf("x1")) assert.equal(W.w.items.get(u), mB);
  assert.equal(W.transits.has("x1"), false, "A never told the client");
  // The client reconnects: rejoin by the hop's state (committed) — a transit ticket into B with that hop.
  const rj = W.w.rejoin("x1");
  assert.ok(rj && rj.status === "rejoin" && rj.matchId === mB && rj.ticket?.hopId === hop.hopId, JSON.stringify(rj));
  assert.equal(await W.joinWith(rj.ticket!), "here");
  assert.equal(await W.joinWith(rj.ticket!), "here", "the same ticket again: the runtime B placed");
  assert.equal(W.room(B).m.allRuntimes().filter((r) => r.userId === "x1").length, 1);
  assert.equal(W.w.calls.filter((c) => c.call === "arrive").length, 1);
  const inB = W.rtIn(B, "x1")!;
  assert.deepEqual(carriedItems(inB).filter((c) => c.item.uid).map((c) => c.item.uid).sort(), uidsOf("x1").sort());
  // After the arrival the rejoin is a plain one into B.
  const again = W.w.rejoin("x1");
  assert.ok(again && again.status === "rejoin" && !again.ticket);
  // B's wipe: MIA on T2 — every uid ends in one place.
  await W.wipeAndEnd(B);
  for (const u of uidsOf("x1")) assert.equal(W.w.items.get(u), "destroyed");
  assert.equal(W.w.entries.get(rt.entryId)!.status, "exited");
});

test("crash: A's host dies after the commit and nobody rejoins — B claims the hop after ARRIVE_GRACE_MS (by: server); a later rejoin is a plain one", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "x2");
  W.w.fault("commit", "drop_answer", 99);
  W.gate(rt, A, B);
  await W.until(() => [...W.w.hops.values()].some((h) => h.userId === "x2" && h.state === "committed"));
  W.crash(A);
  const rB = W.room(B);
  // The assignment's hops (W hopsInto): the committed hop with W's commit time. Not yet past the grace — nothing.
  const [ah] = W.w.assigned([rB.m.state.matchId]);
  assert.ok(ah && ah.state === "committed" && ah.committedAt !== null);
  assert.ok(W.wall.t - ah.committedAt! < HOP.ARRIVE_GRACE_MS);
  await W.run(HOP.ARRIVE_GRACE_MS);
  assert.ok(W.wall.t - ah.committedAt! >= HOP.ARRIVE_GRACE_MS);
  assert.equal(await arrive(rB.book, rB.m, { hopId: ah.hopId, entryId: ah.entryId, matchId: ah.toMatch, by: "server" }, (q) => W.w.arrive(q), (q) => W.w.corrupt(q)), "here");
  const body = W.rtIn(B, "x2")!;
  assert.ok(body, "a body without a client stands in B");
  assert.equal(body.connected, false);
  assert.equal(W.w.calls.filter((c) => c.call === "arrive" && (c.body as { by: string }).by === "server").length, 1);
  assert.deepEqual(W.w.assigned([rB.m.state.matchId]), [], "the hop is no longer open");
  const rj = W.w.rejoin("x2");
  assert.ok(rj && rj.status === "rejoin" && rj.matchId === rB.m.state.matchId && !rj.ticket, "arrived → a plain rejoin into B");
  assert.equal(rB.m.attachHuman("x2", "s-x2"), body, "the client takes over the body");
  assert.equal(body.connected, true);
});

test("crash: B's host dies between W's arrive (arrived, the answer lost) and the placement — void of B: the gear back, nothing placed anywhere", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "x3");
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("x3"));
  const hopId = W.transits.get("x3")!.ticket.hopId!;
  W.w.fault("arrive", "drop_answer", 1);
  assert.equal(await W.join("x3"), "unavailable");
  assert.equal(W.w.hops.get(hopId)!.state, "arrived", "W handed the snapshot out");
  assert.equal(W.rtIn(B, "x3"), undefined);
  W.crash(B);
  assert.equal(W.w.entries.get(rt.entryId)!.status, "voided");
  for (const u of uidsOf("x3")) assert.equal(W.w.items.get(u), "stash:x3", "void of B: the gear back to its owner");
  assert.equal(W.w.rejoin("x3"), null, "no session to rejoin");
  assert.equal(W.rtIn(A, "x3"), undefined);
});

test("crash: B's host dies after the commit, before any arrive — the committed hop closes with the void (п. 563): no ticket from the rejoin or A's end", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "x4");
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("x4"));
  const hopId = W.transits.get("x4")!.ticket.hopId!;
  W.crash(B);
  const h = W.w.hops.get(hopId)!;
  assert.deepEqual({ state: h.state, closed: h.closed }, { state: "arrived", closed: "room_void" });
  assert.equal(W.w.entries.get(rt.entryId)!.status, "voided");
  for (const u of uidsOf("x4")) assert.equal(W.w.items.get(u), "stash:x4");
  assert.equal(W.w.rejoin("x4"), null);
  assert.deepEqual(await W.wipeAndEnd(A), [], "A's end hands out no ticket into the voided room");
  assert.equal(await W.join("x4"), "settling", "the old transit ticket places nothing");
});

test("B wipes before it asks again after a lost arrive answer: void (the gear back), not MIA — the room never placed it (п. 563)", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "x5");
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("x5"));
  const hopId = W.transits.get("x5")!.ticket.hopId!;
  const rB = W.room(B);
  W.w.fault("arrive", "drop_answer", 1);
  assert.equal(await W.join("x5"), "unavailable");
  assert.equal(rB.book.unanswered.get(hopId), rt.entryId);
  await W.wipeAndEnd(B);
  assert.equal(W.w.entries.get(rt.entryId)!.status, "voided");
  for (const u of uidsOf("x5")) assert.equal(W.w.items.get(u), "stash:x5");
  // The room's own ask after its end: W has nothing to hand out, nothing is placed.
  assert.equal(await arrive(rB.book, rB.m, { hopId, entryId: rt.entryId, matchId: rB.m.state.matchId, by: "server" }, (q) => W.w.arrive(q), (q) => W.w.corrupt(q)), "settling");
  assert.equal(rB.m.allRuntimes().filter((r) => r.userId === "x5").length, 0);
});

test("B's end with a committed hop that never arrived: MIA, and the hop closes — a repeated end of A hands out no ticket into the ended room", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "x6");
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("x6"));
  const hopId = W.transits.get("x6")!.ticket.hopId!;
  await W.wipeAndEnd(B);
  assert.equal(W.w.entries.get(rt.entryId)!.status, "exited", "MIA");
  assert.deepEqual({ state: W.w.hops.get(hopId)!.state, closed: W.w.hops.get(hopId)!.closed }, { state: "arrived", closed: "mia_unarrived" });
  for (const u of uidsOf("x6")) assert.equal(W.w.items.get(u), "destroyed");
  assert.deepEqual(await W.wipeAndEnd(A), []);
  assert.deepEqual(W.w.end(W.room(A).m.state.matchId), [], "a repeat of A's end either");
});

test("a reserve answer that lands after its channel broke, every abort of the cancel lost: the seat is given back (abort again, п. 564)", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "x7");
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const reserve = W.w.reserve.bind(W.w);
  W.w.reserve = async (req) => {
    const out = await reserve(req);
    await held;
    return out;
  };
  W.gate(rt, A, B);
  await W.until(() => [...W.w.hops.values()].some((h) => h.userId === "x7" && h.state === "reserved"));
  const hop = [...W.w.hops.values()].find((h) => h.userId === "x7")!;
  // Every pre-commit abort attempt is lost, then the raider walks out of the gate: the channel breaks.
  W.w.fault("abort", "drop_request", 4);
  rt.pub.x = W.room(A).m.map.shape!.cx;
  rt.pub.y = W.room(A).m.map.shape!.cy;
  await W.run(4_000);
  assert.equal(rt.gate, null, "the channel broke");
  assert.equal(W.w.calls.filter((c) => c.call === "abort").length, 4);
  assert.equal(hop.state, "reserved", "W still holds the seat and the one open hop");
  assert.deepEqual(W.w.rejoin("x7"), { status: "in_transit" });
  // The reserve's answer lands now: no channel waits for it — aborted again.
  release();
  await W.run(500);
  assert.equal(hop.state, "aborted");
  assert.equal(W.w.calls.filter((c) => c.call === "abort" && c.answered).length, 1);
  const rj = W.w.rejoin("x7");
  assert.ok(rj && rj.status === "rejoin" && rj.matchId === W.room(A).m.state.matchId);
  assert.equal(rt.transit ?? null, null);
  assert.equal(rt.pub.alive, true);
});

test("the in-raid XP estimate and the party drop cross the gate: B goes on from the session's raidXp and caps by its counts (п. 565)", async () => {
  const W = new World([A, B]);
  const rt = W.enter(A, "x8");
  rt.partyId = "0f0e0d0c-0b0a-4908-8706-050403020100";
  rt.dropId = "1a2b3c4d-1a2b-4c3d-8e4f-1a2b3c4d5e6f";
  rt.self.raidXp = 77;
  rt.stats.containersSearched = XP.CONTAINER_MAX;
  rt.victims.push("v1");
  W.gate(rt, A, B);
  await W.until(() => W.transits.has("x8"));
  assert.equal(await W.join("x8"), "here");
  const inB = W.rtIn(B, "x8")!;
  assert.equal(inB.self.raidXp, 77, "not 0 after the hop");
  assert.equal(inB.dropId, rt.dropId);
  assert.deepEqual(inB.xpBase, { containers: XP.CONTAINER_MAX, objectives: 0, victims: ["v1"] });
  // A container in B is past the session's XP.CONTAINER_MAX: no estimate for it (the web settles it the same way).
  inB.stats.containersSearched = 1;
  creditRaidXp(W.room(B).m, inB, "containers", 1);
  assert.equal(inB.self.raidXp, 77);
  creditRaidXp(W.room(B).m, inB, "npc", 1);
  assert.equal(inB.self.raidXp, 77 + XP.NPC);
  // The next hop carries the session's counts on.
  await W.run(GATE.COOLDOWN_MS + 500);
  let carried: unknown = null;
  const commit = W.w.commit.bind(W.w);
  W.w.commit = async (req) => {
    carried = req.snapshot.xp;
    return commit(req);
  };
  W.gate(inB, B, A);
  await W.until(() => W.transits.get("x8")?.toMatch === W.room(A).m.state.matchId);
  assert.deepEqual(carried, { raidXp: 77 + XP.NPC, containers: XP.CONTAINER_MAX + 1, objectives: 0, victims: ["v1"] });
});

test("crash: A's host dies after the reserve, before any commit — in the channel, and frozen with every commit lost: void of A — the gear back, the find lost, the hop expired, nothing in B", async () => {
  for (const point of ["channel", "frozen"] as const) {
    const W = new World([A, B]);
    const u = `y-${point}`;
    const rt = W.enter(A, u);
    const mA = W.room(A).m;
    // A find in A: a Worn field find (W has no row of it until a commit creates one).
    const find = mA.mint.field({ def: "pistol", rarity: 1, dur: 50 });
    mA.mint.onPick(rt, find);
    rt.self.slots.set("w2", cloneItem(find));
    if (point === "frozen") W.w.fault("commit", "drop_request", 99);
    W.gate(rt, A, B);
    await W.until(() => rt.gate?.reserve === "ok");
    if (point === "frozen") {
      await W.until(() => !!rt.transit);
      await W.run(500);
      assert.ok(rt.transit, "frozen: the commits never reached W");
    } else assert.equal(rt.transit ?? null, null, "still in the channel");
    const hop = [...W.w.hops.values()].find((h) => h.userId === u)!;
    assert.equal(hop.state, "reserved");
    W.crash(A);
    // HW §7.6 «Сбои» «Хост A упал до commit»: void-orphans A — the gear in A back, the finds lost; the hop expires.
    assert.equal(W.w.hops.get(hop.hopId)!.state, "expired", point);
    assert.equal(W.w.entries.get(rt.entryId)!.status, "voided");
    for (const x of uidsOf(u)) assert.equal(W.w.items.get(x), `stash:${u}`, `${point}: ${x}`);
    assert.equal(W.w.items.has(find.uid), false, "the find is lost: it never got a row");
    assert.equal(W.w.rejoin(u), null, "nothing to rejoin");
    assert.deepEqual(W.w.assigned([W.room(B).m.state.matchId]), [], "no open hop into B");
    assert.equal(W.room(B).m.allRuntimes().some((r) => r.userId === u), false, "nothing placed in B");
    await W.run(500);
    assert.equal(W.room(B).m.allRuntimes().some((r) => r.userId === u), false);
  }
});

test("a commit W closed with B before the arrival (B's end, B's crash, a corrupt snapshot) answers `settled` (п. 570): the frozen raider leaves A — no ticket, never back at the gate", async () => {
  for (const how of ["end", "crash", "corrupt"] as const) {
    const W = new World([A, B]);
    const u = `z-${how}`;
    const rt = W.enter(A, u);
    const mA = W.room(A).m;
    const mB = W.room(B).m.state.matchId;
    // W commits; every commit and abort answer to A is lost meanwhile: A stays frozen.
    W.w.fault("commit", "drop_answer", 99);
    W.w.fault("abort", "drop_answer", 99);
    W.gate(rt, A, B);
    await W.until(() => [...W.w.hops.values()].some((h) => h.userId === u && h.state === "committed"));
    const hop = [...W.w.hops.values()].find((h) => h.userId === u)!;
    assert.ok(rt.transit, "frozen");
    if (how === "end") await W.wipeAndEnd(B);
    else if (how === "crash") W.crash(B);
    else assert.deepEqual(await W.w.corrupt({ hopId: hop.hopId, matchId: mB, reason: "items_hash" }), { status: "voided" });
    assert.equal(W.w.hops.get(hop.hopId)!.state, "arrived", "closed");
    assert.equal(rt.transit?.hopId, hop.hopId, "A still waits, frozen");
    W.w.faults.length = 0;
    await W.until(() => !rt.transit, HOP.ABORT_AFTER_MS + 6_000);
    const last = W.w.calls.filter((c) => c.call === "abort" || c.call === "commit").at(-1)!;
    assert.equal(last.answered, true);
    assert.equal(rt.hopped, true, `${how}: the runtime left A`);
    assert.equal(rt.pub.alive, false);
    assert.equal(W.transits.has(u), false, "no ticket into a room that is gone");
    assert.ok(W.settled.has(u), "the client is told its raid is over");
    assert.equal(W.denies.some((d) => d.userId === u && d.deny === "failed"), false, "never back at the gate");
    assert.equal(mA.currentOf(u), undefined);
    for (const x of uidsOf(u)) assert.equal(mA.ledger.resolved.get(x), "transferred", `${how}: ${x}`);
    // Settled in B: MIA at its end (the gear gone), void at its crash or the corrupt settle (the gear back).
    for (const x of uidsOf(u)) assert.equal(W.w.items.get(x), how === "end" ? "destroyed" : `stash:${u}`, `${how}: ${x}`);
    assert.equal(W.w.rejoin(u), null);
    assert.deepEqual(await W.wipeAndEnd(A), [], "A's end hands out nothing either");
    assert.deepEqual(mA.ledgerGaps(), []);
  }
});

test("soak: random hops with random faults — no uid on two raiders at any tick, every uid ends in exactly one place", async () => {
  const W = new World([A, B, C], 21);
  const rng = mulberry32(2024);
  const users = Array.from({ length: 10 }, (_, i) => `s${i}`);
  for (const u of users) W.enter(rng() < 0.5 ? A : C, u);
  const nbr: Record<string, string[]> = { [A]: [B, C], [B]: [A], [C]: [A] };
  const pendingJoin = new Map<string, number>();
  for (let step = 0; step < 900; step++) {
    // Random faults on the calls and short W outages.
    if (rng() < 0.01) W.w.fault((["reserve", "commit", "abort", "arrive"] as const)[Math.floor(rng() * 4)]!, rng() < 0.5 ? "drop_request" : "drop_answer", 1 + Math.floor(rng() * 3));
    if (!W.w.down && rng() < 0.003) W.w.down = true;
    else if (W.w.down && rng() < 0.02) W.w.down = false;
    for (const u of users) {
      const t = W.transits.get(u);
      if (t && !pendingJoin.has(u) && !W.byMatch(t.toMatch)!.m.currentOf(u)?.pub.alive) {
        // A client joins 0–20 s later (past HOP.ARRIVE_GRACE_MS B claims it itself).
        pendingJoin.set(u, W.wall.t + Math.floor(rng() * 20_000));
      }
      const at = pendingJoin.get(u);
      if (at !== undefined && W.wall.t >= at) {
        const r = await W.join(u, W.wall.t - at > HOP.ARRIVE_GRACE_MS ? "server" : "client");
        if (r !== "unavailable") pendingJoin.delete(u);
        if (r === "here") W.transits.delete(u);
      }
      for (const key of [A, B, C]) {
        const rt = W.rtIn(key, u);
        if (!rt || rt.gate || rt.transit || rt.self.gateReadyAt > W.room(key).m.clock) continue;
        if (rng() < 0.02) W.gate(rt, key, nbr[key]![Math.floor(rng() * nbr[key]!.length)]!);
      }
    }
    await W.tick(100);
  }
  W.w.down = false;
  W.w.faults.length = 0;
  await W.run(HOP.ABORT_AFTER_MS + 4_000);
  for (const u of users) {
    if (W.transits.has(u)) await W.join(u, "server");
  }
  // Everyone still on a map leaves: extract on T1, MIA on T2.
  for (const key of [A, B, C]) {
    const m = W.room(key).m;
    for (const rt of [...m.allRuntimes()]) {
      if (rt.isNpc || !rt.pub.alive || rt.transit) continue;
      if (L.byKey.get(key)!.tier === 1) extractPlayer(m, rt);
    }
  }
  await W.tick();
  for (const r of W.rooms.values()) r.driver.stop();
  for (const key of [A, B, C]) {
    const m = W.room(key).m;
    m.wipe();
    await W.tick();
    W.w.end(m.state.matchId, m.report!.inflight ?? [], m.report!.entries);
    assert.deepEqual(m.ledgerGaps(), [], `${key}: every uid resolved once`);
  }
  for (const u of users) {
    for (const uid of uidsOf(u)) {
      const at = W.w.items.get(uid);
      assert.ok(at === `stash:${u}` || at === "destroyed", `${uid} ends in one place (${at})`);
    }
  }
  const committed = [...W.w.hops.values()].filter((h) => h.state === "committed" || h.state === "arrived").length;
  assert.ok(committed > 5, `the soak crossed gates (${committed} committed hops)`);
});
