import { db } from "@/db/client";
import { adminEconomyExtra } from "@/lib/admin/economy";
import { adminJson } from "@/lib/admin/guard";
import { adminMetrics } from "@/lib/admin/metrics";
import { parsePeriod } from "@/lib/admin/period";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/economy?days=7|30|90&internal=1: /admin/economy as JSON — `metrics` (AdminMetrics, the
 * fixed 7-day part) and `period` (AdminEconomyExtra). Admins only (else 404).
 */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const p = parsePeriod(new URL(req.url).searchParams);
    const [metrics, period] = await Promise.all([adminMetrics(db), adminEconomyExtra(db, p)]);
    return adminJson({ metrics, period });
  });
}
