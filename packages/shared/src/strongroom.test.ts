import { test } from "node:test";
import assert from "node:assert/strict";

test("strongroom: a stash of one weapon and one armor / backpack, rarer by room tier; containers roll one tier up", async () => {
  const { rollStrongroomStash, strongroomTier, STRONGROOM } = await import("./alpha-loot.js");
  assert.deepEqual([strongroomTier(2), strongroomTier(3), strongroomTier(4)], [3, 4, 4]);
  for (const tier of [2, 3, 4]) {
    const minRarity = Math.min(...STRONGROOM.STASH_WEAPON_RARITY[tier]!.map((r) => r.rarity));
    for (let seed = 1; seed < 200; seed++) {
      const s = rollStrongroomStash(seed, 3, tier);
      assert.equal(s.length, 2);
      assert.ok(s[0]!.rarity >= minRarity, `T${tier} weapon rarity ${s[0]!.rarity}`);
      assert.match(s[1]!.def, new RegExp(`^(armor|backpack)_${STRONGROOM.STASH_GEAR_LEVEL[tier]}$`));
    }
    assert.deepEqual(rollStrongroomStash(42, 1, tier), rollStrongroomStash(42, 1, tier), "deterministic");
  }
});
