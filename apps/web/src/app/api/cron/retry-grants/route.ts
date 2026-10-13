import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { retryGrants } from "@/lib/spoils-pay/ledger";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * SPOILS payments paid but not yet granted (a grant that threw, a deploy that added its handler, a
 * crash between the payment and the grant — season pass, guild founding, store, market): re-runs
 * their grants (lib/spoils-pay/ledger.ts retryGrants, least recently tried first). Idempotent: a
 * granted intent is never granted again, so overlapping runs or a retry after a timeout change nothing.
 * WP-1 (docs/HEX_WORLD_PLAN.md): before it only GET /api/guild retried guild foundings.
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const granted = await retryGrants(db);
    return NextResponse.json({ ok: true, granted });
  } catch (err) {
    console.error("[cron/retry-grants] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
