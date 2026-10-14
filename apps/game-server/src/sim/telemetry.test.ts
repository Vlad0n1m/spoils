/**
 * Exit telemetry (WP-13, GS §8.3 A-11): input σ and span, distinct aims, reactions from view to first
 * hit, accuracy by weapon and range, disconnects after damage, the route — and the exit report carries
 * them (Match.finishPlayer → attachTelemetry). Counters only.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/game-server/src/sim/telemetry.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { INPUT_DT_MS, INTEGRITY } from "@extract/shared";
import type { MatchEvent } from "./types.js";
import { TelemetryTracker, aimBucket, attachTelemetry, inputState, isPress, rangeBand, routeCell, trackTelemetry } from "./telemetry.js";
import { ids, place, rtOf, testMatch } from "./test-utils.js";

const shot = (src: number, w = "rifle"): MatchEvent =>
  ({ type: "shot", src, msg: { s: "", w, x: 0, y: 0, cx: 0, cy: 0, a: [0] } }) as unknown as MatchEvent;
const hit = (src: number, target: number, d = 10, area?: { x: number; y: number }): MatchEvent =>
  ({ type: "hit", src, target, msg: { t: "", s: "", x: 0, y: 0, d, ar: false }, fa: undefined, ...(area ? { area } : {}) }) as unknown as MatchEvent;

test("helpers: aim buckets wrap the circle, range bands split at RANGE_BANDS_PX, cells by ROUTE_CELL_PX", () => {
  assert.equal(aimBucket(0), 0);
  assert.equal(aimBucket(2 * Math.PI), 0);
  assert.equal(aimBucket(-Math.PI / 2), aimBucket((3 * Math.PI) / 2));
  assert.ok(aimBucket(Math.PI) === INTEGRITY.TELEMETRY.AIM_BUCKETS / 2);
  assert.equal(rangeBand(0), 0);
  assert.equal(rangeBand(INTEGRITY.TELEMETRY.RANGE_BANDS_PX[0]), 1);
  assert.equal(rangeBand(INTEGRITY.TELEMETRY.RANGE_BANDS_PX[1]), 2);
  assert.equal(routeCell(10, 10), 0);
  assert.equal(routeCell(INTEGRITY.TELEMETRY.ROUTE_CELL_PX, 2 * INTEGRITY.TELEMETRY.ROUTE_CELL_PX), 2 * 4096 + 1);
});

test("input messages: σ of the arrival interval over the counted span, pauses left out, distinct aims, active time", () => {
  const m = testMatch(2);
  const [a] = ids(m);
  const rt = rtOf(m, a!);
  const t = new TelemetryTracker(m);
  // A metronome: every 33 ms exactly, 20 messages, one aim → σ 0.
  for (let i = 0; i < 20; i++) t.noteInput(rt, [{ aim: 1 }], 1000 + i * 33);
  // A pause over INPUT_GAP_MS, then jittery messages with a second aim.
  t.noteInput(rt, [{ aim: 2 }, { aim: "x" }], 1000 + 19 * 33 + INTEGRITY.TELEMETRY.INPUT_GAP_MS + 1);
  const out = t.take(rt)!;
  assert.equal(out.v, 1);
  assert.equal(out.msgs, 21);
  assert.equal(out.inputs, 21, "a sample without a numeric aim is not an input");
  assert.equal(out.inputSigmaMs, 0);
  assert.equal(out.inputSpanMs, 19 * 33, "the pause is not in the span");
  assert.equal(out.aimDistinct, 2);
  assert.equal(out.activeMs, 19 * 33 + INTEGRITY.TELEMETRY.INPUT_GAP_MS + 1);
  assert.equal(t.take(rt), null, "taken once: the runtime left");

  const t2 = new TelemetryTracker(m);
  const times = [0, 30, 70, 95, 140, 160];
  for (const at of times) t2.noteInput(rt, [{ aim: 0 }], at);
  const j = t2.take(rt)!;
  assert.ok(j.inputSigmaMs > INTEGRITY.A11.INPUT_SIGMA_MS, `human jitter σ=${j.inputSigmaMs}`);
});

test("presses: a new direction or a button going down; a held key, a release or a small stick wobble is not one", () => {
  const idle = inputState({ mx: 0, my: 0 });
  const right = inputState({ mx: 1, my: 0 });
  assert.equal(isPress(idle, right), true);
  assert.equal(isPress(right, right), false, "held");
  assert.equal(isPress(right, idle), false, "released");
  assert.equal(isPress(idle, inputState({ mx: 0.3, my: -0.2 })), false, "a stick inside the dead zone");
  assert.equal(isPress(right, inputState({ mx: 1, my: 1 })), true, "a new diagonal");
  assert.equal(isPress(idle, inputState({ fire: true })), true);
  assert.equal(isPress(inputState({ fire: true }), inputState({ fire: true, mx: 0 })), false);
  assert.equal(isPress(inputState({ roll: true }), idle), false, "the roll buffer running out is no press");
});

test("press σ on the client's sample clock: a timer is σ 0 whatever the network does; a hand is not; gaps break the chain", () => {
  const m = testMatch(2);
  const [a] = ids(m);
  const rt = rtOf(m, a!);
  const EVERY = 15; // a macro pressing fire every 15 samples (500 ms)
  const t = new TelemetryTracker(m);
  let wall = 0;
  let seq = 0;
  t.noteInput(rt, [{ seq, aim: 0 }], wall); // the first sample sets the state
  for (let k = 0; k < 40; k++) {
    for (let i = 0; i < EVERY; i++) {
      seq++;
      // Network jitter on arrival (and batching): the client clock (seq) is what counts.
      wall += INPUT_DT_MS + ((seq * 7919) % 23) - 11;
      t.noteInput(rt, [{ seq, aim: 0, mx: 0, my: 0, fire: i === 0 }], wall);
    }
  }
  const out = t.take(rt)!;
  assert.equal(out.presses, 40);
  assert.equal(out.pressSigmaMs, 0, "every interval is EVERY samples");
  assert.equal(out.pressSpanMs, Math.round(39 * EVERY * INPUT_DT_MS));
  assert.ok(out.inputSigmaMs > INTEGRITY.A11.INPUT_SIGMA_MS, "the arrival σ carries the jitter (evidence, not the trigger)");

  // A hand: the same rate on average, never twice the same interval.
  const h = new TelemetryTracker(m);
  seq = 0;
  wall = 0;
  const gaps = [13, 17, 14, 16, 12, 18, 15, 19, 11, 16];
  for (let k = 0; k < 40; k++) {
    const g = gaps[k % gaps.length]!;
    for (let i = 0; i < g; i++) {
      seq++;
      wall += INPUT_DT_MS;
      h.noteInput(rt, [{ seq, aim: 0, mx: i === 0 ? 1 : 0, my: 0 }], wall);
    }
  }
  const hand = h.take(rt)!;
  assert.ok(hand.pressSigmaMs! > INTEGRITY.A11.INPUT_SIGMA_MS, `σ=${hand.pressSigmaMs}`);

  // A gap in the samples (or on the wire) longer than INPUT_GAP_MS: the interval across it is not counted.
  const g = new TelemetryTracker(m);
  g.noteInput(rt, [{ seq: 1, mx: 0 }], 0);
  g.noteInput(rt, [{ seq: 2, fire: true }], 33);
  g.noteInput(rt, [{ seq: 3, fire: false }], 66);
  g.noteInput(rt, [{ seq: 4 + Math.ceil(INTEGRITY.TELEMETRY.INPUT_GAP_MS / INPUT_DT_MS), fire: true }], 99);
  g.noteInput(rt, [{ seq: 400, fire: false }], 132 + INTEGRITY.TELEMETRY.INPUT_GAP_MS + 1);
  g.noteInput(rt, [{ seq: 401, fire: true }], 165 + INTEGRITY.TELEMETRY.INPUT_GAP_MS + 1);
  const gap = g.take(rt)!;
  assert.equal(gap.presses, 3);
  assert.equal(gap.pressSpanMs, 0, "no interval survived a gap");
  // Old or repeated seqs are ignored (a replayed batch).
  const r = new TelemetryTracker(m);
  r.noteInput(rt, [{ seq: 5, fire: true }, { seq: 5, fire: false }, { seq: 4, fire: true }], 0);
  assert.equal(r.take(rt)!.presses, 0, "the first sample only sets the state");
});

test("reactions: the first hit after the target came into view counts once; accuracy by weapon and range; grenades by area", () => {
  const m = testMatch(2);
  const [a, b] = ids(m);
  const A = rtOf(m, a!);
  const B = rtOf(m, b!);
  place(m, a!, 1000, 1000);
  place(m, b!, 1000 + INTEGRITY.TELEMETRY.RANGE_BANDS_PX[0] + 50, 1000);
  const t = new TelemetryTracker(m);
  t.noteInput(A, [{ aim: 0 }], 0);
  t.noteInput(B, [{ aim: 0 }], 0);
  // The sim clock as the tracker reads it (Match.clock is a getter): an instance property shadows it.
  let clock = 0;
  Object.defineProperty(m, "clock", { get: () => clock, configurable: true });
  const at = (ms: number) => (clock = ms);
  at(1000);
  t.tick([], [{ viewer: A.rosterIndex, target: B.rosterIndex, on: true }]);
  at(1120);
  t.tick([shot(A.rosterIndex), hit(A.rosterIndex, B.rosterIndex)], []);
  at(1300);
  t.tick([shot(A.rosterIndex), hit(A.rosterIndex, B.rosterIndex)], []);
  // Out of view and back: a new reaction.
  t.tick([], [{ viewer: A.rosterIndex, target: B.rosterIndex, on: false }]);
  at(2000);
  t.tick([], [{ viewer: A.rosterIndex, target: B.rosterIndex, on: true }]);
  at(2300);
  t.tick([shot(A.rosterIndex, "sniper"), hit(A.rosterIndex, B.rosterIndex), hit(A.rosterIndex, B.rosterIndex, 30, { x: 0, y: 0 })], []);
  const out = t.take(A)!;
  assert.equal(out.reactions, 2);
  assert.equal(out.reactionMedianMs, (120 + 300) / 2);
  const rifle = out.acc.find((x) => x.w === "rifle")!;
  assert.deepEqual(rifle, { w: "rifle", shots: 2, hits: [0, 2, 0] });
  assert.deepEqual(out.acc.find((x) => x.w === "sniper"), { w: "sniper", shots: 1, hits: [0, 1, 0] });
  assert.deepEqual(out.acc.find((x) => x.w === "grenade"), { w: "grenade", shots: 0, hits: [0, 1, 0] });
  // B took damage: a disconnect right after counts, a later one does not.
  at(2300 + INTEGRITY.A10.DISCONNECT_AFTER_HIT_MS);
  t.noteDisconnect(B);
  at(2300 + INTEGRITY.A10.DISCONNECT_AFTER_HIT_MS + 1);
  t.noteDisconnect(B);
  assert.equal(t.take(B)!.dcAfterHit, 1);
});

test("route: the first distinct cells in order, capped at ROUTE_MAX", () => {
  const m = testMatch(1);
  const [a] = ids(m);
  const A = rtOf(m, a!);
  const t = new TelemetryTracker(m);
  t.noteInput(A, [{ aim: 0 }], 0);
  const cell = INTEGRITY.TELEMETRY.ROUTE_CELL_PX;
  const path = [
    [100, 100],
    [100 + cell, 100],
    [100, 100],
    [100 + cell, 100 + cell],
  ];
  for (const [x, y] of path) {
    place(m, a!, x!, y!);
    t.tick([], []);
  }
  assert.deepEqual(t.take(A)!.route, [routeCell(100, 100), routeCell(100 + cell, 100), routeCell(100 + cell, 100 + cell)]);
  const t2 = new TelemetryTracker(m);
  t2.noteInput(A, [{ aim: 0 }], 0);
  for (let i = 0; i < INTEGRITY.TELEMETRY.ROUTE_MAX + 10; i++) {
    place(m, a!, 100 + i * cell, 100);
    t2.tick([], []);
  }
  assert.equal(t2.take(A)!.route.length, INTEGRITY.TELEMETRY.ROUTE_MAX);
});

test("the exit report carries the counters of a tracked shard; an untracked match sends none", () => {
  const m = testMatch(2);
  const [a, b] = ids(m);
  const tracker = trackTelemetry(m);
  assert.equal(trackTelemetry(m), tracker, "one tracker per match");
  tracker.noteInput(rtOf(m, a!), [{ aim: 0.5 }], 0);
  tracker.noteInput(rtOf(m, a!), [{ aim: 0.5 }], 33);
  m.finishPlayer(rtOf(m, a!), "extract");
  const rep = m.exitReports.at(-1)!;
  assert.equal(rep.telemetry?.msgs, 2);
  assert.equal(rep.telemetry?.aimDistinct, 1);

  const other = testMatch(2);
  const [c] = ids(other);
  other.finishPlayer(rtOf(other, c!), "extract");
  assert.equal(other.exitReports.at(-1)!.telemetry, undefined);
  // A runtime without any input has no counters either.
  const report = { ...rep, telemetry: undefined };
  attachTelemetry(m, rtOf(m, b!), report);
  assert.equal(report.telemetry, undefined);
});
