import { db } from "@/db/client";
import { spoilsSpot } from "@/lib/spoils-pay/spot-price";
import { caller, json } from "@/lib/lobby/route-helpers";
import { quoteStore } from "@/lib/store/store";

export const dynamic = "force-dynamic";

/**
 * GET /api/store → { products, lockRaids, priceAt } (lib/store/store.ts): the SPOILS store catalog
 * with each price in US cents and in SPOILS at the live token price (null while no price is known),
 * placeholders flagged onSale false, and for a signed-in player the cosmetics they already own.
 * Anyone may browse; buying needs a registered account (POST /api/store/buy).
 */
export async function GET() {
  const c = await caller();
  const viewerId = c.kind === "user" ? c.userId : null;
  return json(await quoteStore(db, viewerId, await spoilsSpot.get()));
}
