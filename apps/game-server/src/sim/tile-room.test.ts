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
  EVAC,
  EVAC_FLARE_DEF,
  LOCK_STATE,
  NPC_TILE,
  SERVER,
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
  type MapId,
  type SiteKind,
} from "@extract/shared";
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

test("tier keys (HW §10.7): each locked room of a T4 tile has its own key ref; both reserve their stash; a key of another tile opens nothing", () => {
  const { m, wall } = tileMatch(T4, { mint: true });
  const locks = m.objectives.locks;
  assert.equal(locks.length, 2);
  assert.equal(locks[0]!.key, locks[1]!.key, "one def for both rooms on T3/T4");
  const [r0, r1] = [m.objectives.keyRef(locks[0]!), m.objectives.keyRef(locks[1]!)];
  assert.deepEqual([r0, r1], [`${T4}#0`, `${T4}#1`]);
  assert.equal(m.objectives.lockOfKey(locks[0]!.key, r1), locks[1]);
  assert.equal(m.objectives.lockOfKey(locks[0]!.key, ""), null);
  assert.equal(m.objectives.lockOfKey(locks[0]!.key, "2,0#1"), null, "a key from another tile");
  // Both keys seen: both rooms roll and reserve their stash (in key order, BUDGET.STASH_RESERVES_PER_ROOM at once).
  const appeared: number[] = [];
  const orig = m.mint.keyAppeared.bind(m.mint);
  m.mint.keyAppeared = (l) => {
    appeared.push(l.id);
    orig(l);
  };
  m.objectives.onKeysSeen([makeItem(locks[0]!.key, { ref: r0 }), makeItem(locks[1]!.key, { ref: r1 })]);
  assert.deepEqual(appeared, [0, 1]);
  // Opening: the right key opens its room; a key of another tile does not.
  const opener = enter(m, "opener");
  const foreign = enter(m, "foreign");
  opener.self.slots.set("p0", cloneItem(makeItem(locks[1]!.key, { ref: r1 })));
  foreign.self.slots.set("p0", cloneItem(makeItem(locks[0]!.key, { ref: "2,0#0" })));
  assert.equal(m.objectives.hasKey(opener, locks[1]!), true);
  assert.equal(m.objectives.hasKey(opener, locks[0]!), false);
  assert.equal(m.objectives.hasKey(foreign, locks[0]!), false);
  const spot = doorSpot(m, locks[1]!);
  put(opener, spot.x, spot.y);
  assert.equal(m.objectives.interact(opener, -1), true);
  for (let i = 0; i < 12; i++) jump(m, wall, 1000);
  assert.equal(m.objectives.isOpen(1), true);
  assert.equal([...opener.self.slots.values()].some((it) => it.def === locks[1]!.key), false, "the key is used up");
  const spot0 = doorSpot(m, locks[0]!);
  put(foreign, spot0.x, spot0.y);
  m.objectives.interact(foreign, -1);
  for (let i = 0; i < 12; i++) jump(m, wall, 1000);
  assert.equal(m.objectives.isOpen(0), false);
  assert.equal(m.state.lockState[0], LOCK_STATE.LOCKED);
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

test("the world's time of day (HW §3.2): tiles of different phases show the same hour at the same instant", () => {
  const a = tileMatch(T1).m;
  const b = tileMatch(T2).m;
  const tod = (m: Match, at: number) => (m.state.todStartMin + ((at - m.state.startedAt) / 60_000) * 4) % 1440;
  const at = Math.max(a.state.startedAt, b.state.startedAt) + 60_000;
  assert.ok(Math.abs(tod(a, at) - tod(b, at)) < 1.01, `${tod(a, at)} vs ${tod(b, at)}`);
  assert.equal(a.state.todStartMin, worldTodMin(a.state.startedAt));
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
