import { db } from "@/db/client";
import { adminGameplay } from "@/lib/admin/gameplay";
import { adminJson } from "@/lib/admin/guard";
import { parsePeriod } from "@/lib/admin/period";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/** GET /api/admin/gameplay?days=7|30|90&internal=1: /admin/gameplay as JSON (AdminGameplay). Admins only (else 404). */
export async function GET(req: Request) {
  return adminRoute(async () => adminJson(await adminGameplay(db, parsePeriod(new URL(req.url).searchParams))));
}
