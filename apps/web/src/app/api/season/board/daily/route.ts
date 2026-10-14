import { NextResponse } from "next/server";
import { SEASON_RULES } from "@extract/shared";
import { db } from "@/db/client";
import { dailyStandings } from "@/lib/season/views";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GET /api/season/board/daily?day=YYYY-MM-DD → DailyStandingsDto (GS §6.6 «Daily standings», WP-11): the board's
 * snapshot of that day (season_board_daily, written at 00:10 UTC by cron season-week-close) — the season place and
 * score, the week's W and place — and the days that have one; without `day`, the latest. Public; a written snapshot
 * never changes, so it is cached like the board (`s-maxage`).
 */
export async function GET(req: Request) {
  const raw = new URL(req.url).searchParams.get("day");
  const day = raw && DAY_RE.test(raw) ? raw : null;
  try {
    const dto = await dailyStandings(db, worldNow(), day);
    const age = Math.round(SEASON_RULES.BOARD.API_MEMO_MS / 1000);
    return NextResponse.json(dto, { headers: { "Cache-Control": `public, s-maxage=${age}, stale-while-revalidate=${age}` } });
  } catch (err) {
    console.error("[season/board/daily] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
