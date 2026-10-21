import { z } from "zod";
import { db } from "@/db/client";
import { readJson } from "@/lib/lobby/route-helpers";
import { buyCrListing, reserveP2pListing, type P2pBuyErr } from "@/lib/p2p/market";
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
  cr_lot: "That lot is priced in CR.",
  spoils_lot: "That lot is priced in SPOILS.",
  no_credits: "Not enough CR. Raid and sell your loot to earn more.",
};

/**
 * POST /api/p2p/buy { listingId }:
 * - a CR lot → { bought: true, credits, message }: bought at once on the CR ledger (lib/p2p/cr.ts), the item is in
 *   the caller's stash (409 no_credits without enough CR);
 * - a SPOILS lot → { intent, resumed }: reserves the lot for the caller and returns the payment intent (95 % to the
 *   seller's wallet, the 5 % fee to the owner). Pay it with the linked wallet (/api/spoils/pay/<id>/prepare →
 *   confirm); the item moves on the verified payment. Not payable from the iDos balance (409 idos_unsupported there).
 */
export async function POST(req: Request) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body", message: "Pick a lot." });
  try {
    const cr = await buyCrListing(db, who.userId, parsed.data.listingId);
    if (cr.ok) return reply(200, { bought: true, credits: cr.credits, price: cr.price, message: "Bought. It's in your stash." });
    if (cr.code !== "spoils_lot") return reply(cr.code === "not_found" ? 404 : cr.code === "market_paused" ? 503 : 409, { error: cr.code, message: MESSAGES[cr.code] });
    const r = await reserveP2pListing(db, who.userId, parsed.data.listingId);
    if (!r.ok) return reply(r.code === "not_found" ? 404 : r.code === "market_paused" ? 503 : 409, { error: r.code, message: MESSAGES[r.code] });
    return reply(200, { intent: r.intent, resumed: r.resumed });
  } catch (e) {
    return payErrorResponse(e);
  }
}
