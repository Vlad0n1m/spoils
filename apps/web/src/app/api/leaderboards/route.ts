import { db } from "@/db/client";
import { apiError, json } from "@/lib/lobby/route-helpers";
import { isBoard, lbPeriod, leaderboard } from "@/lib/world/leaderboards";

export const dynamic = "force-dynamic";

/**
 * Public top 100 (spec §4.9, D25; HW §12.6): `?board=level|kills|npc&period=day|week|all` (defaults level,
 * week; the level board is all-time). `period=map` of the old shell is read as `day`. CDN 30 s (+60 s
 * stale). The caller's own rank is the private /api/leaderboards/me; the players' season board is
 * GET /api/season/players.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const board = q.get("board") ?? "level";
  const period = lbPeriod(q.get("period") ?? "week");
  if (!isBoard(board) || period === null) return apiError(400, "bad_query", "Unknown board or period.");
  try {
    return json(await leaderboard(db, board, period), { cache: "public, s-maxage=30, stale-while-revalidate=60" });
  } catch (e) {
    console.error("[leaderboards] failed", e);
    return apiError(500, "internal");
  }
}
