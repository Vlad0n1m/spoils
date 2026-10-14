/**
 * iDos SPOILS payment rules (lib/idos/shop-rules.ts): cents → SPOILS rounding, the payment
 * decomposition, the number formats, and the iDos account key (lib/idos/verify.ts). Loot v2 (WP-3)
 * removed the crate shop and its tests.
 * Run: apps/game-server/node_modules/.bin/tsx --test src/lib/idos/shop-rules.test.ts (from apps/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  IDOS_SHOP,
  SPOILS_MAX_PAYABLE,
  decomposeSpoils,
  formatSpoilsCompact,
  formatUsdCents,
  spoilsForCents,
  spoilsPerCent,
} from "./shop-rules";
import { parseIdosAccountKey } from "./verify";

/** The live price on 05.10: 1¢ ≈ 2 750 SPOILS. */
const PRICE = 0.0000036;

describe("iDos payment plumbing", () => {
  it("keeps the price cache and the per-player pay limit", () => {
    assert.ok(IDOS_SHOP.PRICE_CACHE_MS < IDOS_SHOP.PRICE_MAX_AGE_MS);
    assert.ok(IDOS_SHOP.BUY_BURST > 0 && IDOS_SHOP.BUY_REFILL_MS > 0);
  });

  it("parses the iDos account key", () => {
    assert.deepEqual(parseIdosAccountKey("8YECHSD4/abc_DEF-1"), { titleId: "8YECHSD4", userId: "abc_DEF-1" });
    assert.deepEqual(parseIdosAccountKey("8YECHSD4-DEV/u1"), { titleId: "8YECHSD4-DEV", userId: "u1" });
    for (const bad of [null, undefined, "", "noslash", "/u", "T/"]) assert.equal(parseIdosAccountKey(bad), null, String(bad));
  });
});

describe("cents → SPOILS", () => {
  it("rounds UP to a multiple of 1 000 at the live price", () => {
    // 5¢ at $0.0000036 = 13 888.9 SPOILS → 14 000.
    assert.equal(spoilsForCents(5, PRICE), 14_000);
    assert.equal(spoilsForCents(1, PRICE), 3_000); // 2 777.8 → 3 000
    assert.equal(spoilsForCents(100, PRICE), 278_000); // 277 777.8 → 278 000
    assert.equal(spoilsForCents(1, 0.00001), 1_000, "an exact multiple is not bumped a step");
    assert.equal(spoilsForCents(1, 1), 1_000, "never below one step");
  });

  it("refuses no price, a bad price and amounts the two offers cannot pay", () => {
    assert.equal(spoilsForCents(5, 0), null);
    assert.equal(spoilsForCents(5, -1), null);
    assert.equal(spoilsForCents(5, Number.NaN), null);
    assert.equal(spoilsForCents(100, 1e-12), null, "above 100 × 100k + 99 × 1k");
    assert.equal(SPOILS_MAX_PAYABLE, 10_099_000);
  });

  it("SPOILS per cent for display", () => {
    assert.ok(Math.abs(spoilsPerCent(PRICE) - 2777.777) < 0.01);
    assert.equal(spoilsPerCent(0), 0);
  });
});

describe("payment decomposition", () => {
  it("a × pay_100k + b × pay_1k, biggest first, empty legs left out", () => {
    assert.deepEqual(decomposeSpoils(14_000), [{ offerId: "pay_1k", count: 14, spoils: 14_000, key: "1k" }]);
    assert.deepEqual(decomposeSpoils(278_000), [
      { offerId: "pay_100k", count: 2, spoils: 200_000, key: "100k" },
      { offerId: "pay_1k", count: 78, spoils: 78_000, key: "1k" },
    ]);
    assert.deepEqual(decomposeSpoils(300_000), [{ offerId: "pay_100k", count: 3, spoils: 300_000, key: "100k" }]);
    assert.deepEqual(decomposeSpoils(SPOILS_MAX_PAYABLE)?.map((l) => l.count), [100, 99]);
  });

  it("refuses non-multiples, zero, negatives and more than 100 of an offer", () => {
    for (const bad of [0, -1_000, 1_500, 999, 10_100_000, 1.5e3 + 0.5]) assert.equal(decomposeSpoils(bad), null, String(bad));
  });

  it("store-sized prices at the live price can be paid ($0.01 … $10)", () => {
    for (const cents of [1, 5, 50, 100, 500, 1_000]) {
      const amount = spoilsForCents(cents, PRICE)!;
      const legs = decomposeSpoils(amount)!;
      assert.equal(legs.reduce((s, l) => s + l.spoils, 0), amount, String(cents));
    }
  });

  it("formats dollars", () => {
    assert.equal(formatUsdCents(5), "$0.05");
    assert.equal(formatUsdCents(100), "$1.00");
  });
});

describe("formatSpoilsCompact (lobby top-bar pill)", () => {
  it("groups whole SPOILS below 100 000 like CR", () => {
    assert.equal(formatSpoilsCompact(0), "0");
    assert.equal(formatSpoilsCompact(7), "7");
    assert.equal(formatSpoilsCompact(999.9), "999");
    assert.equal(formatSpoilsCompact(1_000), "1 000");
    assert.equal(formatSpoilsCompact(99_999), "99 999");
  });
  it("goes compact from 100K and rounds down", () => {
    assert.equal(formatSpoilsCompact(100_000), "100K");
    assert.equal(formatSpoilsCompact(123_999), "123K");
    assert.equal(formatSpoilsCompact(999_999), "999K");
    assert.equal(formatSpoilsCompact(1_000_000), "1M");
    assert.equal(formatSpoilsCompact(1_299_999), "1.2M");
    assert.equal(formatSpoilsCompact(9_999_999), "9.9M");
    assert.equal(formatSpoilsCompact(12_500_000), "12M");
    assert.equal(formatSpoilsCompact(1_500_000_000), "1.5B");
  });
  it("answers 0 for negative or non-finite input", () => {
    assert.equal(formatSpoilsCompact(-5), "0");
    assert.equal(formatSpoilsCompact(Number.NaN), "0");
    assert.equal(formatSpoilsCompact(Number.POSITIVE_INFINITY), "0");
  });
});
