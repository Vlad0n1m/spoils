/**
 * Who passes a lobby closed by the maintenance window (HW §15 step 5, HEX_WORLD_PLAN §5 p. 112: the smoke test of the
 * new build before `maintenance.sh cancel`). One check for both lobby gates — Steppe (join-gate.ts
 * worldJoinUnlessMaintenance) and the hex world (lib/lobby/join.ts hexJoin): lib/admin/guard.ts findAdmin with the
 * session's own epoch, so the same rule as /admin — users.role 'admin', no live ban, and a session not older than
 * users.session_epoch («Log out everywhere», an admin reset). Without the epoch every admin who ever bumped it would be
 * refused here while /admin let them in.
 */
import type { Db } from "../inventory/db";
import { findAdmin } from "../admin/guard";
import type { Caller } from "../lobby/route-helpers";

export async function lobbyAdmin(db: Pick<Db, "execute">, c: Caller): Promise<boolean> {
  if (c.kind !== "user") return false;
  return (await findAdmin(db, { userId: c.userId, guest: false, epoch: c.epoch ?? 0 })) !== null;
}
