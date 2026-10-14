import { db } from "@/db/client";
import { caller, json, registeredOnly } from "@/lib/lobby/route-helpers";
import { seasonMe } from "@/lib/season/season";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/me → SeasonMeDto: the caller's season pass, their guild's season points (total,
 * this week against the weekly cap, rank) and each member's contribution. Registered players only.
 */
export async function GET() {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  return json(await seasonMe(db, c.userId, worldNow(), undefined, { memo: true }));
}
