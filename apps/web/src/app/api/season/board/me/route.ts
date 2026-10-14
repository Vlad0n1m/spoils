import { db } from "@/db/client";
import { caller, json, registeredOnly } from "@/lib/lobby/route-helpers";
import { boardMe } from "@/lib/season/views";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/board/me → BoardMeDto (GS §6.3, §6.8, WP-11): the caller's weekly account limit (P-11), their
 * guild's board row, their prize contribution and share (if the season ended now), the prize checklist
 * (prizeEligible) and their latest journal rows with the zero reasons. Registered players only; no-store.
 */
export async function GET() {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  return json(await boardMe(db, c.userId, worldNow()));
}
