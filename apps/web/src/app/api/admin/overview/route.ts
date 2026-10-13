import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { parsePeriod } from "@/lib/admin/period";
import { adminOverview } from "@/lib/admin/player-metrics";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/** GET /api/admin/overview?days=7|30|90&internal=1: the /admin «Обзор» as JSON (AdminOverview). 404 unless admin. */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const p = parsePeriod(new URL(req.url).searchParams);
    return adminJson(await adminOverview(db, { days: p.days, includeInternal: p.internal }));
  });
}
