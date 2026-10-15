import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { runSeasonFinal } from "@/lib/season/final";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Season end (GS §1, §7.4–§7.5, WP-16; hourly): for every season whose end + 24 h has passed — the draft results
 * (season_results), the Provisional once T+5 d is due and the review's checklist is complete, and after the Final the
 * payouts' automatic holds re-read and the returns (an NFT without a wallet after 30 days, a held share after the
 * unclaimed window). The Final itself is Vlad's (POST /api/admin/season/finalize). Idempotent.
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json({ ok: true, seasons: await runSeasonFinal(db, new Date()) });
  } catch (err) {
    console.error("[cron/season-final] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
