import { db } from "@/db/client";
import { spoilsSpot } from "@/lib/spoils-pay/spot-price";
import { startPassPurchase } from "@/lib/season/pass";
import type { SeasonPassBuyDto } from "@/lib/season/types";
import { payCaller, payErrorResponse, reply } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/season/pass → SeasonPassBuyDto { intent }: the caller's SPOILS payment intent for this
 * season's pass ($5 at the live rate, reason season_pass; the same intent while it can still be paid).
 * Pay it with lib/spoils-pay (wallet: /api/spoils/pay/<id>/prepare + confirm; iDos frame:
 * /api/idos/pay/<id>); the pass is granted once the payment is confirmed. 409 has_pass, 410
 * season_over, 503 no_price.
 */
export async function POST() {
  const who = await payCaller();
  if (!who.ok) return who.res;
  try {
    const r = await startPassPurchase(db, who.userId, { price: () => spoilsSpot.get() });
    if (!r.ok) {
      return r.code === "has_pass"
        ? reply(409, { error: "has_pass", message: "You already have this season's pass." })
        : reply(410, { error: "season_over", message: "This season is over." });
    }
    return reply(200, { intent: r.intent } satisfies SeasonPassBuyDto);
  } catch (e) {
    return payErrorResponse(e);
  }
}
