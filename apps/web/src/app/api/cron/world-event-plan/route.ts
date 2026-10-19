import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { worldNow } from "@/lib/world/clock";
import { planWorldEvents } from "@/lib/world/event-planner";
import { worldMinute } from "@/lib/world/servers";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

/**
 * The world minute (HW §4, §5, §9.2): W's upkeep of every world server — fill sample, rush raise, new /
 * draining servers, expired seat claims (lib/world/servers.ts worldMinute) — then the event planner
 * (WP-10, lib/world/event-planner.ts: plans written this minute). Every minute (OPEN_LEVEL.RUSH_SAMPLE_EVERY_MS),
 * timeout 20 s.
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const now = worldNow();
    const world = await worldMinute(db, now);
    const plans = await planWorldEvents(db, now);
    return NextResponse.json({ ok: true, world, plans: plans.length });
  } catch (err) {
    console.error("[cron/world-event-plan] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
