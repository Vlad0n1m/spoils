/**
 * Routes loot v2 removed answer a JSON 410 with a message for the iDos shell built before it.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/lobby/legacy-gone.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LEGACY_GONE, LEGACY_MARKET_COMPAT, legacyGone } from "./legacy-gone";
import * as traderBound from "../../app/api/trader/bound/route";
import * as crMarket from "../../app/api/market/[...path]/route";
import * as crates from "../../app/api/idos/shop/route";
import * as cratesBuy from "../../app/api/idos/shop/buy/route";
import * as starter from "../../app/api/stash/starter/route";
import * as onchain from "../../app/api/onchain/[...path]/route";

test("legacyGone: 410 gone with the message, never cached", async () => {
  const r = legacyGone("traderBound");
  assert.equal(r.status, 410);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.deepEqual(await r.json(), { error: "gone", message: LEGACY_GONE.traderBound });
});

test("every route loot v2 removed answers GET and POST with its 410 (the old shell's calls)", async () => {
  const routes = [
    [traderBound, "traderBound"],
    [crMarket, "crMarket"],
    [crates, "crates"],
    [cratesBuy, "crates"],
    [starter, "starterKit"],
    [onchain, "onchain"],
  ] as const;
  for (const [mod, key] of routes) {
    for (const res of [mod.GET(), mod.POST()]) {
      assert.equal(res.status, 410, key);
      const body = (await res.json()) as { error: string; message: string };
      assert.equal(body.error, "gone");
      assert.equal(body.message, LEGACY_GONE[key]);
    }
  }
  for (const m of Object.values(LEGACY_GONE)) assert.ok(m.length > 0 && m.length <= 120 && !/\bSOL\b/.test(m), m);
});

test("the old shell's CR list dialog still finds market.listingFeeCr[rarity] (zeros) in /api/stash, so it renders and its List gets the 410", () => {
  for (let r = 0; r <= 3; r++) assert.equal(LEGACY_MARKET_COMPAT.listingFeeCr[r], 0);
});
