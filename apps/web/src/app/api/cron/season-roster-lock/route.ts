import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { lockRosterIfDue } from "@/lib/season/roster-lock";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Season roster lock (GS §5.5 M-8, WP-11; hourly): from T−21 on, the score holders of every guild are written
 * once to season_rosters with one claim per account (lib/season/roster-lock.ts). Before T−21, in the preseason
 * or once written — nothing.
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json({ ok: true, ...(await lockRosterIfDue(db)) });
  } catch (err) {
    console.error("[cron/season-roster-lock] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
