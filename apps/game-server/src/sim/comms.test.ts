/**
 * In-raid pings and emotes (comms.ts, audience.ts routing, spectate.ts): server-side rate limits,
 * party-only ping delivery, emotes only to those who see the player (fog of war) and to party mates.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMS, type EventsMsg } from "@extract/shared";
import { buildBatches } from "./audience.js";
import { killPlayer } from "./death.js";
import type { Match } from "./match.js";
import { spectatorBatch } from "./spectate.js";
import type { PlayerRuntime } from "./types.js";
import { enter, jump, pl, place, worldMatch, type WallClock } from "./test-utils.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";

/**
 * A and B: one party, far apart (B never sees A). C: another party, far away. S: a stranger right
 * in front of A, facing A (sees A). H: a stranger behind the crate wall (never sees A).
 */
function scene(): { m: Match; wall: WallClock; A: PlayerRuntime; B: PlayerRuntime; C: PlayerRuntime; S: PlayerRuntime; H: PlayerRuntime; all: number[] } {
  const { m, wall } = worldMatch();
  jump(m, wall, 1_000);
  const A = enter(m, "a", { partyId: P });
  const B = enter(m, "b", { partyId: P });
  const C = enter(m, "c", { partyId: Q });
  const S = enter(m, "s");
  const H = enter(m, "h");
  const spots: Array<[PlayerRuntime, number, number, number]> = [
    [A, 1000, 1000, 0],
    [S, 1250, 1000, Math.PI],
    [B, 4000, 4000, 0],
    [C, 600, 4200, 0],
    [H, 3200, 3200, Math.PI],
  ];
  for (const [rt, x, y, aim] of spots) {
    place(m, rt.id, x, y);
    pl(m, rt.id).aim = aim;
  }
  jump(m, wall, 100);
  jump(m, wall, 100);
  m.drainEvents();
  return { m, wall, A, B, C, S, H, all: [A, B, C, S, H].map((r) => r.rosterIndex) };
}

const pingsOf = (m: Match) => m.drainEvents().filter((e) => e.type === "ping");
const emotesOf = (m: Match) => m.drainEvents().filter((e) => e.type === "emote");

test("comms scene: S sees A, B / C / H do not", () => {
  const { m, A, B, C, S, H } = scene();
  assert.ok(m.vision.sees(S.rosterIndex, A.rosterIndex), "S sees A");
  for (const r of [B, C, H]) assert.ok(!m.vision.sees(r.rosterIndex, A.rosterIndex), `${r.nickname} does not see A`);
});

test("ping: 3 per 5 s per player (sliding window), bad kinds / points refused, the point clamped to the map", () => {
  const { m, wall, A, B } = scene();
  for (let i = 0; i < COMMS.PING_MAX; i++) assert.equal(m.ping(A.id, "go", 1200 + i, 1100), true);
  assert.equal(m.ping(A.id, "enemy", 1200, 1100), "rate", "the 4th within the window is refused");
  assert.equal(m.ping(B.id, "loot", 3900, 3900), true, "the limit is per player");
  assert.equal(pingsOf(m).length, COMMS.PING_MAX + 1);
  jump(m, wall, COMMS.PING_WINDOW_MS - 500);
  assert.equal(m.ping(A.id, "go", 1200, 1100), "rate", "still inside the window");
  jump(m, wall, 600);
  assert.equal(m.ping(A.id, "go", 1200, 1100), true, "the oldest ping left the window");
  // Bad input never counts and never emits.
  m.drainEvents();
  assert.equal(m.ping(B.id, "nuke", 10, 10), "bad");
  assert.equal(m.ping(B.id, "go", Number.NaN, 10), "bad");
  assert.equal(m.ping(B.id, "go", "1", 10), "bad");
  assert.equal(pingsOf(m).length, 0);
  // Off-map points are clamped, the coordinates rounded; the pinger's self key and name ride along.
  jump(m, wall, COMMS.PING_WINDOW_MS);
  assert.equal(m.ping(B.id, "extract", -500.4, 1e9), true);
  const ev = pingsOf(m)[0]!;
  assert.equal(ev.type, "ping");
  if (ev.type === "ping") assert.deepEqual(ev.msg, { k: "extract", x: 0, y: m.map.height, by: B.selfKey, name: "B" });
});

test("emote: one per 3 s per player, presets only, dead players neither ping nor emote", () => {
  const { m, wall, A, S } = scene();
  assert.equal(m.emote(A.id, "gg"), true);
  assert.equal(m.emote(A.id, "hi"), "rate");
  assert.equal(m.emote(S.id, "hi"), true, "per player");
  assert.equal(m.emote(A.id, "you suck"), "bad", "no free text");
  assert.equal(emotesOf(m).length, 2);
  jump(m, wall, COMMS.EMOTE_COOLDOWN_MS);
  assert.equal(m.emote(A.id, "thanks"), true);
  killPlayer(m, S, null, "");
  assert.equal(m.emote(S.id, "sorry"), "dead");
  assert.equal(m.ping(S.id, "help", 1000, 1000), "dead");
  assert.equal(m.emote("nobody", "gg"), "dead");
});

test("ping delivery: the pinger and its party mates only — never another party, a stranger who sees the pinger, or a hidden one", () => {
  const { m, A, B, C, S, H, all } = scene();
  m.ping(A.id, "enemy", 1300, 1000);
  const b = buildBatches(m, m.drainEvents(), all, null);
  const want = { k: "enemy", x: 1300, y: 1000, by: A.selfKey, name: "A" };
  assert.deepEqual(b.get(A.rosterIndex)?.pings, [want], "the pinger's own echo");
  assert.deepEqual(b.get(B.rosterIndex)?.pings, [want], "the party mate, though far out of sight");
  for (const r of [C, S, H]) assert.equal(b.get(r.rosterIndex)?.pings, undefined, `${r.nickname}: nothing`);
  // A solo player's ping reaches only themselves.
  m.ping(S.id, "go", 1300, 1000);
  const b2 = buildBatches(m, m.drainEvents(), all, null);
  assert.deepEqual([...b2.keys()], [S.rosterIndex]);
});

test("ping delivery: a mate's older entry never gets it; a dead mate (still the current entry) does", () => {
  const { m, wall, A, B, all } = scene();
  killPlayer(m, B, null, "");
  m.ping(A.id, "help", 1000, 1000);
  let b = buildBatches(m, m.drainEvents(), all, null);
  assert.equal(b.get(B.rosterIndex)?.pings?.length, 1, "the dead mate (spectating or on the outcome screen)");
  jump(m, wall, COMMS.PING_WINDOW_MS);
  const B2 = enter(m, "b", { partyId: P });
  m.ping(A.id, "help", 1000, 1000);
  b = buildBatches(m, m.drainEvents(), [...all, B2.rosterIndex], null);
  assert.equal(b.get(B.rosterIndex)?.pings, undefined, "the old entry is not the user's current runtime");
  assert.equal(b.get(B2.rosterIndex)?.pings?.length, 1);
});

test("emote delivery: the player, those who see it and its party mates — never a stranger behind the fog", () => {
  const { m, A, B, C, S, H, all } = scene();
  m.emote(A.id, "follow");
  const b = buildBatches(m, m.drainEvents(), all, null);
  const want = [{ id: A.id, e: "follow" }];
  assert.deepEqual(b.get(A.rosterIndex)?.emotes, want, "self");
  assert.deepEqual(b.get(S.rosterIndex)?.emotes, want, "S sees A");
  assert.deepEqual(b.get(B.rosterIndex)?.emotes, want, "B is A's party mate (sees A through fog)");
  for (const r of [C, H]) assert.equal(b.get(r.rosterIndex), undefined, `${r.nickname} does not see A: nothing`);
  // A stranger who left the map gets no world emotes any more.
  killPlayer(m, S, null, "");
  m.drainEvents();
  m.emote(A.id, "gg");
  assert.equal(buildBatches(m, m.drainEvents(), all, null).get(S.rosterIndex)?.emotes, undefined);
});

test("spectator batch: the watcher keeps its party's pings and sees the mate's emotes", () => {
  const own: EventsMsg = { pings: [{ k: "go", x: 1, y: 2, by: "p0", name: "A" }], emotes: [{ id: "x", e: "gg" }] };
  const mate: EventsMsg = { pings: [{ k: "go", x: 1, y: 2, by: "p0", name: "A" }], emotes: [{ id: "y", e: "hi" }] };
  const out = spectatorBatch(own, mate)!;
  assert.deepEqual(out.pings, own.pings, "once, from the watcher's own batch");
  assert.deepEqual(out.emotes, mate.emotes, "what the watched mate sees");
});
