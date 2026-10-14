import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { coreEnv, isCronAuthorized } from "@/lib/env";
import { resolvePendingRoots } from "@/lib/integrity/roots";
import { spoilsPayConfig } from "@/lib/spoils-pay/config";
import { createRootRpc } from "@/lib/spoils-pay/rpc";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** No new wallet is started after this much of the run (the ones in flight finish within maxDuration). */
const BUDGET_MS = 40_000;

/**
 * Hourly wallet funding roots (GS §8.2, lib/integrity/roots.ts): the queue of linked wallets — pending
 * first, failed and due `unknown` ones after — resolved against the payment rails' RPC, a few at a time,
 * for BUDGET_MS. A run of its own, so the nightly `integrity` run (graph, detectors) never waits on the RPC;
 * a new wallet is also resolved right when it is linked. Answers 200 with { resolved, failed, left }.
 * Bearer CRON_SECRET; deploy/cron/schedule.json and apps/web/vercel.json (every hour).
 */
export async function GET(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), coreEnv().CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const r = await resolvePendingRoots(db, createRootRpc(spoilsPayConfig().rpcUrl), { deadline: Date.now() + BUDGET_MS });
    return NextResponse.json({ ok: true, ...r });
  } catch (err) {
    console.error("[cron/integrity-roots] failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
