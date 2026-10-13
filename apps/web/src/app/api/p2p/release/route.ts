import { z } from "zod";
import { db } from "@/db/client";
import { readJson } from "@/lib/lobby/route-helpers";
import { releaseP2pReservation } from "@/lib/p2p/market";
import { payCaller, reply } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ listingId: z.string().uuid() });

/**
 * POST /api/p2p/release { listingId } → { released }: the buyer gave up before signing (wallet
 * rejected, closed the dialog). Cancels the unsigned intent and frees the lot for other buyers.
 */
export async function POST(req: Request) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body", message: "Pick a lot." });
  return reply(200, { released: await releaseP2pReservation(db, who.userId, parsed.data.listingId) });
}
