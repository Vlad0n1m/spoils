import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { recruitTermSweep, runDuePending } from "@/lib/guild/members";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Daily at 00:15 UTC (BASE.RECRUIT_CRON_UTC; WP-12, GS M-2): recruits who sat BASE.RECRUIT_TERM_DAYS without a
 * main seat leave as kicked ("Recruit term ended": their points and prize right stay), then every due delayed
 * guild action (a big kick, a top-10 kick or leader transfer, a disband after 72 h) that neither a guild read nor the
 * guild-pending cron (every 5 minutes) ran yet.
 * Idempotent: each runs under the guild lock and re-checks its state.
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const now = worldNow();
    const recruits = await recruitTermSweep(db, now);
    const pending = await runDuePending(db, now);
    return NextResponse.json({ ok: true, recruits, pending });
  } catch (err) {
    console.error("[cron/guild-recruit-term] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
