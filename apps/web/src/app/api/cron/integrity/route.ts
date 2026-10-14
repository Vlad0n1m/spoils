import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { runIntegrity } from "@/lib/integrity/run";
import { spoilsPayConfig } from "@/lib/spoils-pay/config";
import { createRootRpc } from "@/lib/spoils-pay/rpc";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Nightly integrity run (GS §8.3, lib/integrity/run.ts): session marks retention, a batch of wallet
 * funding roots (mainnet RPC of the payment rails), the account graph, the detectors A-1…A-15, the flags
 * (idempotent) and the replay pins. Never sanctions anyone. Answers 200 with the summary (ok:false when a
 * step failed — the others ran). Bearer CRON_SECRET; scheduled at 03:00 UTC in deploy/cron/schedule.json
 * and apps/web/vercel.json (timeout 120 s).
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const r = await runIntegrity(db, { rpc: createRootRpc(spoilsPayConfig().rpcUrl) });
    return NextResponse.json(r);
  } catch (err) {
    console.error("[cron/integrity] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
