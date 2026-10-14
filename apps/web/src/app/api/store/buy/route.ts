import { z } from "zod";
import { db } from "@/db/client";
import { spoilsSpot } from "@/lib/spoils-pay/spot-price";
import { readJson } from "@/lib/lobby/route-helpers";
import { payCaller, payErrorResponse, reply } from "@/lib/spoils-pay/server";
import { startStorePurchase, type StoreBuyErr } from "@/lib/store/store";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ product: z.string().min(1).max(40), requestId: z.string().uuid() });

const MESSAGES: Record<StoreBuyErr, string> = {
  bad_product: "That product does not exist.",
  not_on_sale: "That one is not on sale yet.",
  owned: "You already own it.",
  bad_request: "Reload the shop and try again.",
};

/**
 * POST /api/store/buy { product, requestId } → { intent }: starts a SPOILS store purchase as a payment
 * intent (reason "store", the product's USD price in SPOILS at the live rate, 50 % owner / 50 % season
 * pool). The same requestId returns the same intent. Pay it with the linked wallet
 * (/api/spoils/pay/<id>/prepare → confirm) or, inside the iDos client, from the iDos balance
 * (/api/idos/pay/<id>); the item is delivered to the stash once paid. 503 no_price without a token price.
 */
export async function POST(req: Request) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body", message: "Pick a product." });
  try {
    const r = await startStorePurchase(db, who.userId, parsed.data.product, parsed.data.requestId, { price: () => spoilsSpot.get() });
    if (!r.ok) return reply(r.code === "bad_product" ? 404 : 409, { error: r.code, message: MESSAGES[r.code] });
    return reply(200, { intent: r.intent });
  } catch (e) {
    return payErrorResponse(e);
  }
}
