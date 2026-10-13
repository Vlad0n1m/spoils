import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { adminSpoilsPay } from "@/lib/spoils-pay/admin";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/spoils-pay: the SPOILS payment rails read-only (lib/spoils-pay/admin.ts) — season
 * pool balances (on chain / owed from iDos / moved), totals by reason, refunds owed, duplicate wallet
 * payments, failed grants, the latest intents. Admins only (else 404).
 */
export async function GET() {
  return adminRoute(async () => adminJson(await adminSpoilsPay(db)));
}
