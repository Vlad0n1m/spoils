import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { runReplayRetention } from "@/lib/integrity/replay-pins";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Admin replay retention (HEX_WORLD.md §13, GS §8.5; lib/integrity/replay-pins.ts): drops expired pins,
 * deletes unpinned replays whose cycle started more than REPLAY.RETENTION_DAYS (60) days ago (chunk rows and,
 * with REPLAY_DIR, their files), alerts at INTEGRITY.REPLAYS.DISK_ALERT of the disk budget and from
 * DISK_PURGE deletes the oldest unpinned replays (each one an admin_audit row). Pinned replays are never
 * deleted. Bearer CRON_SECRET; scheduled daily in deploy/cron/schedule.json and apps/web/vercel.json.
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const r = await runReplayRetention(db);
    return NextResponse.json({ ok: true, ...r });
  } catch (err) {
    console.error("[cron/replays-retention] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
