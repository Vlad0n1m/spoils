import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { returnDeadOrders } from "@/lib/guild/cosmetics";
import { officerCapSweep, runDuePending, topPlacesSweep } from "@/lib/guild/members";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Every 5 minutes (WP-12, GS M-5, M-6, the top-10 delay after T−21, §4.2):
 * - the delayed guild actions that fell due — a big kick or a top-10 kick after 24 h, a leader transfer after
 *   24 h, a disband after 72 h — run even when nobody opens the guild. Each runs at its own run_at (history
 *   span, leave pause and the M-6 lock read that moment), re-checked under the users' and the guild's locks;
 * - the board's top-10 places go on record (guild_top10_marks: M-6 "ever in the top 10"; the guild tab's poll
 *   reads them instead of the board);
 * - guilds over their base level's officer cap (from before the cap) step their newest officers down;
 * - design and print orders whose payment died close; a print's BP go back to the base store (GS §4.6).
 * Idempotent. Answers { ok, pending, top10, officers, orders } (how many of each).
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const now = worldNow();
    const pending = await runDuePending(db, now);
    const top10 = await topPlacesSweep(db, now);
    const officers = await officerCapSweep(db, now);
    const orders = await returnDeadOrders(db, now);
    return NextResponse.json({ ok: true, pending, top10, officers, orders });
  } catch (err) {
    console.error("[cron/guild-pending] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
