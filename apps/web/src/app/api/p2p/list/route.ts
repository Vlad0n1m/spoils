import { z } from "zod";
import { db } from "@/db/client";
import { sellUnlockLevel } from "@/lib/economy/config";
import { readJson } from "@/lib/lobby/route-helpers";
import { createP2pListing, type P2pListErr } from "@/lib/p2p/market";
import { payCaller, reply } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ itemId: z.string().uuid(), price: z.number().int().positive(), currency: z.enum(["cr", "spoils"]).default("spoils") });

const MESSAGES: Record<P2pListErr, string> = {
  bad_price: "Set a whole price: CR or SPOILS.",
  no_user: "Sign in again.",
  no_wallet: "Link a Solana wallet first: buyers pay you straight to it.",
  level_locked: "Selling unlocks at a higher level.",
  too_many_listings: "You have too many lots up. Cancel one first.",
  not_found: "That item is not in your stash.",
  not_in_stash: "That item is not in your stash (equipped, in a raid or already up for sale).",
  bound: "Bound items cannot be sold.",
  trade_locked: "That item is trade-locked: extract with it a few more times first.",
  broken: "Broken items cannot be sold.",
  worn_down: "Too worn to sell.",
  not_tradable: "Only weapons, armor and backpacks can be sold.",
  market_paused: "The market is paused for a moment. Try again later.",
};

/**
 * POST /api/p2p/list { itemId, price, currency? } → { listingId, expiresAt }: puts a stash item up for a whole price in CR
 * (`currency: "cr"`, up to MARKET.CR_PRICE_MAX; no wallet needed) or in SPOILS (the default; a linked wallet needed).
 */
export async function POST(req: Request) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_price", message: MESSAGES.bad_price });
  const r = await createP2pListing(db, who.userId, parsed.data.itemId, parsed.data.price, { sellUnlockLevel: sellUnlockLevel(), currency: parsed.data.currency });
  if (!r.ok) return reply(r.code === "not_found" ? 404 : r.code === "market_paused" ? 503 : 409, { error: r.code, message: MESSAGES[r.code] });
  return reply(200, { listingId: r.listingId, expiresAt: r.expiresAt });
}
