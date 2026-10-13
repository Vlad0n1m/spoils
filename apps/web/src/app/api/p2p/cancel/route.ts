import { z } from "zod";
import { db } from "@/db/client";
import { readJson } from "@/lib/lobby/route-helpers";
import { cancelP2pListing, type P2pCancelErr } from "@/lib/p2p/market";
import { payCaller, reply } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ listingId: z.string().uuid() });

const MESSAGES: Record<P2pCancelErr, string> = {
  not_found: "That lot does not exist.",
  not_yours: "That's not your lot.",
  gone: "That lot is already closed.",
  reserved: "A buyer is paying for it right now. Try again in a few minutes.",
};

/** POST /api/p2p/cancel { listingId } → { ok }: the seller withdraws a lot; the item goes back to the stash. */
export async function POST(req: Request) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body", message: "Pick a lot." });
  const r = await cancelP2pListing(db, who.userId, parsed.data.listingId);
  if (!r.ok) return reply(r.code === "not_found" ? 404 : r.code === "not_yours" ? 403 : 409, { error: r.code, message: MESSAGES[r.code] });
  return reply(200, { ok: true });
}
