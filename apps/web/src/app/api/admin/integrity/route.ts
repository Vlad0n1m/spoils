import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { integrityOverview } from "@/lib/integrity/admin";
import { isIntegrityWriter } from "@/lib/integrity/audit";

export const dynamic = "force-dynamic";

/** GET /api/admin/integrity: open flags by rule, links, sanctions, appeals, wallet roots, marks, replay disk. Admins only. */
export async function GET() {
  return adminRoute(async (admin) => adminJson({ ...(await integrityOverview(db)), writer: isIntegrityWriter(admin) }));
}
