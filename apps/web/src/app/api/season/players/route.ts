import { db } from "@/db/client";
import { apiError, caller, json } from "@/lib/lobby/route-helpers";
import { playersSeasonBoard } from "@/lib/season/players";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/players?scope=all|guild → PlayersSeasonDto (GS §6.2, WP-15): the players' season board — counted
 * season points, top 100, the caller's own place (`My guild` — their guild's members only). Staff and guests are
 * never ranked. The list is memoized per process (lib/season/players.ts); the answer holds the caller's place, so
 * it is never cached on the way.
 */
export async function GET(req: Request) {
  const scope = new URL(req.url).searchParams.get("scope") === "guild" ? "guild" : "all";
  try {
    const c = await caller();
    const me = c.kind === "user" ? c.userId : null;
    return json(await playersSeasonBoard(db, { me, guest: c.kind === "guest", scope, now: worldNow() }), { cache: "no-store" });
  } catch (e) {
    console.error("[season/players] failed", e);
    return apiError(500, "internal");
  }
}
