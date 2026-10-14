import { db } from "@/db/client";
import { sellUnlockLevel } from "@/lib/economy/config";
import { spoilsSpot } from "@/lib/spoils-pay/spot-price";
import { MARKET_CATS, type MarketCat } from "@/lib/market/templates";
import { caller, json } from "@/lib/lobby/route-helpers";
import { P2P, P2P_SORTS, browseP2pListings, expireP2pListings, myP2pListings, type P2pSort } from "@/lib/p2p/market";
import { linkedWalletOf } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/p2p/listings (`?cat=weapon|armor|backpack`, `?sort=price_asc|price_desc|newest|rarity`, or
 * `?mine=1` for the caller's lots) → { listings, rules, usdPerSpoils, wallet }: the player market in
 * SPOILS (lib/p2p/market.ts). Anyone may browse; `wallet` is the caller's linked wallet (needed to
 * list and to buy). Lazy 7-day expiry runs here.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const c = await caller();
  const viewerId = c.kind === "user" ? c.userId : null;
  await expireP2pListings(db);
  const catParam = url.searchParams.get("cat") ?? "all";
  const cat: MarketCat = (MARKET_CATS as readonly string[]).includes(catParam) ? (catParam as MarketCat) : "all";
  const sortParam = url.searchParams.get("sort") as P2pSort | null;
  const mine = url.searchParams.get("mine") === "1";
  const [listings, price, wallet] = await Promise.all([
    mine
      ? viewerId
        ? myP2pListings(db, viewerId)
        : Promise.resolve([])
      : browseP2pListings(db, { viewerId, cat, sort: sortParam && P2P_SORTS.includes(sortParam) ? sortParam : "price_asc" }),
    spoilsSpot.get(),
    viewerId ? linkedWalletOf(viewerId) : Promise.resolve(null),
  ]);
  return json({
    listings,
    rules: { feeBps: P2P.FEE_BPS, maxActive: P2P.MAX_ACTIVE, ttlMs: P2P.TTL_MS, sellUnlockLevel: sellUnlockLevel() },
    usdPerSpoils: price?.usd ?? null,
    wallet,
  });
}
