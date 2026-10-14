import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { chatRetention } from "@/lib/chat/retention";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Hourly chat retention (docs/HEX_WORLD.md §11.1, lib/chat/retention.ts): Global, Party and the feed by age,
 * a guild's newest lines kept, lines deleted by officers kept for the admins their time; waiting feed lines
 * flushed. Bearer CRON_SECRET; deploy/cron/schedule.json and apps/web/vercel.json (timeout 60 s).
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json(await chatRetention(db));
  } catch (err) {
    console.error("[cron/chat-retention] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
