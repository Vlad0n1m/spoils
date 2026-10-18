import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { resourceScore } from "@/lib/season/resource-score";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Resource points (GS P-4, §10; WP-10): every 5 min — the donation points of units whose event became DONE (or VOID)
 * after the donation and were not written at its DONE (lib/season/resource-score.ts). Idempotent per (donation, event).
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json({ ok: true, ...(await resourceScore(db, worldNow())) });
  } catch (err) {
    console.error("[cron/resource-score] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
