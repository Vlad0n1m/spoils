import { db } from "@/db/client";
import { spoilsSpot } from "@/lib/spoils-pay/spot-price";
import { caller, json } from "@/lib/lobby/route-helpers";
import { quoteStore } from "@/lib/store/store";

export const dynamic = "force-dynamic";

/**
 * GET /api/store → { products, lockRaids, priceAt, priceMoving, pausedLabel } (lib/store/store.ts): the SPOILS
 * store catalog with each price in US cents and in SPOILS at the rate a purchase converts at (the intent price
 * guard's min(spot, TWAP 30 min, TWAP 6 h); null while no price is known or while the guard pauses purchases —
 * then priceMoving), placeholders flagged onSale false, and for a signed-in player the cosmetics they already own.
 * Anyone may browse; buying needs a registered account (POST /api/store/buy).
 */
export async function GET() {
  const c = await caller();
  const viewerId = c.kind === "user" ? c.userId : null;
  return json(await quoteStore(db, viewerId, await spoilsSpot.get()));
}
