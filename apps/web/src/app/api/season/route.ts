import { db } from "@/db/client";
import { caller, json } from "@/lib/lobby/route-helpers";
import { seasonPublic } from "@/lib/season/season";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/season → SeasonPublicDto: the current season (name, end), the live prize pool (whole
 * SPOILS), the guild leaderboard (top 100, live guilds with points) and, for a signed-in player in a
 * guild, that guild's row. Public; no-store (the caller's row is personal).
 */
export async function GET() {
  const c = await caller();
  const me = c.kind === "user" ? c.userId : null;
  return json(await seasonPublic(db, me, worldNow(), undefined, { memo: true }));
}
