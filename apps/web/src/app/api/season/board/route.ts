import { NextResponse } from "next/server";
import { SEASON_RULES } from "@extract/shared";
import { db } from "@/db/client";
import { publicBoard } from "@/lib/season/views";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/board?scope=season|week&week=current|prev → BoardDto (GS §6.8, WP-11): the guild board v1 —
 * unique places (P-15), the season score (best weeks, P-14) or the week's W (P-13), what counted by source and
 * what did not (zero reasons, the knee, compensations, members who left). Public, memo 30 s, `s-maxage`.
 */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const scope = u.searchParams.get("scope") === "week" ? "week" : "season";
  const week = u.searchParams.get("week") === "prev" ? "prev" : "current";
  try {
    const dto = await publicBoard(db, { scope, week, now: worldNow() });
    const age = Math.round(SEASON_RULES.BOARD.API_MEMO_MS / 1000);
    return NextResponse.json(dto, { headers: { "Cache-Control": `public, s-maxage=${age}, stale-while-revalidate=${age}` } });
  } catch (err) {
    console.error("[season/board] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
