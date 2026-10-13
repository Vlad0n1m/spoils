import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { parsePeriod } from "@/lib/admin/period";
import { adminFunnel } from "@/lib/admin/player-metrics";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/** GET /api/admin/funnel?days=7|30|90&internal=1: /admin/funnel as JSON (AdminFunnel). 404 unless admin. */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const p = parsePeriod(new URL(req.url).searchParams);
    return adminJson(await adminFunnel(db, { days: p.days, includeInternal: p.internal }));
  });
}
