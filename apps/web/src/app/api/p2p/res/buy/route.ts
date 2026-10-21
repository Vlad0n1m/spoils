import { z } from "zod";
import { db } from "@/db/client";
import { readJson } from "@/lib/lobby/route-helpers";
import { buyCrResourceLot, reserveResourceLot, type ResLotBuyErr } from "@/lib/p2p/resource-lots";
import { payCaller, payErrorResponse, reply } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ listingId: z.string().uuid() });

const MESSAGES: Record<ResLotBuyErr, string> = {
  not_found: "That lot does not exist.",
  gone: "Someone else bought it first (or the seller withdrew it).",
  expired: "That lot has expired.",
  own_listing: "That's your own lot.",
  reserved: "Another player is paying for it right now. Try again in a few minutes.",
  no_wallet: "Link a Solana wallet first: you pay the seller from it.",
  seller_no_wallet: "The seller has no wallet linked right now, so this lot cannot be paid.",
  same_wallet: "You cannot buy from your own wallet.",
  market_paused: "The market is paused for a moment. Nothing was charged; try again later.",
  cr_lot: "That lot is priced in CR.",
  spoils_lot: "That lot is priced in SPOILS.",
  no_credits: "Not enough CR. Raid and sell your loot to earn more.",
};

/**
 * POST /api/p2p/res/buy { listingId }: a CR lot → { bought: true, credits }: bought at once (lib/p2p/cr.ts), the units are in
 * the caller's stash; a SPOILS lot → { intent, resumed }: reserves the lot and returns the payment intent (95 % to the
 * seller's wallet, the usual fee); the units move to the buyer's stash on the verified payment (`p2p_res` grant).
 */
export async function POST(req: Request) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body", message: "Pick a lot." });
  try {
    const cr = await buyCrResourceLot(db, who.userId, parsed.data.listingId);
    if (cr.ok) return reply(200, { bought: true, credits: cr.credits, price: cr.price, units: cr.units, message: "Bought. The units are in your stash." });
    if (cr.code !== "spoils_lot") return reply(cr.code === "not_found" ? 404 : cr.code === "market_paused" ? 503 : 409, { error: cr.code, message: MESSAGES[cr.code] });
    const r = await reserveResourceLot(db, who.userId, parsed.data.listingId);
    if (!r.ok) return reply(r.code === "not_found" ? 404 : r.code === "market_paused" ? 503 : 409, { error: r.code, message: MESSAGES[r.code] });
    return reply(200, { intent: r.intent, resumed: r.resumed });
  } catch (e) {
    return payErrorResponse(e);
  }
}
