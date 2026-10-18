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
  NPC,
  LOOT_SOURCES,
  NPC_TILE,
  SERVER,
  STAKE,
  SERVER_TICK_MS,
  SITE_KINDS,
  TILE,
  WORLD,
  hasLineOfSight,
  circleIsFree,
  hexLayout,
  mulberry32,
  planTileAirdrops,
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
import { counterUid, enter, giveStack, jump, testMap, testPost, worldMatch, type WallClock } from "./test-utils.js";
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

test("airdrops by tile tier (HW §9.10, §10.7): T1 none, T2 0–1, T3 one, T4 1–2 per cycle; never the Steppe's 2–3", () => {
  const counts = new Map<string, Set<number>>();
  for (const key of [T1, T2, T3, T4]) {
    const tier = L.byKey.get(key)!.tier;
    const seen = new Set<number>();
    for (const lootSeed of [1, 99, 12345, 7, 8, 9, 10, 11]) {
      const { m } = tileMatch(key, { lootSeed });
      assert.ok(m.worldEvents.enabled && m.map.zones.length > 0, `${key}: events on, zones present`);
      const plans = m.worldEvents.drops.map((d) => d.plan);
      assert.deepEqual(plans, planTileAirdrops(lootSeed, tier, TILE.CYCLE_MS));
      seen.add(plans.length);
    }
    counts.set(key, seen);
  }
  assert.deepEqual([...counts.get(T1)!], [0], "T1: no airdrop crates at all");
  for (const n of counts.get(T2)!) assert.ok(n === 0 || n === 1);
  assert.deepEqual([...counts.get(T3)!], [1]);
  for (const n of counts.get(T4)!) assert.ok(n === 1 || n === 2);
  assert.equal(counts.get(T2)!.size, 2, "T2 rolls its 0.5 chance per tile cycle");
  assert.equal(counts.get(T4)!.size, 2, "T4 has one or two");
  // A crash reopen plans none.
  assert.equal(tileMatch(T3, { reopenEmpty: true }).m.worldEvents.drops.length, 0);
});

test("a tile crate is one airdrop of the tile's tier: a weapon and an armor of its mix, from the budget", () => {
  const plan = { drops: [{ n: 1, announceAt: 60_000, landAt: 120_000 }], hots: [] };
  for (const key of [T3, T4]) {
    const tier = L.byKey.get(key)!.tier as 3 | 4;
    const a = LOOT_SOURCES.AIRDROPS[tier]!;
    for (const lootSeed of [1, 2, 3]) {
      const { m, wall } = tileMatch(key, { mint: true, lootSeed, worldEventsOverride: plan });
      for (let i = 0; i < 40; i++) m.mint.credits.push({ stakeCents: STAKE.FULL[tier], atMs: 0, placeAt: 1e12 });
      enter(m, "alice");
      jump(m, wall, 125_000);
      const us = m.containers.targets.get("ksd1")!.items.filter((it) => it.uid);
      assert.equal(us.length, 2, `${key} seed ${lootSeed}: one weapon and one armor (no second pair from a per-crate count)`);
      const [w, g] = us;
      assert.equal(m.mint.info.get(w!.uid)?.src, "mint");
      assert.ok(a.armor.some((x) => x.def === g!.def), `${key}: ${g!.def} from the tier's armor mix`);
    }
  }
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
    assert.deepEqual([r0, r1], [`${key}@${CYCLE}#0`, `${key}@${CYCLE}#1`]);
    assert.equal(m.objectives.lockOfKey(locks[0]!.key, r1), locks[1]);
    assert.equal(m.objectives.lockOfKey(locks[0]!.key, ""), null);
    assert.equal(m.objectives.lockOfKey(locks[0]!.key, `2,0@${CYCLE}#1`), null, "a key from another tile");
    assert.equal(m.objectives.lockOfKey(locks[0]!.key, `${key}@${CYCLE - 1}#1`), null, "a key of this tile's previous cycle (carried past the wipe)");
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
        foreign.self.slots.set("p0", cloneItem(makeItem(locks[0]!.key, { ref: `2,0@${CYCLE}#0` })));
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

test("planKeys on a tile issues each room's key with its ref <tile>@<cycle>#<lock> (containers, marauders, bosses)", () => {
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
        assert.ok(k.it.ref === `${key}@${CYCLE}#0` || k.it.ref === `${key}@${CYCLE}#1`, `${key} seed ${seed}: ${k.it.ref}`);
        if (k.lock !== null) assert.equal(k.it.ref, `${key}@${CYCLE}#${k.lock}`);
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

test("parked indexes never run a busy T1 out of runtimes (HW §7.8): 600 lobby entries that all leave through a gate — near the cap the oldest parked index is taken back; a session back later gets a fresh one", () => {
  const { m, wall } = tileMatch(T1);
  const cap = NPC_TILE.RUNTIMES - NPC_TILE.RUNTIME_HEADROOM;
  const gone = (rt: PlayerRuntime) => {
    // WP-8's gate exit (sim/gates.ts onCommitted → Match.transferOut): the runtime leaves, its index parked.
    rt.transit = { hopId: `hop-${rt.entryId}`, slot: 0, since: m.clock, route: { toMatch: "b", roomId: "r", hostPath: "", tileKey: "2,0", mapId: "", mapHash: "" }, snapshot: m.hopSnapshot(rt, `hop-${rt.entryId}`, 0), commitSince: m.now(), answered: true };
    m.transferOut(rt, null);
  };
  const first = enter(m, "first", { entryId: "entry-first" });
  const firstIndex = first.rosterIndex;
  jump(m, wall, 2_000);
  gone(first);
  for (let n = 0; n < 600; n++) {
    assert.ok(m.runtimesLeft() > 0, `runtimes left at entry ${n}`);
    const rt = enter(m, `g${n}`);
    assert.ok(rt.rosterIndex < cap, `entry ${n} within the live cap`);
    jump(m, wall, 2_000);
    gone(rt);
    jump(m, wall, 2_000);
  }
  assert.ok(m.allRuntimes().length <= cap, "the index space never grows past the live cap");
  // The first session comes back through a gate: its parked index went to someone else long ago — a fresh life.
  const back = enter(m, "first", { entryId: "entry-first" });
  assert.ok(back.pub.alive);
  assert.ok(back.rosterIndex < cap);
  assert.ok(back.rosterIndex !== firstIndex || (back.life ?? 0) > 0);
  assert.deepEqual(m.ledgerGaps(), []);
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

// ---------------------------------------------------------------- NPC_TILE respawn caps (HW §6.5, plan §5 p. 217)

/** A tile-mode room on the open test arena: `squads` marauder squads of `size` at their own posts, brains off. */
function respawnRoom(tier: 1 | 2 | 3 | 4, squads: number, size: number) {
  const posts = Array.from({ length: squads }, (_, i) => testPost(100 + i, 600 + (i % 6) * 300, 600 + Math.floor(i / 6) * 300, { size: [size, size] }));
  const map = testMap();
  map.spawns = [{ x: 4400, y: 4400, side: 0 }];
  const { m, wall } = worldMatch({
    map,
    npcBrains: false,
    npcPosts: posts,
    // Explicit spawns skip the start cap (capSquads), so a test can start at or above npcCap − eventReserve.
    npcSpawns: posts.map((p) => ({ postId: p.id, members: size })),
    world: { cycleId: 1000, shard: 0, cycleStartsAt: 1000 * WORLD.CYCLE_MS, entryCloseMs: TILE.CYCLE_MS - TILE.LOBBY_ENTRY_CLOSE_MS, bossEvent: null, tile: { worldId: "eu1", key: "1,0", tier, siteKind: "idle", reopenEmpty: false, evacLeft: 0 } },
  });
  jump(m, wall, 60_000);
  const hunter = enter(m, "hunter");
  const marauders = () => m.npcs.squads.filter((q) => q.type === "marauder");
  const alive = () => m.allRuntimes().filter((r) => r.isNpc && r.pub.alive).length;
  const clear = (k: number) => {
    for (const q of marauders().filter((q) => !q.retired && q.members.every((r) => r.pub.alive)).slice(0, k)) for (const rt of q.members) killPlayer(m, rt, hunter, "rifle");
  };
  return { m, wall, hunter, marauders, alive, clear, cap: NPC_TILE.TIERS[tier] };
}

test("NPC_TILE respawns (HW §6.5): alive at most npcCap − eventReserve — the event reserve stays free", () => {
  const T = NPC_TILE.TIERS[2];
  const limit = T.npcCap - T.eventReserve;
  // 12 squads of 5 = 60 alive on a T2 (limit 55): one cleared squad back would make 60 again → refused.
  const { m, wall, alive, clear } = respawnRoom(2, 12, 5);
  assert.equal(alive(), 60);
  clear(1);
  assert.equal(alive(), 55);
  jump(m, wall, NPC_TILE.RESPAWN_MS + 30_000);
  assert.equal(alive(), 55, "55 + 5 > npcCap − eventReserve: no respawn");
  // Two more cleared (45 alive, three squads due): two fit back under the limit, the third waits.
  clear(2);
  assert.equal(alive(), 45);
  jump(m, wall, NPC_TILE.RESPAWN_MS + 30_000);
  assert.equal(alive(), limit, "up to the limit, never past it");
  assert.equal(m.npcs.squads.filter((q) => q.type === "marauder" && q.gen === 1).length, 2);
  jump(m, wall, 60_000);
  assert.equal(alive(), limit);
});

test("NPC_TILE respawns: at most spawnBudget NPC spawns a cycle (the start included)", () => {
  const T = NPC_TILE.TIERS[1];
  const { m, wall, alive, clear } = respawnRoom(1, 6, 3);
  assert.equal(m.npcs.squadSpawns, 18, "the start counts");
  clear(2);
  // 3 left in the budget: one squad of 3 fits, the next does not.
  m.npcs.squadSpawns = T.spawnBudget - 3;
  jump(m, wall, NPC_TILE.RESPAWN_MS + 30_000);
  assert.equal(alive(), 15);
  assert.equal(m.npcs.squadSpawns, T.spawnBudget);
  jump(m, wall, 60_000);
  assert.equal(alive(), 15, "the budget is spent");
});

test("NPC_TILE respawns: humanReserve runtime indexes stay free for humans", () => {
  const T = NPC_TILE.TIERS[1];
  const { m, wall, alive, clear } = respawnRoom(1, 6, 3);
  clear(2);
  // The dead NPCs' indexes come back after the quarantine (free-list); then humans until a squad of 3 would
  // leave fewer than humanReserve indexes: runtimesLeft() − 3 < humanReserve.
  jump(m, wall, NPC_TILE.FREE_LIST_QUARANTINE_MS + 2_000);
  let n = 0;
  while (m.runtimesLeft() - 3 >= T.humanReserve) enter(m, `h${n++}`);
  assert.equal(m.runtimesLeft(), T.humanReserve + 2);
  jump(m, wall, NPC_TILE.RESPAWN_MS + 30_000);
  assert.equal(alive(), 12, "no respawn into the humans' reserve");
  // One human leaves its index (outcome, no client, quarantine): one squad fits again, the second does not.
  extractPlayer(m, m.currentOf("h0")!);
  jump(m, wall, NPC_TILE.FREE_LIST_QUARANTINE_MS + 2_000);
  assert.equal(m.runtimesLeft(), T.humanReserve + 3);
  jump(m, wall, 60_000);
  assert.equal(alive(), 15);
  assert.equal(m.runtimesLeft(), T.humanReserve);
  assert.equal(NPC.RESPAWN.MAX_PER_POST, 1, "one respawn per post (gen), as on the Steppe");
});

// ---------------------------------------------------------------- extracts of a fresh T1 spawn (HW §8.1 EVAC.FAR_PX)

test("tile extract mask (HW §8.1): a fresh T1 spawn sees extracts beyond EVAC.FAR_PX (at least the farthest), a first raid and T2 see all", () => {
  const { m } = tileMatch(T1);
  const ex = m.map.extracts;
  assert.ok(ex.length >= 2 && ex.length <= EVAC.MAX_PER_TILE);
  const all = (1 << ex.length) - 1;
  const expected = (p: { x: number; y: number }) => {
    let mask = 0;
    let far = 0;
    ex.forEach((e, i) => {
      const d = Math.hypot(e.x - p.x, e.y - p.y);
      if (d > EVAC.FAR_PX) mask |= 1 << i;
      if (d > Math.hypot(ex[far]!.x - p.x, ex[far]!.y - p.y)) far = i;
    });
    return mask || 1 << far;
  };
  const maskAt = (p: { x: number; y: number }, first = false) => (m as unknown as { tileExtractMask(p: { x: number; y: number }, first: boolean): number }).tileExtractMask(p, first);
  // Next to an extract (everything within FAR_PX): only the farthest; across the hex: all of them.
  const near = { x: ex[0]!.x, y: ex[0]!.y };
  assert.equal(maskAt(near), expected(near));
  assert.equal(maskAt(near) & 1, 0, "never the extract it stands on");
  const farSide = { x: 2 * TILE.HEX.CX - ex[0]!.x, y: 2 * TILE.HEX.CY - ex[0]!.y };
  assert.equal(maskAt(farSide), all);
  assert.equal(maskAt(near, true), all, "a first raid sees every extract");
  // Real entries: the mask of each spawn is the rule's (and never empty).
  let partial = 0;
  for (let i = 0; i < 24; i++) {
    const rt = enter(m, `t1-${i}`);
    assert.equal(rt.self.extractMask, expected(rt.pub), `spawn ${Math.round(rt.pub.x)},${Math.round(rt.pub.y)}`);
    assert.ok(rt.self.extractMask !== 0);
    if (rt.self.extractMask !== all) partial++;
  }
  assert.ok(partial > 0, "some T1 spawns are near an extract and do not see it");
  assert.equal(enter(m, "rookie", { tutorial: true }).self.extractMask, all);
  // T2: the paid exit, always visible; T3: no extract at all.
  const t2 = tileMatch(T2).m;
  assert.equal(enter(t2, "porter").self.extractMask, (1 << t2.map.extracts.length) - 1);
  assert.equal(tileMatch(T3).m.map.extracts.length, 0);
});

// ---------------------------------------------------------------- the T2 key (HW §10.7)

test("the tier key of a T2 tile (HW §10.7): one locked room; planKeys issues its key with ref <tile>#0; it reserves and opens with that key, a T2 key of another tile opens nothing", () => {
  let seen = 0;
  for (let seed = 1; seed <= 80 && seen === 0; seed++) {
    const { m } = tileMatch(T2, { lootSeed: seed });
    const locks = m.objectives.locks;
    assert.equal(locks.length, 1, "one locked room on T2");
    assert.equal(locks[0]!.key, "key_t2");
    const keys: Array<{ def: string; ref?: string }> = [];
    for (const plan of m.objectives.keyPlans) {
      if (plan.holder === "container") for (const it of m.objectives.extraItems(Number(plan.at))) if (it.def === "key_t2") keys.push(it);
    }
    for (const rt of m.allRuntimes()) for (const it of rt.self.slots.values()) if (it.def === "key_t2") keys.push(it);
    for (const k of keys) assert.equal(k.ref, `${T2}@${CYCLE}#0`);
    seen += keys.length;
  }
  assert.ok(seen > 0, "the T2 key drops somewhere (objectives are on for tiles)");
  const { m, wall } = tileMatch(T2, { mint: true });
  const lock = m.objectives.locks[0]!;
  const ref = m.objectives.keyRef(lock);
  assert.equal(ref, `${T2}@${CYCLE}#0`);
  const appeared: number[] = [];
  const orig = m.mint.keyAppeared.bind(m.mint);
  m.mint.keyAppeared = (l) => {
    appeared.push(l.id);
    orig(l);
  };
  m.objectives.onKeysSeen([makeItem(lock.key, { ref })]);
  assert.deepEqual(appeared, [0], "the room reserves its stash when its key shows up");
  const foreign = enter(m, "foreign");
  const stale = enter(m, "stale");
  stale.self.slots.set("p0", cloneItem(makeItem(lock.key, { ref: `${T2}@${CYCLE - 1}#0` })));
  assert.equal(m.objectives.hasKey(stale, lock), false, "this tile's key from the previous cycle opens nothing (HW §10.7)");
  foreign.self.slots.set("p0", cloneItem(makeItem(lock.key, { ref: `2,-1@${CYCLE}#0` })));
  assert.equal(m.objectives.hasKey(foreign, lock), false);
  const spot = doorSpot(m, lock);
  put(foreign, spot.x, spot.y);
  m.objectives.interact(foreign, -1);
  for (let i = 0; i < 12; i++) jump(m, wall, 1000);
  assert.equal(m.objectives.isOpen(0), false, "a T2 key of another tile opens nothing");
  const opener = enter(m, "opener");
  opener.self.slots.set("p0", cloneItem(makeItem(lock.key, { ref })));
  put(opener, spot.x, spot.y);
  assert.equal(m.objectives.interact(opener, -1), true);
  for (let i = 0; i < 12; i++) jump(m, wall, 1000);
  assert.equal(m.objectives.isOpen(0), true, "its own key opens it");
});
