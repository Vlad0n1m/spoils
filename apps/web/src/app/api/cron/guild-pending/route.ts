import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { runDuePending } from "@/lib/guild/members";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Every 5 minutes (WP-12, GS M-5, M-6, the top-10 delay after T−21): the delayed guild actions that fell
 * due — a big kick or a top-10 kick after 24 h, a leader transfer after 24 h, a disband after 72 h — run
 * even when nobody opens the guild. Each runs at its own run_at (history span, leave pause and the M-6 lock
 * read that moment), re-checked under the users' and the guild's locks. Idempotent.
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const pending = await runDuePending(db, worldNow());
    return NextResponse.json({ ok: true, pending });
  } catch (err) {
    console.error("[cron/guild-pending] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
