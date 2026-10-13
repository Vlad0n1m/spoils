import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminOverview, parseInternal, parsePeriod } from "@/lib/admin/players";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/** GET /api/admin/overview?days=7|30|90&internal=1: the /admin «Обзор» as JSON (AdminOverview). 404 unless admin. */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const q = new URL(req.url).searchParams;
    return adminJson(await adminOverview(db, { days: parsePeriod(q.get("days"), 30), includeInternal: parseInternal(q.get("internal")) }));
  });
}
