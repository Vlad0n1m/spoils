import { db } from "@/db/client";
import { caller, json, registeredOnly } from "@/lib/lobby/route-helpers";
import { myPrizes } from "@/lib/season/my-prizes";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/prizes → { prizes: MyPrizeDto[] } (GS §7.5, WP-16; lib/season/my-prizes.ts): the signed-in account's
 * season prizes in every ended season with a Provisional or a Final — what it won, where each prize stands, what it
 * waits for (link a wallet, choose a payout address) and until when, the payout transaction once sent. Never a wallet
 * or a destination. Registered users only.
 */
export async function GET() {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  return json({ prizes: await myPrizes(db, c.userId) });
}
