import { z } from "zod";
import { resourceLotRuleLabel } from "@extract/shared";
import { db } from "@/db/client";
import { sellUnlockLevel } from "@/lib/economy/config";
import { readJson } from "@/lib/lobby/route-helpers";
import { createResourceLot, type ResLotListErr } from "@/lib/p2p/resource-lots";
import { payCaller, reply } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  resource: z.string().min(1).max(24),
  units: z.number().int(),
  price: z.number().int().positive(),
  currency: z.enum(["cr", "spoils"]).default("spoils"),
});

const MESSAGES: Record<ResLotListErr, string> = {
  bad_price: "Set a whole price: CR or SPOILS.",
  bad_units: resourceLotRuleLabel(),
  bad_resource: "Pick a resource.",
  no_user: "Sign in again.",
  no_wallet: "Link a Solana wallet first: buyers pay you straight to it.",
  level_locked: "Selling unlocks at a higher level.",
  too_many_listings: "You have too many lots up. Cancel one first.",
  not_enough: "Not that many units of it in your stash.",
  market_paused: "The market is paused for a moment. Try again later.",
};

/**
 * POST /api/p2p/res/list { resource, units, price, currency? } → { listingId, expiresAt, units, bp }: puts RES_MARKET.LOT_MIN…
 * LOT_MAX units of one resource of the stash up for a whole price in CR or in SPOILS (the default) (lib/p2p/resource-lots.ts; HW §9.8). A bought unit builds
 * the buyer's base but never scores (GS P-4 p. 2).
 */
export async function POST(req: Request) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_units", message: MESSAGES.bad_units });
  const r = await createResourceLot(db, who.userId, parsed.data, { sellUnlockLevel: sellUnlockLevel() });
  if (!r.ok) return reply(r.code === "market_paused" ? 503 : r.code.startsWith("bad_") ? 400 : 409, { error: r.code, message: MESSAGES[r.code] });
  return reply(200, { listingId: r.listingId, expiresAt: r.expiresAt, units: r.units, bp: r.bp });
}
