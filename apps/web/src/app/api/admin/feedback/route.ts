import { db } from "@/db/client";
import { adminFeedback } from "@/lib/admin/feedback";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/feedback?internal=1: every bug report and the alpha survey (AdminFeedback). Read-only;
 * bugs are reviewed through /api/admin/testers. Admins only (else 404).
 */
export async function GET(req: Request) {
  return adminRoute(async () => adminJson(await adminFeedback(db, new URL(req.url).searchParams.get("internal") === "1")));
}
