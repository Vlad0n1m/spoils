/**
 * Hex tile rooms in the sim (WP-7; docs/HEX_WORLD.md §5.5, §6.5–§6.6, §7.8, §8.1, §10.7): a world-mode
 * Match on a real s1a tile map — crash reopen (0 items created), sleep and wake (no second container
 * roll), the runtime index free-list (300 lobby entries of a T1 cycle stay far from the cap; a reused
 * index starts clean; an old dog tag still names its victim), NPC_TILE caps, the paid T2 extract
 * (EVAC.PAID_PER_CYCLE, the flare burns at the start), tier keys bound to their room, the yard set
 * runtime, the world's time of day.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTAINER_STATE,
  CR_FLOW,
  EVAC,
  EVAC_FLARE_DEF,
  LOCK_STATE,
  NPC_TILE,
  SERVER,
  SERVER_TICK_MS,
  SITE_KINDS,
  TILE,
  WORLD,
  hasLineOfSight,
  circleIsFree,
  hexLayout,
  mulberry32,
  siteKindOn,
  siteWindow,
  tileCycleOf,
  decodeReplayChunk,
  envConfigOf,
  sampleEnv,
  sunLight,
  type MapId,
  type ReplayEvent,
  type SiteKind,
} from "@extract/shared";
import { rollsFlare } from "./containers.js";
import { ReplayRecorder, type SealedReplayChunk } from "./replay-recorder.js";
import { killPlayer } from "./death.js";
import { extractPlayer } from "./extraction.js";
import { cloneItem, makeItem } from "./items.js";
import { Match, capSquads, npcStartCap, type MatchOptions } from "./match.js";
import { mapRuntime, siteMapRuntime, NavGrid } from "./nav.js";
import { counterUid, enter, giveStack, jump, type WallClock } from "./test-utils.js";
import { tagRefOf } from "./runtime-ids.js";
import { worldTodMin } from "./environment.js";
import type { PlayerRuntime } from "./types.js";

const L = hexLayout();
const T1 = "1,0";
const T2 = "2,0";
const T3 = "1,-2";
const T4 = "3,-2";
const CYCLE = 1000;

function tileMatch(
  key: string,
  o: { startOffsetMs?: number; reopenEmpty?: boolean; evacLeft?: number; siteKind?: SiteKind } & Partial<MatchOptions> = {},
): { m: Match; wall: WallClock } {
  const { startOffsetMs = 1000, reopenEmpty = false, evacLeft = EVAC.PAID_PER_CYCLE, siteKind = "idle", ...rest } = o;
  const t = L.byKey.get(key)!;
  const tc = tileCycleOf(t.phase, CYCLE);
  const wall: WallClock = { t: tc.startsAt + startOffsetMs };
  const m = new Match({
    roster: [],
    rng: mulberry32(7),
    mapId: t.mapId as MapId,
    mapSeed: 5,
    lootSeed: 99,
    newUid: counterUid,
    now: () => wall.t,
    strictLedger: true,
    envSeed: 1,
    weatherOverride: "clear",
    npcBrains: false,
    mode: "live",
    world: {
      cycleId: CYCLE,
      shard: 0,
      cycleStartsAt: tc.startsAt,
      entryCloseMs: tc.lobbyCloseAt - tc.startsAt,
      bossEvent: null,
      tile: { worldId: "eu1", key, tier: t.tier, siteKind, reopenEmpty, evacLeft },
    },
    ...rest,
  });
  return { m, wall };
}

function put(rt: PlayerRuntime, x: number, y: number): void {
  rt.pub.x = rt.prevX = x;
  rt.pub.y = rt.prevY = y;
}

test("a tile room: the tile's cycle, map, budget tier and state fields", () => {
  const { m } = tileMatch(T2);
  assert.equal(m.world!.durationMs, TILE.CYCLE_MS);
  assert.equal(m.map.id, L.byKey.get(T2)!.mapId);
  assert.equal(m.mint.params.tier, 2);
  assert.equal(m.state.tile, T2);
  assert.equal(m.state.siteKind, 0);
  assert.equal(m.state.evacLeft, EVAC.PAID_PER_CYCLE);
  assert.equal(tileMatch(T1).m.state.evacLeft, 0, "only T2 has paid extracts");
});

test("crash reopen (HW §5.5): every container empty, no floor loot, budget, events or keys; 0 items created over the cycle", () => {
  const { m, wall } = tileMatch(T2, { reopenEmpty: true, mint: true });
  assert.ok(m.map.containers.length > 0);
  for (let i = 0; i < m.map.containers.length; i++) assert.equal(m.state.containerState[i], CONTAINER_STATE.EMPTIED);
  assert.equal(m.mint.enabled, false);
  assert.equal(m.state.items.size, 0, "no floor loot");
  assert.equal(m.objectives.enabled, false);
  assert.equal(m.worldEvents.enabled, false);
  const rt = enter(m, "u1");
  for (let i = 0; i < 20; i++) jump(m, wall, 30_000);
  assert.ok(m.npcs.groups.length > 0 || m.allRuntimes().some((r) => r.isNpc), "the garrison stands");
  assert.equal(m.ledger.known.size, 0, "nothing was created");
  assert.ok(rt.pub.alive);
  // A normal room of the same tile has its containers untouched.
  const normal = tileMatch(T2).m;
  assert.equal(normal.state.containerState[0], CONTAINER_STATE.UNTOUCHED);
});

test("sleep (HW §5.5): an empty room sleeps after SERVER.SLEEP_AFTER_MS, wakes on admission; containers keep their roll", () => {
  const { m, wall } = tileMatch(T1);
  const a = enter(m, "a");
  let rolls = 0;
  const roll = m.containers.roll.bind(m.containers);
  m.containers.roll = (idx: number) => {
    rolls++;
    return roll(idx);
  };
  m.containers.open(a, 0);
  assert.equal(rolls, 1);
  extractPlayer(m, a);
  jump(m, wall, 1000);
  assert.equal(m.asleep, false);
  jump(m, wall, SERVER.SLEEP_AFTER_MS);
  jump(m, wall, 1500);
  assert.equal(m.asleep, true);
  const npc = m.allRuntimes().find((r) => r.isNpc && r.pub.alive)!;
  const at = { x: npc.pub.x, y: npc.pub.y };
  jump(m, wall, 5 * 60_000);
  assert.deepEqual({ x: npc.pub.x, y: npc.pub.y }, at, "nothing moves while asleep");
  const clockAsleep = m.clock;
  assert.ok(clockAsleep >= 5 * 60_000, "the clock keeps up with the wall");
  // An admission wakes the room; the container rolled before is not rolled again.
  const b = enter(m, "b");
  assert.equal(m.asleep, false);
  m.containers.open(b, 0);
  assert.equal(rolls, 1, "no new roll after the sleep");
});

test("free-list (HW §7.8): 300 lobby entries in a T1 cycle never come near the runtime cap", () => {
  const { m, wall } = tileMatch(T1);
  let peak = m.allRuntimes().length;
  let reused = 0;
  for (let n = 0; n < 300; n++) {
    const rt = enter(m, `u${n}`);
    if ((rt.life ?? 0) > 0) reused++;
    jump(m, wall, 4_000);
    if (n % 2 === 0) extractPlayer(m, rt);
    else killPlayer(m, rt, null, "rifle");
    jump(m, wall, 4_000);
    peak = Math.max(peak, m.allRuntimes().length);
    assert.ok(m.runtimesLeft() > SERVER.HEARTBEAT_MS / 1000, `runtimes left at entry ${n}`);
  }
  const cap = NPC_TILE.RUNTIMES - NPC_TILE.RUNTIME_HEADROOM;
  assert.ok(peak < cap / 3, `peak ${peak} runtimes (cap ${cap}): without reuse it would pass 300`);
  assert.ok(reused > 200, `${reused} entries reused a freed index`);
});

test("a reused index starts clean: the old Player and self entry are gone, no vision, a new session id; an old dog tag still names its victim", () => {
  const { m, wall } = tileMatch(T1);
  const victim = enter(m, "victim");
  const carrier = enter(m, "carrier");
  const i = victim.rosterIndex;
  const tag = tagRefOf(victim);
  killPlayer(m, victim, null, "rifle");
  // The carrier picked the tag up earlier (any way): it carries it out after the index went to someone else.
  carrier.self.slots.set("p0", cloneItem(makeItem("junk_dogtag", { label: victim.nickname, lvl: 3, ref: tag })));
  jump(m, wall, WORLD.CORPSE_EXPIRE_MS + 2_000);
  jump(m, wall, NPC_TILE.FREE_LIST_QUARANTINE_MS + 2_000);
  const next = enter(m, "next");
  assert.equal(next.rosterIndex, i, "the freed index is taken");
  assert.equal(next.life, 1);
  assert.equal(next.id, `e${i}.1`);
  assert.notEqual(tagRefOf(next), tag);
  assert.equal(m.state.players.get(victim.id), undefined);
  assert.equal(m.state.self.get(next.selfKey)!.userId, "next");
  assert.equal(m.vision.sees(carrier.rosterIndex, i), false);
  extractPlayer(m, carrier);
  const report = m.exitReports.find((r) => r.userId === "carrier")!;
  const t = report.extracted.find((x) => x.def === "junk_dogtag")!;
  assert.equal(t.victim, "victim", "the tag names the old runtime, not the index's new one");
});

test("NPC_TILE: a tile starts with at most npcCap − eventReserve NPCs; capSquads trims in roll order", () => {
  const { m } = tileMatch(T4);
  const npcs = m.allRuntimes().filter((r) => r.isNpc).length;
  assert.ok(npcs > 0);
  assert.ok(npcs <= npcStartCap(4), `${npcs} NPCs on T4`);
  assert.equal(npcStartCap(4), NPC_TILE.TIERS[4].npcCap - NPC_TILE.TIERS[4].eventReserve);
  const sq = (members: number) => ({ postId: `p${members}`, members }) as never;
  assert.deepEqual(capSquads([sq(3), sq(4), sq(5)], 6).map((q: { members: number }) => q.members), [3, 3]);
  assert.deepEqual(capSquads([sq(3)], 0), []);
});

test("paid T2 extract: the flare burns at the channel start (not returned on cancel), EVAC.PAID_PER_CYCLE per cycle, the 5th is refused", () => {
  const { m, wall } = tileMatch(T2, { startOffsetMs: EVAC.ARM_MS + 1000 });
  const paid = m.map.extracts.find((e) => e.kind === "paid")!;
  assert.ok(paid);
  const rts = Array.from({ length: EVAC.PAID_PER_CYCLE + 1 }, (_, i) => enter(m, `p${i}`));
  for (const rt of rts) {
    rt.self.extractArmAt = 0;
    giveStack(m, rt.id, EVAC_FLARE_DEF, 1);
  }
  const plain = enter(m, "noflare");
  plain.self.extractArmAt = 0;
  put(plain, paid.x, paid.y);
  const ev0 = jump(m, wall, 50).filter((e) => e.type === "evac") as Array<{ type: "evac"; to: number; msg: { e: string } }>;
  assert.deepEqual(ev0.map((e) => [e.to, e.msg.e]), [[plain.rosterIndex, "no_flare"]], "no flare, no channel");
  assert.equal(plain.self.extractId, "");
  for (const rt of rts) put(rt, paid.x, paid.y);
  const ev = jump(m, wall, 50);
  const evac = ev.filter((e) => e.type === "evac") as Array<{ type: "evac"; to: number; msg: { e: string } }>;
  const started = rts.filter((rt) => evac.some((e) => e.to === rt.rosterIndex && e.msg.e === "start"));
  assert.equal(started.length, EVAC.PAID_PER_CYCLE);
  const fifth = rts.find((rt) => !started.includes(rt))!;
  assert.ok(evac.some((e) => e.to === fifth.rosterIndex && e.msg.e === "used_up"));
  assert.ok(evac.some((e) => e.msg.e === "flare" && e.to === plain.rosterIndex), "the whole tile sees the flare");
  assert.equal(m.state.evacLeft, 0);
  const flares = (rt: PlayerRuntime) => [...rt.self.slots.values()].filter((it) => it.def === EVAC_FLARE_DEF).length;
  for (const rt of started) assert.equal(flares(rt), 0, "burnt at the start");
  assert.equal(flares(fifth), 1, "a refused channel keeps its flare");
  // One walks out: the channel breaks, the flare is not given back.
  const quitter = started[0]!;
  put(quitter, paid.x + paid.r + 400, paid.y);
  jump(m, wall, 50);
  assert.equal(flares(quitter), 0);
  assert.equal(m.state.evacLeft, 0);
  for (let i = 0; i < 20; i++) jump(m, wall, 1000);
  for (const rt of started.slice(1)) assert.equal(rt.outcome?.exit, "extract");
  assert.equal(quitter.pub.alive, true);
});

for (const key of [T3, T4]) {
  test(`tier keys (HW §10.7) on ${key} (T${L.byKey.get(key)!.tier}): each locked room has its own key ref; both reserve their stash and open; a key of another tile opens nothing`, () => {
    const { m, wall } = tileMatch(key, { mint: true });
    const locks = m.objectives.locks;
    assert.equal(locks.length, 2);
    assert.equal(locks[0]!.key, locks[1]!.key, "one def for both rooms on T3/T4");
    const [r0, r1] = [m.objectives.keyRef(locks[0]!), m.objectives.keyRef(locks[1]!)];
    assert.deepEqual([r0, r1], [`${key}#0`, `${key}#1`]);
    assert.equal(m.objectives.lockOfKey(locks[0]!.key, r1), locks[1]);
    assert.equal(m.objectives.lockOfKey(locks[0]!.key, ""), null);
    assert.equal(m.objectives.lockOfKey(locks[0]!.key, "2,0#1"), null, "a key from another tile");
    // Both keys seen: both rooms roll and reserve their stash (in key order).
    const appeared: number[] = [];
    const orig = m.mint.keyAppeared.bind(m.mint);
    m.mint.keyAppeared = (l) => {
      appeared.push(l.id);
      orig(l);
    };
    m.objectives.onKeysSeen([makeItem(locks[0]!.key, { ref: r0 }), makeItem(locks[1]!.key, { ref: r1 })]);
    assert.deepEqual(appeared, [0, 1]);
    // Both rooms open with their own key; a key of another tile opens neither.
    const foreign = enter(m, "foreign");
    for (const id of [1, 0]) {
      const l = locks[id]!;
      const opener = enter(m, `opener${id}`);
      opener.self.slots.set("p0", cloneItem(makeItem(l.key, { ref: m.objectives.keyRef(l) })));
      assert.equal(m.objectives.hasKey(opener, l), true);
      assert.equal(m.objectives.hasKey(opener, locks[1 - id]!), false);
      if (id === 1) {
        foreign.self.slots.set("p0", cloneItem(makeItem(locks[0]!.key, { ref: "2,0#0" })));
        assert.equal(m.objectives.hasKey(foreign, locks[0]!), false);
        const s0 = doorSpot(m, locks[0]!);
        put(foreign, s0.x, s0.y);
        m.objectives.interact(foreign, -1);
        for (let i = 0; i < 12; i++) jump(m, wall, 1000);
        assert.equal(m.objectives.isOpen(0), false, "the foreign key opens nothing");
        assert.equal(m.state.lockState[0], LOCK_STATE.LOCKED);
      }
      const spot = doorSpot(m, l);
      put(opener, spot.x, spot.y);
      assert.equal(m.objectives.interact(opener, -1), true);
      for (let i = 0; i < 12; i++) jump(m, wall, 1000);
      assert.equal(m.objectives.isOpen(id), true, `room ${id} opens`);
      assert.equal([...opener.self.slots.values()].some((it) => it.def === l.key), false, "the key is used up");
    }
  });
}

test("planKeys on a tile issues each room's key with its ref <tile>#<lock> (containers, marauders, bosses)", () => {
  let seen = 0;
  const byLock = new Map<number, number>();
  for (let seed = 1; seed <= 60 && (byLock.get(0) ?? 0) * (byLock.get(1) ?? 0) === 0; seed++) {
    for (const key of [T3, T4]) {
      const { m } = tileMatch(key, { lootSeed: seed });
      const locks = m.objectives.locks;
      const keys: Array<{ it: { def: string; ref?: string }; lock: number | null }> = [];
      for (const plan of m.objectives.keyPlans) {
        if (plan.holder !== "container") continue;
        for (const it of m.objectives.extraItems(Number(plan.at))) if (it.def === locks[plan.lock]!.key) keys.push({ it, lock: plan.lock });
      }
      // Marauders and bosses got theirs at spawn (equipMarauder / equipBoss).
      for (const rt of m.allRuntimes()) for (const it of rt.self.slots.values()) if (it.def === locks[0]!.key) keys.push({ it, lock: null });
      for (const k of keys) {
        seen++;
        assert.ok(k.it.ref === `${key}#0` || k.it.ref === `${key}#1`, `${key} seed ${seed}: ${k.it.ref}`);
        if (k.lock !== null) assert.equal(k.it.ref, `${key}#${k.lock}`);
        const lock = Number((k.it.ref ?? "").split("#")[1]);
        byLock.set(lock, (byLock.get(lock) ?? 0) + 1);
      }
    }
  }
  assert.ok(seen > 0 && (byLock.get(0) ?? 0) > 0 && (byLock.get(1) ?? 0) > 0, `keys seen ${seen}: ${JSON.stringify([...byLock])}`);
});

test("evac flares in T3/T4 tile containers (HW §10.11): CR_FLOW.FLARE.FIND_CHANCE per container, deterministic, none on T1/T2 or a crash reopen", () => {
  const F = CR_FLOW.FLARE;
  let hits = 0;
  const N = 40_000;
  for (let i = 0; i < N; i++) if (rollsFlare(99, i, 3)) hits++;
  assert.ok(Math.abs(hits / N - F.FIND_CHANCE) < 0.003, `${hits} of ${N}`);
  for (let i = 0; i < 2000; i++) assert.equal(rollsFlare(99, i, 1) || rollsFlare(99, i, 2), false);
  assert.equal(rollsFlare(7, 3, 4), rollsFlare(7, 3, 4));
  // A real T4 room: a container rolls a flare exactly when rollsFlare says so (a bound stack of one).
  let found = 0;
  for (let seed = 1; seed <= 40 && found === 0; seed++) {
    const { m } = tileMatch(T4, { mint: true, lootSeed: seed });
    for (let idx = 0; idx < m.map.containers.length; idx++) {
      const want = rollsFlare(seed, idx, 4);
      const flares = m.containers.roll(idx).filter((it) => it.def === EVAC_FLARE_DEF);
      assert.equal(flares.length, want ? 1 : 0, `seed ${seed} container ${idx}`);
      if (want) {
        assert.equal(flares[0]!.qty, 1);
        assert.ok(!flares[0]!.uid, "a stack, never a tradable unique");
        found++;
      }
    }
  }
  assert.ok(found > 0, "some T4 container held a flare");
  // T2 containers and a crash reopen of a T4 never do.
  const t2 = tileMatch(T2, { mint: true, lootSeed: 3 }).m;
  for (let idx = 0; idx < t2.map.containers.length; idx++) assert.equal(t2.containers.roll(idx).some((it) => it.def === EVAC_FLARE_DEF), false);
  const empty = tileMatch(T4, { mint: true, reopenEmpty: true, lootSeed: 3 }).m;
  assert.equal(empty.mint.enabled, false);
});

test("the replay of a tile room with reused indexes (HW §7.8): a SPAWN per placement with the new identity, the roster names the current runtime", () => {
  const { m, wall } = tileMatch(T1, { startOffsetMs: 1000 });
  const chunks: SealedReplayChunk[] = [];
  const rec = new ReplayRecorder(m, { onChunk: (c) => chunks.push(c), chunkMs: 20_000 });
  const step = (ms: number) => {
    for (let t = 0; t < ms; t += 1000) {
      wall.t += 1000;
      m.step(SERVER_TICK_MS);
      rec.tick(m.drainEvents());
    }
  };
  step(2000);
  const alice = enter(m, "alice", { nickname: "Alice" });
  step(3000);
  extractPlayer(m, alice);
  step(NPC_TILE.FREE_LIST_QUARANTINE_MS + 3000);
  const bob = enter(m, "bob", { nickname: "Bob" });
  assert.equal(bob.rosterIndex, alice.rosterIndex, "Bob got Alice's freed index");
  step(25_000);
  m.wipe();
  step(1000);
  const cs = chunks.map((c) => decodeReplayChunk(c.raw));
  const spawns = cs.flatMap((c) => c.events.filter((e): e is Extract<ReplayEvent, { type: "spawn" }> => e.type === "spawn")).filter((e) => e.spawn.r === alice.rosterIndex && e.spawn.kind === "human");
  assert.deepEqual(spawns.map((e) => [e.spawn.nickname, e.spawn.userId, e.spawn.entryId]), [["Alice", "alice", alice.entryId], ["Bob", "bob", bob.entryId]]);
  assert.ok(spawns[1]!.t > spawns[0]!.t);
  const later = cs.find((c) => c.startMs > spawns[1]!.t)!;
  assert.ok(later, "a chunk after Bob's spawn");
  assert.deepEqual(later.roster.filter((s) => s.r === alice.rosterIndex).map((s) => s.nickname), ["Bob"], "one runtime per index: the current one");
  assert.equal(chunks.at(-1)!.entries, 2, "two entries");
});

test("the recorder pauses while a tile room sleeps: the open chunk is sealed, nothing is written, the next chunk starts with a KEY frame", () => {
  const { m, wall } = tileMatch(T1, { startOffsetMs: 1000 });
  const chunks: SealedReplayChunk[] = [];
  const rec = new ReplayRecorder(m, { onChunk: (c) => chunks.push(c), chunkMs: 120_000 });
  const tick = () => {
    wall.t += 1000;
    m.step(SERVER_TICK_MS);
    rec.tick(m.drainEvents());
  };
  for (let i = 0; i < 5; i++) tick();
  rec.pause();
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]!.final, false);
  const ticks = rec.stats.ticks;
  rec.pause();
  assert.equal(chunks.length, 1, "a second pause seals nothing");
  for (let i = 0; i < 3; i++) tick();
  assert.ok(rec.stats.ticks > ticks);
  m.wipe();
  tick();
  // The chunk after the pause decodes on its own: a DELTA frame before a KEY frame would throw.
  const next = decodeReplayChunk(chunks[1]!.raw);
  assert.equal(next.seq, 1);
  assert.ok(next.frames.length > 0);
});

/** A free spot near a door of `l` with line of sight to just outside it (where a player can press F). */
function doorSpot(m: Match, l: Match["objectives"]["locks"][number]): { x: number; y: number } {
  const d = l.doors[0]!;
  const cx = d.x + d.w / 2, cy = d.y + d.h / 2;
  for (const r of [60, 80, 100, 50]) {
    for (let a = 0; a < 16; a++) {
      const x = cx + Math.cos((a / 16) * Math.PI * 2) * r, y = cy + Math.sin((a / 16) * Math.PI * 2) * r;
      const inRoom = x > l.room.x && x < l.room.x + l.room.w && y > l.room.y && y < l.room.y + l.room.h;
      if (inRoom || !circleIsFree(m.idx, x, y, 30)) continue;
      const nx = Math.max(d.x, Math.min(x, d.x + d.w)), ny = Math.max(d.y, Math.min(y, d.y + d.h));
      const len = Math.hypot(x - nx, y - ny) || 1;
      if (hasLineOfSight(m.idx, x, y, nx + ((x - nx) / len) * 3, ny + ((y - ny) / len) * 3, 1)) return { x, y };
    }
  }
  throw new Error("no spot at the door");
}

test("the yard set (HW §6.6): a tile room runs its set's flags, walk grid and regions; the patched grid keeps the yard reachable", () => {
  const map = tileMatch(T2).m.map;
  assert.ok(map.site, "T2 tiles have a yard");
  const base = mapRuntime(map);
  for (let k = 0; k < Math.min(SITE_KINDS.length, map.site!.sets.length); k++) {
    const rt = siteMapRuntime(map, k);
    assert.equal(siteKindOn(rt.idx, map), k);
    assert.equal(siteKindOn(base.idx, map), -1, "the shared index is untouched");
    const w = siteWindow(map, k)!;
    let outside = 0;
    for (let i = 0; i < rt.walk.blocked.length; i++) {
      const c = i % rt.walk.cols, r = Math.floor(i / rt.walk.cols);
      const inside = c >= w.c0 && c < w.c0 + w.cols && r >= w.r0 && r < w.r0 + w.rows;
      if (!inside && rt.walk.blocked[i] !== base.walk.blocked[i]) outside++;
    }
    assert.equal(outside, 0, `kind ${k}: only the patch window changes`);
    // Every gate reaches the yard field's centre on the patched grid.
    const nav = new NavGrid(rt.walk);
    const f = map.site!.field;
    for (const g of map.gates ?? []) {
      const path = nav.findPath({ x: g.x + (8192 - g.x) * 0.1, y: g.y + (8192 - g.y) * 0.1 }, { x: f.x + f.w / 2, y: f.y + f.h / 2 });
      assert.ok(path, `kind ${k}: gate ${g.slot} reaches the yard`);
    }
  }
  const { m } = tileMatch(T2, { siteKind: SITE_KINDS[1]! });
  assert.equal(m.state.siteKind, 1);
  assert.equal(siteKindOn(m.idx, m.map), 1);
});

test("the world's sky (HW §3.2): tiles of different phases show the same weather and hour at the same instant, in full daylight", () => {
  const a = tileMatch(T1, { weatherOverride: "" }).m;
  const b = tileMatch(T2, { weatherOverride: "" }).m;
  assert.notEqual(a.state.startedAt, b.state.startedAt, "different phases");
  assert.equal(a.env.cfg.worldStartMs, a.state.startedAt);
  assert.equal(a.state.todStartMin, worldTodMin(a.state.startedAt));
  const from = Math.max(a.state.startedAt, b.state.startedAt);
  for (let at = from; at < from + 30 * 60_000; at += 13_000) {
    const x = sampleEnv(a.env.cfg, at - a.state.startedAt);
    const y = sampleEnv(b.env.cfg, at - b.state.startedAt);
    assert.equal(x.kind, y.kind);
    assert.ok(Math.abs(x.light - y.light) < 1e-9 && Math.abs(x.vis - y.vis) < 1e-9 && Math.abs(x.todMin - y.todMin) < 1e-6, `${at}`);
    assert.equal(sunLight(x.todMin), 1, "night is off in the world too");
  }
  // The client's config from the synced state is the server's (envConfigOf reads tile + startedAt).
  assert.deepEqual(envConfigOf(a.state, a.map), a.env.cfg);
});

test("the tile budget (HW §10.5): the tile tier's BASE / PER_ARRIVAL / CAP; a session is credited once per tier (creditedTiers)", () => {
  const { m, wall } = tileMatch(T2, { mint: true, startOffsetMs: 60_000 });
  assert.deepEqual(m.mint.params, { tier: 2, base: 2, perArrival: 0.9, cap: 14 });
  const fresh = enter(m, "fresh");
  const seen = enter(m, "seen", { creditedTiers: 1 << 2 });
  const other = enter(m, "other", { creditedTiers: 1 << 3 });
  for (let i = 0; i < 4; i++) jump(m, wall, 60_000);
  assert.equal(m.mint.creditedCount(), 2, "the session already credited on T2 adds nothing");
  assert.equal(fresh.creditedTiers, 1 << 2);
  assert.equal(seen.creditedTiers, 1 << 2);
  assert.equal(other.creditedTiers, (1 << 3) | (1 << 2));
});

test("parked indexes (HW §7.8): a session that left through a gate gets its own index back in the same cycle", () => {
  const { m, wall } = tileMatch(T1);
  const a = enter(m, "pingpong", { entryId: "entry-pingpong" });
  const i = a.rosterIndex;
  // WP-8's gate exit: the runtime leaves the map with its index parked.
  a.pub.alive = false;
  m.parkHuman(a);
  for (let k = 0; k < 5; k++) jump(m, wall, 30_000);
  const other = enter(m, "other");
  assert.notEqual(other.rosterIndex, i, "a parked index is never on the free-list");
  const back = enter(m, "pingpong", { entryId: "entry-pingpong" });
  assert.equal(back.rosterIndex, i);
  assert.equal(back.life, 1);
});

test("the wipe of a tile room with reused indexes: every entry is a participant once per life, the ledger closes", () => {
  const { m, wall } = tileMatch(T1, { mint: true });
  const users: string[] = [];
  for (let n = 0; n < 12; n++) {
    const rt = enter(m, `w${n}`);
    users.push(rt.userId!);
    jump(m, wall, 2_000);
    extractPlayer(m, rt);
    jump(m, wall, NPC_TILE.FREE_LIST_QUARANTINE_MS + 2_000);
  }
  const last = enter(m, "stays");
  assert.ok((last.life ?? 0) > 0, "an index was reused");
  m.wipe();
  const r = m.report!;
  const names = r.participants.map((p) => p.userId).sort();
  assert.deepEqual(names, [...users, "stays"].sort());
  assert.equal(r.participants.find((p) => p.userId === "stays")!.exitType, "mia");
  assert.deepEqual(m.ledgerGaps(), []);
});
