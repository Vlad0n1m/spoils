import { z } from "zod";
import { db } from "@/db/client";
import { readJson } from "@/lib/lobby/route-helpers";
import { reserveP2pListing, type P2pBuyErr } from "@/lib/p2p/market";
import { payCaller, payErrorResponse, reply } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ listingId: z.string().uuid() });

const MESSAGES: Record<P2pBuyErr, string> = {
  not_found: "That lot does not exist.",
  gone: "Someone else bought it first (or the seller withdrew it).",
  expired: "That lot has expired.",
  own_listing: "That's your own lot.",
  reserved: "Another player is paying for it right now. Try again in a few minutes.",
  no_wallet: "Link a Solana wallet first: you pay the seller from it.",
  seller_no_wallet: "The seller has no wallet linked right now, so this lot cannot be paid.",
  same_wallet: "You cannot buy from your own wallet.",
  market_paused: "The market is paused for a moment. Nothing was charged; try again later.",
};

/**
 * POST /api/p2p/buy { listingId } → { intent, resumed }: reserves the lot for the caller and returns
 * the payment intent (95 % to the seller's wallet, 5 % fee 50/50 owner / pool). Pay it with the linked
 * wallet (/api/spoils/pay/<id>/prepare → confirm); the item moves on the verified payment. Not payable
 * from the iDos balance (409 idos_unsupported there).
 */
export async function POST(req: Request) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body", message: "Pick a lot." });
  try {
    const r = await reserveP2pListing(db, who.userId, parsed.data.listingId);
    if (!r.ok) return reply(r.code === "not_found" ? 404 : r.code === "market_paused" ? 503 : 409, { error: r.code, message: MESSAGES[r.code] });
    return reply(200, { intent: r.intent, resumed: r.resumed });
  } catch (e) {
    return payErrorResponse(e);
  }
}
