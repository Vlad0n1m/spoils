/**
 * The rules-book labels of the season pages (WP-15; docs/GUILD_SEASON_RULES.md §1, §3, §6.5, §7.2–§7.3, P-3, P-8):
 * seasonLengthLabel, prizeSplitLabel, prizePlaceShareLabel, prizeTopLabel, cosmeticPlacesLabel, topPlacesLabel,
 * minRaidLabel, lootPointsLabel, appealWindowLabel, appealLimitLabel. The specs do not quote these texts (so they are not
 * in spec-labels.test.ts); here each one is pinned to the season as Vlad set it and checked against the book it is
 * built from, so a changed constant changes every page that prints it and nothing is typed twice.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SEASON_RULES,
  appealLimitLabel,
  appealWindowLabel,
  cosmeticPlacesLabel,
  lootPointsLabel,
  minRaidLabel,
  prizePlaceShareLabel,
  prizeSplitLabel,
  prizeTopLabel,
  seasonLengthLabel,
  topPlacesLabel,
} from "./season-rules.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const R = SEASON_RULES;
/** The integers of a label, in order ("Places 4–10" → [4, 10]; "1,000" → 1000). */
const ints = (s: string): number[] => [...s.replace(/(\d),(\d{3})/g, "$1$2").matchAll(/\d+/g)].map((m) => Number(m[0]));

test("season page labels: the texts of the season as set (GS §1, §3, §6.5, §7.2–§7.3, P-3, P-8)", () => {
  assert.equal(seasonLengthLabel(), "100 days");
  assert.equal(prizeSplitLabel(), "50 / 30 / 20");
  assert.deepEqual([1, 2, 3].map(prizePlaceShareLabel), ["50%", "30%", "20%"]);
  assert.equal(prizeTopLabel(), "Top 3");
  assert.equal(prizeTopLabel("guilds"), "Top 3 guilds");
  assert.equal(cosmeticPlacesLabel(), "Places 4–10");
  assert.equal(cosmeticPlacesLabel(true), "4–10");
  assert.equal(topPlacesLabel(), "top 10");
  assert.equal(minRaidLabel(), "8+ min");
  assert.equal(lootPointsLabel(), "A point per 100 CR of loot found in that raid (up to 25)");
  assert.equal(appealWindowLabel(), "72 h");
  assert.equal(appealLimitLabel(), "Up to 1,000 characters");
});

test("season page labels: each number is the rules book's", () => {
  assert.deepEqual(ints(seasonLengthLabel()), [R.LENGTH_DAYS]);
  // The split: one share per prize place, in place order, the same as each place's own label, all of the pool.
  const split = ints(prizeSplitLabel());
  assert.deepEqual(split, R.PRIZE.POOL_BPS.map((bps) => bps / 100));
  assert.equal(split.reduce((a, b) => a + b, 0), 100);
  R.PRIZE.POOL_BPS.forEach((_, k) => assert.equal(prizePlaceShareLabel(k + 1), `${split[k]}%`));
  assert.deepEqual(ints(prizeTopLabel()), [R.PRIZE.POOL_BPS.length]);
  // Cosmetics start right after the prize places and end at the top places.
  assert.deepEqual(ints(cosmeticPlacesLabel()), [...R.PRIZE.COSMETIC_PLACES]);
  assert.equal(R.PRIZE.COSMETIC_PLACES[0], R.PRIZE.POOL_BPS.length + 1);
  assert.deepEqual(ints(topPlacesLabel()), [R.TOP_PLACES]);
  assert.equal(R.PRIZE.COSMETIC_PLACES[1], R.TOP_PLACES);
  assert.deepEqual(ints(minRaidLabel()), [R.MIN_SESSION_MS / MIN]);
  assert.deepEqual(ints(lootPointsLabel()), [R.LOOT_PER_POINT, R.EXTRACT.LOOT_MAX]);
  assert.deepEqual(ints(appealWindowLabel()), [R.APPEAL_MS / HOUR]);
  assert.deepEqual(ints(appealLimitLabel()), [R.BOARD.APPEAL_MAX_CHARS]);
});

test("season page labels: a place outside the prize places has no share; a fractional place is its whole part", () => {
  for (const place of [0, -1, R.PRIZE.POOL_BPS.length + 1, R.TOP_PLACES, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(prizePlaceShareLabel(place), "", String(place));
  assert.equal(prizePlaceShareLabel(2.9), prizePlaceShareLabel(2));
  assert.equal(prizeTopLabel(""), prizeTopLabel(), "an empty noun adds nothing");
});
