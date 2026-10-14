import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { samplePrice } from "@/lib/spoils-pay/price-guard";

export const dynamic = "force-dynamic";
export const maxDuration = 15;

/**
 * Once a minute (loot v2, HW §10.14): one SPOILS price sample (the DBC pool, Jupiter as the fallback) for the intent price guard
 * (lib/spoils-pay/price-guard.ts). Without samples no USD-priced intent is made, so this cron must run
 * from the deploy on (docs/OPERATIONS.md).
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const s = await samplePrice(db);
    return NextResponse.json({ ok: true, sampled: s !== null, ...(s ? { usd: s.usd, source: s.source } : {}) });
  } catch (err) {
    console.error("[cron/spoils-price] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
