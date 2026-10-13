import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminFunnel, parseInternal, parsePeriod } from "@/lib/admin/players";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/** GET /api/admin/funnel?days=7|30|90&internal=1: /admin/funnel as JSON (AdminFunnel). 404 unless admin. */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const q = new URL(req.url).searchParams;
    return adminJson(await adminFunnel(db, { days: parsePeriod(q.get("days"), 30), includeInternal: parseInternal(q.get("internal")) }));
  });
}
