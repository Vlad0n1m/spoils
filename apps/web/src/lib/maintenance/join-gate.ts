/**
 * POST /api/world/join behind the maintenance gate (lib/maintenance/window.ts gateWorldJoin) for the
 * Steppe flow, so the lobby closes for a breaking release on Steppe (HEX_WORLD_PLAN §3 phase A, WP-17
 * web). The hex world's hexJoin (lib/lobby/join.ts) closes it itself on the same phases (lib/world/flags.ts
 * reads this module's parser): 503 `maintenance` from lobbyCloseAt until `cancel`, rejoins and admins
 * pass. Admin = lobbyAdmin (./admin.ts: findAdmin with the session's epoch — the same check as hexJoin's).
 */
import type { LoadoutEntry } from "@extract/shared";
import type { Db } from "../inventory/db";
import { worldJoin } from "../lobby/join";
import type { Caller } from "../lobby/route-helpers";
import { worldNow } from "../world/clock";
import { lobbyAdmin } from "./admin";
import { gateWorldJoin, readMaintenanceWindow } from "./window";

export async function worldJoinUnlessMaintenance(
  db: Db,
  c: Caller,
  entries: LoadoutEntry[] | undefined,
  opts: { dropId?: string; rejoinOnly?: boolean },
) {
  const now = Date.now();
  return gateWorldJoin({
    window: await readMaintenanceWindow(db, now),
    now,
    serverTime: worldNow(),
    rejoinOnly: opts.rejoinOnly === true,
    isAdmin: () => lobbyAdmin(db, c),
    join: (rejoinOnly) => worldJoin(db, c, entries, undefined, { dropId: opts.dropId, rejoinOnly }),
  });
}
