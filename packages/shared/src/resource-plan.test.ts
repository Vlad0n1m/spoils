/**
 * WP-10 (HW §9.2, §9.8–§9.10): the planner's decision, resource stacks (provenance, merge, load), the
 * public aux of an event and the airdrops of an event tile — the pure parts the web and the host share.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import {
  LOAD,
  OIL,
  RES_EVENTS,
  RES_MECH,
  RES_PLAN,
  carriedLoad,
  decidePlan,
  decodeEventAux,
  encodeEventAux,
  eventCapUnits,
  hourWindowBp,
  isBossEventKind,
  isResEventKind,
  loadSpeedMult,
  perRoundUnits,
  planBp,
  planDrawOf,
  planSiteKind,
  planTooLate,
  planWindow,
  provAfterTake,
  resEventOfWevKind,
  resFullLabel,
  resProvKey,
  resourceOfDef,
  sideQuotaUnits,
  type PlanInput,
  type PlannedEvent,
  type ResProv,
} from "./resource-events.js";
import { canMerge, planPlace } from "./inventory.js";
import { itemDef } from "./item-defs.js";
import { RESOURCE_ICON } from "./item-art.js";
import { moveSpeedMult, stepMovement, ROLL_IDLE } from "./movement.js";
import { buildCollisionIndex } from "./geometry.js";
import { DROP, clearOfYard, eventTileDrops, hotScales, inYard } from "./world-events.js";
import { TILE, type DeepTier } from "./world-rules.js";
import { PLAYER } from "./constants.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

const tile = (o: Partial<PlanInput["tile"]> = {}): PlanInput["tile"] => ({
  key: "1,0", tier: 3, biome: "badlands", cycle: 100, cycleStartsAt: 10 * HOUR, cycleEndsAt: 10 * HOUR + TILE.CYCLE_MS, ...o,
});
const input = (o: Partial<PlanInput> = {}): PlanInput => ({
  now: 10 * HOUR - 10 * MIN,
  tile: tile(),
  h: 120,
  gd: 4,
  density: 1,
  released: ["oil", "water", "provisions"],
  existing: [],
  lastByKind: { oil: 9 * HOUR },
  ...o,
});
const draw = (boss: number, event: number, kind: number) => ({ boss, event, kind });

test("plan: the boss rolls first; a boss means no resource event (HW §9.2)", () => {
  const d = decidePlan(input(), draw(RES_PLAN.BOSS_P[3] - 1e-9, 0, 0));
  assert.equal(d.kind, "foreman");
  assert.equal(planSiteKind(d.kind), "idle");
  assert.equal(decidePlan(input({ tile: tile({ tier: 2 }) }), draw(0, 0, 0)).kind, "warden");
  assert.equal(decidePlan(input({ tile: tile({ tier: 4 }) }), draw(0, 0, 0)).kind, "commander");
  assert.ok(isBossEventKind("warden") && !isResEventKind("warden"));
});

test("plan: the event roll is EVENT_P × density, the kind by KIND_WEIGHT among released kinds of the tier", () => {
  const miss = decidePlan(input(), draw(0.99, RES_PLAN.EVENT_P[3], 0));
  assert.equal(miss.kind, null);
  assert.equal(miss.skip, "no_event");
  // density 2 doubles the chance: the same draw is now an event.
  assert.notEqual(decidePlan(input({ density: 2 }), draw(0.99, RES_PLAN.EVENT_P[3], 0)).kind, null);
  // density 0: never (and the oil guarantee is off here: oil ran an hour ago).
  assert.equal(decidePlan(input({ density: 0 }), draw(0.99, 0, 0)).kind, null);
  // Only the released kinds of T3: oil, water, convoy (scrap, crash, vault are phases 2–3).
  const seen = new Set<string>();
  for (let k = 0; k < 100; k++) seen.add(String(decidePlan(input(), draw(0.99, 0, k / 100)).kind));
  assert.deepEqual([...seen].sort(), ["convoy", "oil", "water"]);
  // A released phase-2 kind joins; T2 has no crash.
  const p2 = new Set<string>();
  for (let k = 0; k < 200; k++) p2.add(String(decidePlan(input({ released: ["oil", "scrap", "electronics"] }), draw(0.99, 0, k / 200)).kind));
  assert.deepEqual([...p2].sort(), ["crash", "oil", "scrap"]);
  const t2 = new Set<string>();
  for (let k = 0; k < 200; k++) t2.add(String(decidePlan(input({ tile: tile({ tier: 2 }), released: ["oil", "scrap", "electronics"] }), draw(0.99, 0, k / 200)).kind));
  assert.deepEqual([...t2].sort(), ["oil", "scrap"]);
});

test("plan: a kind runs on one tile at a time, oil on two; MAX_LIVE from H and Gd", () => {
  const w = planWindow("water", 10 * HOUR, 10 * HOUR + TILE.CYCLE_MS);
  const water: PlannedEvent = { tileKey: "2,0", kind: "water", tier: 2, ...w };
  const kinds = new Set<string>();
  for (let k = 0; k < 100; k++) kinds.add(String(decidePlan(input({ existing: [water], h: 300, gd: 6 }), draw(0.99, 0, k / 100)).kind));
  assert.ok(!kinds.has("water"), "water already runs elsewhere");
  const oil = (key: string): PlannedEvent => ({ tileKey: key, kind: "oil", tier: 2, ...planWindow("oil", 10 * HOUR, 10 * HOUR + TILE.CYCLE_MS) });
  const two = new Set<string>();
  for (let k = 0; k < 100; k++) two.add(String(decidePlan(input({ existing: [oil("2,0")], h: 300, gd: 6 }), draw(0.99, 0, k / 100)).kind));
  assert.ok(two.has("oil"), "oil may run on two tiles");
  const three = new Set<string>();
  for (let k = 0; k < 100; k++) three.add(String(decidePlan(input({ existing: [oil("2,0"), oil("3,0")], h: 300, gd: 6 }), draw(0.99, 0, k / 100)).kind));
  assert.ok(!three.has("oil"), "never on three");
  // One guild on the server: MAX_LIVE 1 — a second live event is refused.
  const one = decidePlan(input({ existing: [oil("2,0")], h: 300, gd: 1, released: ["oil"] }), draw(0.99, 0, 0));
  assert.equal(one.kind, null);
  assert.equal(one.skip, "max_live");
  assert.equal(one.inputs.maxLive, 1);
});

test("plan: the sliding hour budget and the UTC day budget (HW §9.2)", () => {
  // H 10: the hour budget is the floor, 400 BP ("units": the dearest T2 event, a convoy of 200 crates × 2 BP) — every T2
  // kind fits, a T3 convoy (300 × 2 = 600 BP) does not fit at all.
  const low = decidePlan(input({ h: 10, gd: 4, released: ["provisions"] }), draw(0.99, 0, 0));
  assert.equal(low.inputs.hourBudgetBp, 400);
  assert.equal(low.kind, null);
  assert.equal(low.skip, "hour_budget");
  const convoyT2 = decidePlan(input({ h: 0, gd: 4, tile: tile({ tier: 2 }), released: ["provisions"] }), draw(0.99, 0, 0));
  assert.equal(convoyT2.kind, "convoy");
  assert.equal(planBp("convoy", 2), 400);
  // The first reading ("bp") keeps its floor: 200 BP, one T2 event of any kind (a convoy is 100 crates there).
  const bp = decidePlan(input({ h: 10, gd: 4, released: ["provisions"], capMode: "bp" }), draw(0.99, 0, 0));
  assert.equal(bp.inputs.hourBudgetBp, 200);
  assert.equal(bp.skip, "hour_budget");
  assert.equal(decidePlan(input({ h: 10, gd: 4, tile: tile({ tier: 2 }), released: ["provisions"], capMode: "bp" }), draw(0.99, 0, 0)).kind, "convoy");
  // A T2 convoy 40 min earlier fills the floor: the next one waits for the window to slide.
  const at = 10 * HOUR;
  const before: PlannedEvent = { tileKey: "9,9", kind: "convoy", tier: 2, startsAt: at + 5 * MIN - 40 * MIN, endsAt: at - 15 * MIN };
  assert.equal(decidePlan(input({ h: 10, gd: 4, tile: tile({ tier: 2 }), existing: [before], released: ["water"] }), draw(0.99, 0, 0)).skip, "hour_budget");
  // …a T2 oil (200 BP) leaves room for one more T2 oil or water.
  const oilBefore: PlannedEvent = { ...before, kind: "oil" };
  assert.equal(decidePlan(input({ h: 10, gd: 4, tile: tile({ tier: 2 }), existing: [oilBefore], released: ["water"] }), draw(0.99, 0, 0)).kind, "water");
  assert.equal(hourWindowBp([{ startsAt: 0, bp: 200 }, { startsAt: 30 * MIN, bp: 300 }], 59 * MIN, 100), 600);
  assert.equal(hourWindowBp([{ startsAt: 0, bp: 200 }], 61 * MIN, 100), 100);
  // The day budget: 40 000 BP of caps a UTC day.
  const day = Math.floor(at / (24 * HOUR)) * 24 * HOUR;
  const full: PlannedEvent[] = Array.from({ length: 100 }, (_, i) => ({ tileKey: `d${i}`, kind: "oil" as const, tier: 4 as DeepTier, startsAt: day + i * 60_000 * 2, endsAt: day + i * 60_000 * 2 + 1 }));
  const r = decidePlan(input({ h: 1_000, gd: 6, existing: full.filter((e) => Math.abs(e.startsAt - (at + 5 * MIN)) > HOUR) }), draw(0.99, 0, 0));
  assert.equal(planBp("oil", 4) * 100, RES_PLAN.DAY_BUDGET_BP);
  assert.equal(r.skip, "day_budget");
});

test("plan: OIL_GUARANTEE plants oil without the event roll (no oil 90 min, Gd ≥ 2, H ≥ 60)", () => {
  const i = input({ lastByKind: { oil: 10 * HOUR - 100 * MIN }, h: 60, gd: 2 });
  const d = decidePlan(i, draw(0.99, 0.999, 0.999));
  assert.equal(d.kind, "oil");
  assert.equal(d.inputs.oilGuarantee, true);
  assert.equal(decidePlan({ ...i, gd: 1 }, draw(0.99, 0.999, 0.999)).kind, null);
  assert.equal(decidePlan({ ...i, h: 59 }, draw(0.99, 0.999, 0.999)).kind, null);
  assert.equal(decidePlan({ ...i, lastByKind: { oil: 10 * HOUR - 30 * MIN } }, draw(0.99, 0.999, 0.999)).kind, null);
  // Still a boss first.
  assert.equal(decidePlan(i, draw(0, 0.999, 0.999)).kind, "foreman");
});

test("plan: deterministic in the secret draw; commit = sha256(r), the reveal checks it", () => {
  const r = createHmac("sha256", "dev-secret").update("eu1:1,0:100").digest();
  const a = decidePlan(input(), planDrawOf(r));
  const b = decidePlan(input(), planDrawOf(Buffer.from(r)));
  assert.deepEqual(a, b);
  const seedHash = createHash("sha256").update(r).digest("hex");
  assert.equal(createHash("sha256").update(Buffer.from(r.toString("hex"), "hex")).digest("hex"), seedHash);
  const d = planDrawOf(r);
  for (const v of [d.boss, d.event, d.kind]) assert.ok(v >= 0 && v < 1);
  assert.throws(() => planDrawOf(new Uint8Array(4)));
});

test("plan: windows, the yard set and lateness", () => {
  const w = planWindow("oil", 1_000, 1_000 + TILE.CYCLE_MS);
  assert.deepEqual(w, { startsAt: 1_000 + RES_EVENTS.KINDS.oil.startMs, endsAt: 1_000 + RES_EVENTS.KINDS.oil.endMs });
  assert.deepEqual(planWindow("foreman", 1_000, 5_000), { startsAt: 1_000, endsAt: 5_000 });
  assert.equal(planSiteKind("oil"), "oilfield");
  assert.equal(planSiteKind("convoy"), "convoy");
  assert.equal(planSiteKind(null), "idle");
  assert.equal(planTooLate({ startsAt: 100_000 }, 100_000 - RES_PLAN.SKIP_IF_LATER_THAN_MS), false);
  assert.equal(planTooLate({ startsAt: 100_000 }, 100_000 - RES_PLAN.SKIP_IF_LATER_THAN_MS + 1), true);
  assert.equal(resEventOfWevKind(3), "oil");
  assert.equal(resEventOfWevKind(9), "lab");
  assert.equal(resEventOfWevKind(1), null);
});

test("resources: 7 defs of cat resource with weight w, no grade, icon RESOURCE_ICON (HW §9.8, plan §5 p. 703)", () => {
  for (const [r, icon] of Object.entries(RESOURCE_ICON)) {
    const d = itemDef(`res_${r}`)!;
    assert.equal(d.cat, "resource");
    assert.equal(d.icon, icon);
    assert.equal(d.unique, false);
    assert.equal(d.resource, r);
    assert.ok(d.w! >= 1 && d.w! <= 5);
    assert.equal(resourceOfDef(d.id), r);
  }
  assert.equal(itemDef("res_oil")!.stack, 10);
  assert.equal(itemDef("res_serum")!.w, 5);
  assert.equal(resourceOfDef("junk_apple"), null);
});

const prov = (o: Partial<ResProv> = {}): ResProv => ({ ev: "e1", def: "res_oil", mu: "u1", mg: "G", acq: ["mint"], ...o });

test("resources: stacks merge only with the same provenance (InvItem.ref)", () => {
  const a = { uid: "", def: "res_oil", qty: 3, rarity: 0, dur: 0, mag: 0, flags: 0, label: "", ref: "r1" };
  assert.equal(canMerge(a, { ...a, qty: 2 }), true);
  assert.equal(canMerge(a, { ...a, ref: "r2" }), false);
  // Other stacks ignore ref as before.
  const ammo = { uid: "", def: "ammo_light", qty: 3, rarity: 0, dur: 0, mag: 0, flags: 0, label: "", ref: "x" };
  assert.equal(canMerge(ammo, { ...ammo, ref: "" }), true);
  const slots = new Map<string, typeof a>([["p0", { ...a, qty: 9 }]]);
  const plan = planPlace(slots, { ...a, ref: "r2", qty: 4 });
  assert.ok(plan.ok && plan.steps.every((s) => !s.merge && s.key !== "p0"));
  assert.notEqual(resProvKey(prov()), resProvKey(prov({ acq: ["mint", "pass"] })));
});

test("resources: provenance after a take — pass, corpse_kill, ground_gift, corpse_free (HW §9.9)", () => {
  const base = { takerUser: "u2", takerGuild: "G", takerSide: "G", prevUser: "u1", prevGuild: "G" } as const;
  const own = provAfterTake(prov(), { ...base, from: "ground", takerUser: "u1" });
  assert.deepEqual(own.acq, ["mint"]);
  const pass = provAfterTake(prov(), { ...base, from: "ground" });
  assert.deepEqual(pass.acq, ["mint", "pass"]);
  assert.equal(pass.ground, true);
  const passBody = provAfterTake(prov(), { ...base, from: "corpse", killer: { user: "k", guild: "D", side: "D", kid: "x" } });
  assert.deepEqual(passBody.acq, ["mint", "pass"]);
  assert.equal(passBody.ground, false);
  const kill = provAfterTake(prov(), { ...base, from: "corpse", takerGuild: "D", takerSide: "D", killer: { user: "k", guild: "D", side: "D", kid: "entry9" } });
  assert.deepEqual(kill.acq, ["mint", "corpse_kill"]);
  assert.equal(kill.tk, "k");
  assert.equal(kill.tv, "u1");
  assert.equal(kill.tg, "D");
  assert.equal(kill.kid, "entry9");
  const free = provAfterTake(prov(), { ...base, from: "corpse", takerGuild: "D", takerSide: "D", killer: null });
  assert.deepEqual(free.acq, ["mint", "corpse_free"]);
  const gift = provAfterTake(prov(), { ...base, from: "ground", takerGuild: "D", takerSide: "D" });
  assert.deepEqual(gift.acq, ["mint", "ground_gift"]);
  // Two players without a guild never "pass" to each other.
  assert.deepEqual(provAfterTake(prov({ mg: null }), { ...base, from: "ground", takerGuild: null, prevGuild: null, takerSide: "u:u2" }).acq, ["mint", "ground_gift"]);
});

test("resources: carried load and the slow-down the client predicts (HW §9.8)", () => {
  assert.equal(carriedLoad([{ def: "res_oil", qty: 10 }, { def: "res_gold", qty: 2 }, { def: "ammo_light", qty: 60 }]), 20 + 16);
  assert.equal(moveSpeedMult(1, false, 0), 1);
  assert.equal(moveSpeedMult(1, false, 36), loadSpeedMult(36));
  assert.equal(moveSpeedMult(1, true, LOAD.MAX), PLAYER.WALK_SPEED_MULT * loadSpeedMult(LOAD.MAX));
  const idx = buildCollisionIndex({ rects: [], circles: [] }, 4_000, 4_000);
  const free = stepMovement(idx, 1_000, 1_000, ROLL_IDLE, { mx: 1, my: 0, aim: 0 }, 1, 1, true, 0);
  const heavy = stepMovement(idx, 1_000, 1_000, ROLL_IDLE, { mx: 1, my: 0, aim: 0 }, 1, 1, true, LOAD.MAX);
  assert.ok(Math.abs((heavy.x - 1_000) / (free.x - 1_000) - 0.7) < 1e-9);
  // Above NO_ROLL_ABOVE no roll starts.
  assert.equal(stepMovement(idx, 1_000, 1_000, ROLL_IDLE, { mx: 1, my: 0, aim: 0, roll: true }, 1, 1, true, LOAD.NO_ROLL_ABOVE).started, true);
  assert.equal(stepMovement(idx, 1_000, 1_000, ROLL_IDLE, { mx: 1, my: 0, aim: 0, roll: true }, 1, 1, true, LOAD.NO_ROLL_ABOVE + 1).started, false);
});

test("resources: the tier cap pace — perRoundUnits = cap / 25, one side's quota in 6.25 min on every tier", () => {
  for (const t of [2, 3, 4] as const) {
    const cap = eventCapUnits("oil", t);
    assert.equal(perRoundUnits(cap), cap / 25);
    const rounds = sideQuotaUnits(cap) / perRoundUnits(cap);
    assert.equal(rounds * OIL.ROUND_MS, 6.25 * MIN);
  }
});

test("event aux: encode / decode round trip; separators in tags are dropped", () => {
  const a = { q: ["ABC", "D;E"], v: ["ABC", "", "XYZ"], vc: [100, 0, 37.4], t: 64, s: true, o: [12, 0, 18], b: 80 };
  const d = decodeEventAux(encodeEventAux(a));
  assert.deepEqual(d.q, ["ABC", "DE"]);
  assert.deepEqual(d.v, ["ABC", "", "XYZ"]);
  assert.deepEqual(d.vc, [100, 0, 37]);
  assert.equal(d.t, 64);
  assert.equal(d.s, true);
  assert.deepEqual(d.o, [12, 0, 18]);
  assert.equal(d.b, 80);
  assert.deepEqual(decodeEventAux(""), {});
  assert.equal(resFullLabel("oil", "full"), "Bag full — no barrel");
  assert.equal(resFullLabel("lab", "full"), "Bag full — no case");
  assert.equal(resFullLabel("oil", "heavy"), "Too heavy");
});

test("airdrops of an event tile: at most one, never in [start − 2 min; start + 5 min], away from the yard (HW §9.10)", () => {
  const q = RES_MECH.EVENT_TILE_AIRDROP;
  const plans = [
    { n: 1, announceAt: 5 * MIN, landAt: 6 * MIN },
    { n: 2, announceAt: 20 * MIN, landAt: 21 * MIN },
  ];
  assert.equal(eventTileDrops(plans, null, TILE.CYCLE_MS).length, 2);
  const one = eventTileDrops(plans, 5 * MIN, TILE.CYCLE_MS);
  assert.equal(one.length, q.MAX);
  assert.ok(one[0]!.landAt > 5 * MIN + q.QUIET_AFTER_MS);
  assert.equal(one[0]!.announceAt, one[0]!.landAt - DROP.WARN_MS);
  // A landing near the cycle end moves before the window instead.
  const late = eventTileDrops([{ n: 1, announceAt: 31 * MIN, landAt: 32 * MIN }], 33 * MIN, 40 * MIN);
  assert.ok(late[0]!.landAt < 33 * MIN - q.QUIET_BEFORE_MS);
  const yard = { x: 6_000, y: 6_000, w: 4_096, h: 4_096 };
  assert.equal(clearOfYard(6_000 - q.SITE_CLEAR_PX, 7_000, yard), true);
  assert.equal(clearOfYard(6_000 - q.SITE_CLEAR_PX + 1, 7_000, yard), false);
  assert.equal(inYard(7_000, 7_000, yard), true);
  assert.equal(inYard(100, 7_000, yard), false);
  assert.deepEqual(hotScales(20_480), { centre: 6_400, between: 5_000 });
  assert.equal(hotScales(16_384).centre, 5_120);
});
