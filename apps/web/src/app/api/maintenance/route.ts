import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { maintenanceDto, readMaintenanceWindow } from "@/lib/maintenance/window";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * Maintenance window of a breaking release (HW §15; deploy/scripts/maintenance.sh): `{ phase, at?,
 * bannerFrom?, lobbyCloseAt?, serverTime }` for the banner on /play and in the iDos shell
 * (components/maintenance-banner.tsx). Public and the same for every viewer: cached 15 s. The phase and
 * `serverTime` are on the world clock (worldNow(), the wall clock in production), like the lobby gates and the
 * hex world, so a dev clock offset moves the banner with them.
 */
export async function GET() {
  try {
    return json(maintenanceDto(await readMaintenanceWindow(db), worldNow()), { cache: "public, s-maxage=15, stale-while-revalidate=15" });
  } catch (e) {
    console.error("[maintenance] failed", e);
    return json({ phase: "none", serverTime: worldNow() }, { status: 500 });
  }
}
