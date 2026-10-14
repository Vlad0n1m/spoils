import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE, baseLevel, gateMinBp, gateReplacedLabel, gateResourceLive, rationOilBp, releasedDays } from "./guild-base.js";
import { GUILD } from "./guild.js";

test("guild base: levels, totals and gates never above the step's BP (GS §4.2, B-1)", () => {
  assert.equal(BASE.LEVELS.length, BASE.MAX_LEVEL);
  let total = 0;
  for (const l of BASE.LEVELS) {
    total += l.stepBp;
    assert.equal(l.totalBp, total, `L${l.level} total`);
    assert.ok(gateMinBp(l.gate) <= l.stepBp, `L${l.level}: gate ${gateMinBp(l.gate)} > step ${l.stepBp}`);
  }
  // Vlad's first two steps and the cheaper levels 4–8 (§5 p. 55).
  assert.deepEqual(BASE.LEVELS.map((l) => l.totalBp), [0, 1_500, 3_000, 6_000, 11_000, 17_000, 24_000, 34_000]);
  assert.deepEqual(BASE.LEVELS.map((l) => gateMinBp(l.gate)), [0, 0, 600, 600, 2_300, 4_800, 6_300, 9_800]);
  assert.equal(baseLevel(0).level, 1);
  assert.equal(baseLevel(99).level, 8);
});

test("guild base: ration fuel, seats and the release grace", () => {
  // L8 with 24 claimants: ≤ 24 BP of oil a day.
  assert.equal(rationOilBp(8, 24, 1), 24);
  assert.equal(rationOilBp(1, 20, BASE.UPGRADE_KEEP_OIL_DAYS), 35);
  assert.equal(BASE.SEATS, GUILD.MAX_MEMBERS);
  assert.equal(BASE.SEATS + BASE.RECRUIT_SLOTS, 24);
  const day = 86_400_000;
  assert.equal(gateResourceLive(null, 0), false);
  assert.equal(gateResourceLive(0, 13 * day), false);
  assert.equal(gateResourceLive(0, 14 * day), true);
});

test("guild base: days since release and the B-1 label of a replaced gate", () => {
  const day = 86_400_000;
  assert.equal(releasedDays(null, 5 * day), null);
  assert.equal(releasedDays(undefined, 5 * day), null);
  assert.equal(releasedDays(0, 0), 0);
  assert.equal(releasedDays(0, day - 1), 0);
  assert.equal(releasedDays(day, 15 * day), 14);
  // L6 gate: gold ≥ 1 200 BP; until gold is live it reads as any released BP.
  const l6 = baseLevel(6).gate!;
  assert.equal(gateReplacedLabel("gold", l6.min!.gold!), "Gold not released — any 1,200 BP");
  assert.equal(gateReplacedLabel("electronics", 600), "Electronics not released — any 600 BP");
});

test("guild base review fix: a broken level or count never yields undefined or NaN", () => {
  assert.equal(baseLevel(Number.NaN).level, 1);
  assert.equal(baseLevel(Number.POSITIVE_INFINITY).level, 1);
  assert.equal(baseLevel(99).level, BASE.MAX_LEVEL);
  assert.equal(rationOilBp(8, Number.NaN, 7), 0);
  assert.equal(rationOilBp(Number.NaN, 4, 7), 4 * 7 * BASE.LEVELS[0]!.oilPerRationBp);
  assert.ok(Number.isFinite(rationOilBp(8, 24, Number.NaN)));
});
