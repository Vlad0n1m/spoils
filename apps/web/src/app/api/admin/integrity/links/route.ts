import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { crowdedFunders, listLinks } from "@/lib/integrity/admin";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/integrity/links?user=<id>&all=1 — direct pairs of one account (or the strongest linked
 * pairs), with their evidence; and funders shared by too many accounts to be one person (whitelist
 * candidates). Admins only.
 */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const q = new URL(req.url).searchParams;
    return adminJson({
      links: await listLinks(db, { userId: q.get("user"), linkedOnly: q.get("all") !== "1" }),
      crowdedFunders: await crowdedFunders(db),
    });
  });
}
