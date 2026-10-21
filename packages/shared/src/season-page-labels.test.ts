/**
 * The rules-book labels of the season pages (WP-15; docs/GUILD_SEASON_RULES.md §2, P-3): minRaidLabel and
 * lootPointsLabel. The specs do not quote these texts (so they are not in spec-labels.test.ts); here each one is pinned
 * to the season as Vlad set it and checked against the book it is built from, so a changed constant changes every page
 * that prints it and nothing is typed twice. Pivot 21.10: the prize labels (the split, the prize places, the cosmetic
 * places, the appeal window) went with the season prizes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as book from "./season-rules.js";
import { SEASON_RULES, lootPointsLabel, minRaidLabel } from "./season-rules.js";

const MIN = 60_000;
const R = SEASON_RULES;
/** The integers of a label, in order ("1,000" → 1000). */
const ints = (s: string): number[] => [...s.replace(/(\d),(\d{3})/g, "$1$2").matchAll(/\d+/g)].map((m) => Number(m[0]));

test("season page labels: the texts of the season as set (GS §2, P-3)", () => {
  assert.equal(minRaidLabel(), "8+ min");
  assert.equal(lootPointsLabel(), "A point per 100 CR of loot found in that raid (up to 25)");
});

test("season page labels: each number is the rules book's", () => {
  assert.deepEqual(ints(minRaidLabel()), [R.MIN_SESSION_MS / MIN]);
  assert.deepEqual(ints(lootPointsLabel()), [R.LOOT_PER_POINT, R.EXTRACT.LOOT_MAX]);
});

test("season page labels: no prize labels left in the book (pivot 21.10)", () => {
  const names = Object.keys(book);
  for (const n of ["prizePoolLabel", "prizeShareLabel", "prizeCheckLabel", "prizeSplitLabel", "prizePlaceShareLabel", "prizeTopLabel", "cosmeticPlacesLabel", "prizeEligible", "prizeSplit", "verifiedDaily"]) {
    assert.ok(!names.includes(n), `${n} is gone`);
  }
});
