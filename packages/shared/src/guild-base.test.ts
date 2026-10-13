import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE, baseLevel, gateMinBp, gateResourceLive, rationOilBp } from "./guild-base.js";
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
