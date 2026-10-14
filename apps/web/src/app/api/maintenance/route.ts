import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { maintenanceDto, readMaintenanceWindow } from "@/lib/maintenance/window";

export const dynamic = "force-dynamic";

/**
 * Maintenance window of a breaking release (HW §15; deploy/scripts/maintenance.sh): `{ phase, at?,
 * bannerFrom?, lobbyCloseAt?, serverTime }` for the banner on /play and in the iDos shell
 * (components/maintenance-banner.tsx). Public and the same for every viewer: cached 15 s.
 */
export async function GET() {
  try {
    return json(maintenanceDto(await readMaintenanceWindow(db), Date.now()), { cache: "public, s-maxage=15, stale-while-revalidate=15" });
  } catch (e) {
    console.error("[maintenance] failed", e);
    return json({ phase: "none", serverTime: Date.now() }, { status: 500 });
  }
}
