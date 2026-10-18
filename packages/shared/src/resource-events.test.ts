import { test } from "node:test";
import assert from "node:assert/strict";
import {
  KOTH_CTL,
  LOAD,
  RESOURCE_KEYS,
  RESOURCE_NAME,
  OIL,
  RES_EVENTS,
  RES_EVENT_KINDS,
  RES_MECH,
  RES_PLAN,
  canContest,
  eventCapMax,
  eventCapUnits,
  eventObjectUnits,
  eventOfResource,
  eventPillLabel,
  eventTextName,
  eventValueBp,
  hourBudgetBp,
  hourBudgetFloorBp,
  kindWeight,
  kothAdvance,
  kothCtl,
  kothRound,
  loadAllowsRoll,
  loadLabel,
  loadSpeedMult,
  maxLiveEvents,
  perRoundUnits,
  pumpLabel,
  quotaReachedLabel,
  releasedPhase,
  resDefId,
  resEventEnabled,
  resourceLoad,
  resourceW,
  scheduledResources,
  sideQuotaUnits,
  splitByWeight,
  splitEven,
  tierEventBpMax,
  unitsForLoad,
  unitsToastLabel,
  type KothHolder,
} from "./resource-events.js";
import { DEEP_TIERS, SITE_KINDS, type DeepTier } from "./world-rules.js";

test("resource events: caps are TIER_CAP units of every kind — 200 / 300 / 400 by tier, w BP each (Vlad's override)", () => {
  assert.equal(RES_EVENTS.CAP_MODE, "units");
  assert.deepEqual([2, 3, 4].map((t) => eventCapUnits("oil", t as DeepTier)), [200, 300, 400]);
  assert.deepEqual([2, 3].map((t) => eventCapUnits("water", t as DeepTier)), [200, 300]);
  assert.equal(eventCapUnits("water", 4), 0);
  assert.equal(eventCapUnits("oil", 1), 0);
  assert.deepEqual([2, 3].map((t) => eventCapUnits("convoy", t as DeepTier)), [200, 300]);
  assert.deepEqual([2, 3, 4].map((t) => eventCapUnits("scrap", t as DeepTier)), [200, 300, 400]);
  assert.deepEqual([3, 4].map((t) => eventCapUnits("crash", t as DeepTier)), [300, 400]);
  assert.deepEqual([3, 4].map((t) => eventCapUnits("vault", t as DeepTier)), [300, 400]);
  assert.equal(eventCapUnits("lab", 4), 400);
  // The weights are kept: a full event is worth TIER_CAP × w BP (a T2 convoy 400, a T4 Serum Lab 2 000).
  for (const k of RES_EVENT_KINDS) {
    const d = RES_EVENTS.KINDS[k];
    for (const t of d.tiers) {
      assert.equal(eventCapUnits(k, t), RES_EVENTS.TIER_CAP[t], `${k} T${t}`);
      assert.equal(eventValueBp(k, t), RES_EVENTS.TIER_CAP[t] * d.w, `${k} T${t}`);
    }
    // Every window ends by 33:00 and fits the event NPC budget.
    assert.ok(d.endMs <= RES_EVENTS.LATEST_END_MS && d.startMs < d.endMs);
    assert.ok(d.npcMax <= RES_EVENTS.EVENT_NPC_MAX);
    assert.ok(SITE_KINDS.includes(d.site));
  }
  assert.equal(eventValueBp("convoy", 2), 400);
  assert.equal(eventValueBp("lab", 4), 2_000);
  assert.equal(tierEventBpMax(4), 2_000);
  assert.equal(tierEventBpMax(2), 400);
  // The other reading ("bp", kept for the econ-sim): floor(TIER_CAP / w) — a full event of any kind is worth TIER_CAP BP.
  assert.deepEqual([2, 3].map((t) => eventCapUnits("convoy", t as DeepTier, "bp")), [100, 150]);
  assert.deepEqual([2, 3, 4].map((t) => eventCapUnits("scrap", t as DeepTier, "bp")), [100, 150, 200]);
  assert.deepEqual([3, 4].map((t) => eventCapUnits("crash", t as DeepTier, "bp")), [100, 133]);
  assert.deepEqual([3, 4].map((t) => eventCapUnits("vault", t as DeepTier, "bp")), [75, 100]);
  assert.equal(eventCapUnits("lab", 4, "bp"), 80);
  for (const k of RES_EVENT_KINDS) {
    const d = RES_EVENTS.KINDS[k];
    for (const t of d.tiers) {
      const bp = eventCapUnits(k, t, "bp") * d.w;
      assert.ok(bp <= RES_EVENTS.TIER_CAP[t] && bp > RES_EVENTS.TIER_CAP[t] - d.w, `${k} T${t} ${bp}`);
      assert.equal(eventCapMax(k, t), RES_EVENTS.TIER_CAP[t]);
    }
  }
  assert.equal(eventCapUnits("crash", 4, "bp") * RES_EVENTS.KINDS.crash.w, 399);
  // WorldEvent.kind codes 3..9 in catalogue order.
  assert.deepEqual(RES_EVENT_KINDS.map((k) => RES_EVENTS.KINDS[k].wevKind), [3, 4, 5, 6, 7, 8, 9]);
});

test("resource events: load = 2 × w — a full load is 28–30 BP of any resource in ≤ 3 slots", () => {
  for (const k of RES_EVENT_KINDS) {
    const d = RES_EVENTS.KINDS[k];
    assert.equal(resourceLoad(d.w, 1), 2 * d.w);
    const units = unitsForLoad(d.w, LOAD.MAX);
    const bp = units * d.w;
    assert.ok(bp >= 28 && bp <= 30, `${k}: ${bp} BP`);
    assert.ok(Math.ceil(units / d.stack) <= 3, `${k}: ${units} units in ${Math.ceil(units / d.stack)} slots`);
  }
  assert.equal(unitsForLoad(4, LOAD.MAX), 7);
  // Logistics: side quota 100 / 150 / 200 barrels; a side's seats × 30 barrels carry it in one trip.
  assert.deepEqual([2, 3, 4].map((t) => sideQuotaUnits(eventCapUnits("oil", t as DeepTier))), [100, 150, 200]);
});

test("resource events: load slows down to −30 % and blocks rolls above 40", () => {
  assert.equal(loadSpeedMult(0), 1);
  assert.equal(loadSpeedMult(LOAD.MAX), 0.7);
  assert.equal(loadSpeedMult(36), 0.82);
  assert.equal(loadSpeedMult(500), 0.7);
  assert.equal(loadSpeedMult(-5), 1);
  assert.equal(loadSpeedMult(Number.NaN), 1);
  assert.equal(loadAllowsRoll(40), true);
  assert.equal(loadAllowsRoll(42), false);
});

test("resource events: planner numbers (HW §9.2)", () => {
  assert.equal(maxLiveEvents(0, 0), 1);
  assert.equal(maxLiveEvents(120, 5), 3);
  assert.equal(maxLiveEvents(500, 9), 6);
  // One guild on the server never grows its own events.
  assert.equal(maxLiveEvents(500, 1), 1);
  // The floor lets any T2 event through: the dearest T2 kind — 400 BP in "units" (a convoy, a scrap yard: 200 × 2),
  // 200 in "bp"; above it 8 BP per human, up to 4 000.
  assert.equal(hourBudgetFloorBp(), 400);
  assert.equal(hourBudgetFloorBp("bp"), RES_EVENTS.TIER_CAP[2]);
  assert.equal(hourBudgetBp(0), 400);
  assert.equal(hourBudgetBp(0, 1, "bp"), 200);
  assert.equal(hourBudgetBp(100), 800);
  assert.equal(hourBudgetBp(10_000), 4_000);
  assert.equal(hourBudgetBp(100, 2), 1_600);
  assert.equal(hourBudgetBp(100, 9), 1_600);
  // Every T2 kind fits the floor, so a quiet server is never left without a launch kind.
  for (const k of RES_EVENT_KINDS) if (RES_EVENTS.KINDS[k].tiers.includes(2)) assert.ok(eventValueBp(k, 2) <= hourBudgetBp(0), k);
  assert.equal(kindWeight(0, false), 1);
  assert.equal(kindWeight(9, false), 4);
  assert.equal(kindWeight(30, true), 8);
  // Bosses roll first; every deep tier has a boss.
  for (const t of DEEP_TIERS) assert.ok(RES_PLAN.BOSS_P[t] > 0 && RES_PLAN.EVENT_P[t] > 0);
  const day = 24 * 3_600_000;
  assert.equal(releasedPhase(0, 0), 1);
  assert.equal(releasedPhase(0, 13 * day), 1);
  assert.equal(releasedPhase(0, 14 * day), 2);
  assert.equal(releasedPhase(0, 35 * day), 3);
});

const H = (id: number, side: string, o: Partial<KothHolder> = {}): KothHolder => ({
  id, side, inZoneMs: 10_000, presenceMs: OIL.PRESENCE_MS, inputAgoMs: 0, staked: true, units: 0, fit: 30, ...o,
});

test("koth: control state, hysteresis and CONTEST_MIN (HW §9.5)", () => {
  assert.equal(kothCtl([], false).ctl, KOTH_CTL.IDLE);
  assert.equal(kothCtl([H(1, "A")], false).ctl, KOTH_CTL.RUNNING);
  assert.equal(kothCtl([H(1, "A"), H(2, "B")], false).ctl, KOTH_CTL.CONTESTED);
  assert.equal(kothCtl([H(1, "A"), H(2, "B")], true).ctl, KOTH_CTL.GUARDED);
  // Hysteresis: a side is present after SIDE_HYST_MS in the zone.
  assert.equal(kothCtl([H(1, "A"), H(2, "B", { inZoneMs: OIL.SIDE_HYST_MS - 1 })], false).ctl, KOTH_CTL.RUNNING);
  assert.equal(kothCtl([H(1, "A"), H(2, "B", { inZoneMs: OIL.SIDE_HYST_MS })], false).ctl, KOTH_CTL.CONTESTED);
  // An idle holder (no input for INPUT_MS) does not count.
  assert.equal(kothCtl([H(1, "A"), H(2, "B", { inputAgoMs: OIL.INPUT_MS + 1 })], false).ctl, KOTH_CTL.RUNNING);
  // A holder without a stake never stops a staked side's pump ...
  const v = kothCtl([H(1, "A"), H(2, "B", { staked: false }), H(3, "B", { staked: false })], false);
  assert.equal(v.ctl, KOTH_CTL.RUNNING);
  assert.deepEqual(v.sides, ["A"]);
  assert.deepEqual(v.counted, [1]);
  // ... and without staked holders everyone counts as usual.
  assert.equal(kothCtl([H(2, "B", { staked: false }), H(3, "C", { staked: false })], false).ctl, KOTH_CTL.CONTESTED);
  assert.equal(canContest(5, 150), true);
  assert.equal(canContest(4, 10_000), false);
  assert.equal(canContest(20, 149), false);
});

test("koth: progress grows only while RUNNING", () => {
  assert.deepEqual(kothAdvance(0, 20_000, KOTH_CTL.RUNNING), { prog: 20_000, rounds: 0 });
  assert.deepEqual(kothAdvance(20_000, 15_000, KOTH_CTL.RUNNING), { prog: 5_000, rounds: 1 });
  assert.deepEqual(kothAdvance(20_000, 15_000, KOTH_CTL.CONTESTED), { prog: 20_000, rounds: 0 });
  assert.deepEqual(kothAdvance(20_000, 15_000, KOTH_CTL.GUARDED), { prog: 20_000, rounds: 0 });
});

test("koth: round grants — cap / 25 to the side, ≤ 2 to a holder, order and round robin", () => {
  assert.deepEqual([200, 300, 400].map(perRoundUnits), [8, 12, 16]);
  // T4 oil: 8 holders × 2 = 16, the side's whole round.
  const eight = Array.from({ length: 8 }, (_, k) => H(k, "A"));
  const r = kothRound({ holders: eight, guarded: false, cap: 400, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.equal(r.ctl, KOTH_CTL.RUNNING);
  assert.equal(r.granted, 16);
  assert.ok(r.grants.every((g) => g.units === 2));
  // 10 holders, T2 (8 a round): one each, the round robin decides who; never 2 before everyone has 1.
  const ten = Array.from({ length: 10 }, (_, k) => H(k, "A"));
  const r2 = kothRound({ holders: ten, guarded: false, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.equal(r2.granted, 8);
  assert.deepEqual(r2.grants.map((g) => g.id), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(r2.rrNext, 7);
  const r3 = kothRound({ holders: ten, guarded: false, cap: 200, minted: 8, sideMinted: { A: 8 }, rrFrom: r2.rrNext });
  assert.deepEqual(r3.grants.map((g) => g.id), [8, 9, 0, 1, 2, 3, 4, 5]);
  // Fewer units first, then more presence.
  const mixed = [H(1, "A", { units: 4 }), H(2, "A", { units: 0, presenceMs: 16_000 }), H(3, "A", { units: 0, presenceMs: 20_000 })];
  const r4 = kothRound({ holders: mixed, guarded: false, cap: 25 * 2, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.deepEqual(r4.grants, [{ id: 3, units: 1 }, { id: 2, units: 1 }]);
  // No presence or no room — no unit; nobody can take one — the round is lost and the cap kept.
  const r5 = kothRound({ holders: [H(1, "A", { presenceMs: OIL.PRESENCE_MS - 1 }), H(2, "A", { fit: 0 })], guarded: false, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.equal(r5.lost, true);
  assert.equal(r5.granted, 0);
  // Contested or guarded rounds grant nothing.
  assert.equal(kothRound({ holders: [H(1, "A"), H(2, "B")], guarded: false, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 }).granted, 0);
  assert.equal(kothRound({ holders: [H(1, "A")], guarded: true, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 }).granted, 0);
  // An unstaked holder of another side neither contests nor gets units.
  const r6 = kothRound({ holders: [H(1, "A"), H(2, "B", { staked: false })], guarded: false, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.equal(r6.side, "A");
  assert.deepEqual(r6.grants.map((g) => g.id), [1]);
});

test("koth: the 2 s hysteresis decides only side presence; presence across exits earns the unit", () => {
  // Holder 2 earned 15 s of presence, stepped out and came back 0.5 s before the round tick.
  const back = H(2, "A", { inZoneMs: 500, presenceMs: OIL.PRESENCE_MS + 3_000 });
  const r = kothRound({ holders: [H(1, "A"), back], guarded: false, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.equal(r.ctl, KOTH_CTL.RUNNING);
  assert.deepEqual(r.grants.map((g) => g.id).sort(), [1, 2]);
  // Alone and back for < 2 s: the side is not present yet — no round at all (IDLE), not a lost round.
  const alone = kothRound({ holders: [back], guarded: false, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.equal(alone.ctl, KOTH_CTL.IDLE);
  assert.equal(alone.granted, 0);
  assert.equal(alone.lost, false);
  // Still a holder: no input for INPUT_MS — no unit; staked mode — an unstaked returner gets none.
  const idle = kothRound({ holders: [H(1, "A"), { ...back, inputAgoMs: OIL.INPUT_MS + 1 }], guarded: false, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.deepEqual(idle.grants.map((g) => g.id), [1]);
  const free = kothRound({ holders: [H(1, "A"), { ...back, staked: false }], guarded: false, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.deepEqual(free.grants.map((g) => g.id), [1]);
  // Without staked holders everyone of the side counts, the returner included.
  const allFree = kothRound({ holders: [H(1, "A", { staked: false }), { ...back, staked: false }], guarded: false, cap: 200, minted: 0, sideMinted: {}, rrFrom: -1 });
  assert.deepEqual(allFree.grants.map((g) => g.id).sort(), [1, 2]);
});

test("koth: side quota stops the side's rounds; one side takes its quota in ~6.25 min", () => {
  const eight = Array.from({ length: 8 }, (_, k) => H(k, "A"));
  let minted = 0;
  let rr = -1;
  let rounds = 0;
  for (;;) {
    const r = kothRound({ holders: eight, guarded: false, cap: 400, minted, sideMinted: { A: minted }, rrFrom: rr });
    if (r.granted === 0) {
      assert.equal(r.quotaReached, true);
      break;
    }
    minted += r.granted;
    rr = r.rrNext;
    rounds++;
  }
  assert.equal(minted, sideQuotaUnits(400));
  // 200 / 16 = 12.5 rounds of 30 s: the quota in 13 rounds (6.25 min of pure pumping, rounded up).
  assert.equal(rounds, 13);
  // The other side can still take the rest of the cap.
  const r = kothRound({ holders: [H(9, "B")], guarded: false, cap: 400, minted, sideMinted: { A: minted }, rrFrom: -1 });
  assert.equal(r.granted, 2);
  // Last units of the cap.
  const last = kothRound({ holders: eight, guarded: false, cap: 400, minted: 399, sideMinted: { A: 150 }, rrFrom: -1 });
  assert.equal(last.granted, 1);
});

test("resource events: object amounts add up to the cap (HW §9.6)", () => {
  assert.deepEqual(splitEven(133, 5), [27, 27, 27, 26, 26]);
  // "units" (in force): 300 / 400 terminal crates and gold bars in five parts.
  assert.deepEqual(eventObjectUnits("crash", 4), [80, 80, 80, 80, 80]);
  assert.deepEqual(eventObjectUnits("crash", 3), [60, 60, 60, 60, 60]);
  assert.deepEqual(eventObjectUnits("vault", 3), [60, 60, 60, 60, 60]);
  assert.deepEqual(eventObjectUnits("vault", 4), [80, 80, 80, 80, 80]);
  const crates = eventObjectUnits("convoy", 2);
  assert.equal(crates.length, RES_MECH.CONVOY.CRATES);
  assert.equal(crates.reduce((s, v) => s + v, 0), 200);
  assert.ok(crates.every((c) => c === 25));
  assert.ok(eventObjectUnits("convoy", 3).every((c) => c === 37 || c === 38));
  // The scrap wrecks scale the "bp" split (8 × 11 + 12 on T2) by the cap: 16 × 11 + 24 = 200.
  assert.deepEqual(eventObjectUnits("scrap", 2).slice(-2), [16, 24]);
  assert.equal(eventObjectUnits("scrap", 4).reduce((s, v) => s + v, 0), 400);
  // The other reading keeps its splits (the econ-sim).
  assert.deepEqual(eventObjectUnits("crash", 4, eventCapUnits("crash", 4, "bp")), [27, 27, 27, 26, 26]);
  assert.deepEqual(eventObjectUnits("vault", 3, eventCapUnits("vault", 3, "bp")), [15, 15, 15, 15, 15]);
  assert.deepEqual(eventObjectUnits("scrap", 2, eventCapUnits("scrap", 2, "bp")).slice(-2), [8, 12]);
  assert.deepEqual(eventObjectUnits("scrap", 4, eventCapUnits("scrap", 4, "bp")).slice(-1), [24]);
  for (const k of RES_EVENT_KINDS) {
    for (const t of RES_EVENTS.KINDS[k].tiers) {
      for (const mode of ["units", "bp"] as const) {
        const parts = eventObjectUnits(k, t, eventCapUnits(k, t, mode));
        assert.equal(parts.reduce((s, v) => s + v, 0), eventCapUnits(k, t, mode), `${k} T${t} ${mode}`);
      }
    }
  }
});

test("resource events: Chemist cases by damage with the side quota; excess to others, else it burns", () => {
  const quota = sideQuotaUnits(80);
  const a = splitByWeight(80, { A: 900, B: 300 }, quota);
  assert.deepEqual(a.alloc, { A: 40, B: 40 });
  assert.equal(a.burned, 0);
  const b = splitByWeight(80, { A: 1_000 }, quota);
  assert.deepEqual(b.alloc, { A: 40 });
  assert.equal(b.burned, 40);
  const c = splitByWeight(80, { A: 500, B: 300, C: 200 }, quota);
  assert.equal(c.alloc.A! + c.alloc.B! + c.alloc.C!, 80);
  assert.ok(c.alloc.A! <= quota);
  assert.deepEqual(splitByWeight(10, { A: 1, B: 1, C: 1 }).alloc, { A: 4, B: 3, C: 3 });
});

test("resource events review fix: splitByWeight ignores non-finite weights and never gives a negative share", () => {
  const a = splitByWeight(80, { A: Number.POSITIVE_INFINITY, B: Number.NaN, C: 100 }, 40);
  assert.deepEqual(a.alloc, { A: 0, B: 0, C: 40 });
  assert.equal(a.burned, 40);
  const b = splitByWeight(10, { A: 1, B: 1 }, -5);
  assert.deepEqual(b.alloc, { A: 0, B: 0 });
  assert.equal(b.burned, 10);
  assert.deepEqual(splitByWeight(Number.NaN, { A: 1 }), { alloc: { A: 0 }, burned: 0 });
});

test("resources: def ids, the kind of a resource and its w; the release list (HW §9.1)", () => {
  assert.equal(resDefId("oil"), "res_oil");
  assert.equal(resDefId("serum"), "res_serum");
  for (const k of RES_EVENT_KINDS) {
    const r = RES_EVENTS.KINDS[k].resource;
    assert.equal(eventOfResource(r), k);
    assert.equal(resourceW(r), RES_EVENTS.KINDS[k].w);
    assert.ok(RESOURCE_NAME[r].length > 0);
  }
  assert.equal(new Set(RES_EVENT_KINDS.map((k) => RES_EVENTS.KINDS[k].resource)).size, RESOURCE_KEYS.length);
  assert.deepEqual([eventOfResource("provisions"), eventOfResource("electronics"), eventOfResource("gold")], ["convoy", "crash", "vault"]);
  assert.deepEqual([resourceW("oil"), resourceW("scrap"), resourceW("electronics"), resourceW("gold"), resourceW("serum")], [1, 2, 3, 4, 5]);
  // The schedule: oil, water, provisions at the start; scrap and electronics from day 15; gold and serum from day 36.
  const start = Date.UTC(2026, 10, 2);
  const day = (d: number) => start + (d - 1) * 86_400_000;
  assert.deepEqual(scheduledResources(start, day(1)), ["oil", "water", "provisions"]);
  assert.deepEqual(scheduledResources(start, day(15)), ["oil", "water", "provisions", "scrap", "electronics"]);
  assert.deepEqual(scheduledResources(start, day(36)), [...RESOURCE_KEYS]);
  // The live flag is economy_params.released_resources — W can hold a phase back without a new build.
  assert.equal(resEventEnabled("crash", scheduledResources(start, day(15))), true);
  assert.equal(resEventEnabled("crash", ["oil", "water", "provisions", "scrap"]), false);
  assert.equal(resEventEnabled("lab", scheduledResources(start, day(35))), false);
});

test("resource labels (HW §9.5, §9.6): pump, load, toasts and quota read their numbers from the rules", () => {
  assert.equal(eventTextName("oil"), "Oil pump");
  assert.equal(eventTextName("crash"), "Satellite crash");
  assert.equal(eventPillLabel("oil", 130_000), "OIL PUMP · 2:10");
  assert.equal(unitsToastLabel("oil", 2), "+2 Oil barrels");
  assert.equal(unitsToastLabel("vault", 1), "+1 Gold bar");
  assert.equal(loadLabel(36), "Load 36/60 · −18% speed");
  assert.equal(loadLabel(LOAD.MAX), "Load 60/60 · −30% speed");
  assert.equal(loadLabel(0), "Load 0/60");
  assert.equal(loadLabel(999), "Load 60/60 · −30% speed");
  const cap = eventCapUnits("oil", 3);
  assert.equal(pumpLabel({ ctl: KOTH_CTL.IDLE, minted: 142, cap }), "Pump 142/300");
  assert.equal(pumpLabel({ ctl: KOTH_CTL.RUNNING, minted: 142, cap, nextRoundMs: 12_000 }), "Oil pump: running · next barrel 0:12");
  assert.equal(pumpLabel({ ctl: KOTH_CTL.CONTESTED, minted: 142, cap }), "Contested — pump stopped");
  assert.equal(pumpLabel({ ctl: KOTH_CTL.GUARDED, minted: 0, cap }), "Guarded — clear the guards");
  assert.equal(pumpLabel({ ctl: KOTH_CTL.RUNNING, minted: cap, cap }), "Pump dry");
  assert.equal(quotaReachedLabel("oil", "ABC"), "Pump quota reached for [ABC]");
  assert.equal(quotaReachedLabel("scrap", "ABC"), "Quota reached for [ABC]");
});
