import { MARKET, RESOURCE_KEYS, RES_MARKET, type ResourceKey } from "@extract/shared";
import { db } from "@/db/client";
import { caller, json } from "@/lib/lobby/route-helpers";
import { P2P } from "@/lib/p2p/market";
import { browseResourceLots, expireResourceLots, myResourceLots } from "@/lib/p2p/resource-lots";
import { spoilsSpot } from "@/lib/spoils-pay/spot-price";

export const dynamic = "force-dynamic";

/**
 * GET /api/p2p/res/listings (`?resource=oil|…`, or `?mine=1` for the caller's lots) → { lots, rules, usdPerSpoils }: the
 * market's resource lots (lib/p2p/resource-lots.ts; HW §9.8), CR lots first, each cheapest per BP first; `usdPerSpoils`
 * turns a SPOILS price into dollars. Anyone may browse; lazy 7-day expiry runs here.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const c = await caller();
  const viewerId = c.kind === "user" ? c.userId : null;
  await expireResourceLots(db);
  const r = url.searchParams.get("resource");
  const resource = r && (RESOURCE_KEYS as readonly string[]).includes(r) ? (r as ResourceKey) : null;
  const mine = url.searchParams.get("mine") === "1";
  const [lots, price] = await Promise.all([
    mine ? (viewerId ? myResourceLots(db, viewerId) : Promise.resolve([])) : browseResourceLots(db, { viewerId, resource }),
    spoilsSpot.get(),
  ]);
  return json({
    lots,
    rules: { lotMin: RES_MARKET.LOT_MIN, lotMax: RES_MARKET.LOT_MAX, feeBps: P2P.FEE_BPS, maxActive: P2P.MAX_ACTIVE, ttlMs: P2P.TTL_MS, crPriceMax: MARKET.CR_PRICE_MAX },
    usdPerSpoils: price?.usd ?? null,
  });
}
