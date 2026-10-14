import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { payoutsView } from "@/lib/integrity/admin";
import { currentSeason } from "@/lib/season/config";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/integrity/payouts — the pool's iDos part and how much of it quest SPOILS kept out (GS §8.9),
 * Z-6 flags (payout addresses set after T−14: held), how many accounts have a payout address. The
 * manifest and the payouts themselves come with WP-16. Admins only.
 */
export async function GET() {
  return adminRoute(async () => adminJson(await payoutsView(db, currentSeason())));
}
