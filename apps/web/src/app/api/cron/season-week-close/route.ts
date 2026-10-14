import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { seasonNow } from "@/lib/season/config";
import { postSeasonTop3 } from "@/lib/season/top3-feed";
import { closeDueWeeks, snapshotBoardDaily } from "@/lib/season/week-close";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Season week close (GS §3, WP-11; daily 00:10 UTC — a week closes once its end + 24 h 10 min has passed):
 * P-11 for linked accounts and P-12 PvP cuts by compensating rows, the guild week cache, the week digest
 * (lib/season/week-close.ts). Then the day's board snapshot (season_board_daily) and, on the day's first run only,
 * the feed lines of the guilds that moved up into a prize place (`season_top3`, lib/season/top3-feed.ts).
 * Idempotent: a closed week and a written day are never written again.
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const now = new Date();
    const closed = await closeDueWeeks(db, now);
    const season = await seasonNow(db, now.getTime());
    const snapshot = await snapshotBoardDaily(db, season, now);
    const top3 = snapshot > 0 ? await postSeasonTop3(db, season, now) : [];
    return NextResponse.json({ ok: true, closed, snapshot, top3 });
  } catch (err) {
    console.error("[cron/season-week-close] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
