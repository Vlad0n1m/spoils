/**
 * HW §5.5 «Крах хоста»: whether a player's last session ended in a host crash — its newest entry voided with
 * its tile room (void-orphans of the restarted host, or the stale-heartbeat void). The gear of the entry is
 * already back in the stash (the void released it); the player hears SERVER_RESTARTED_LABEL: the lobby from
 * GET /api/me/world (`restarted`), a rejoin attempt from POST /api/world/join (`not_on_map` with that text).
 */
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../inventory/db";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** The crash void of `userId`'s newest session, or null (its newest entry is not a voided entry of a voided tile room). */
export async function serverRestartOf(db: Q, userId: string): Promise<{ at: number; tileKey: string | null } | null> {
  const r = await db.execute<{ status: string; tile_key: string | null; settled_at: Date | string | null; created_at: Date | string; kind: string | null; raid_status: string | null }>(sql`
    select e.status, e.tile_key, e.settled_at, e.created_at, r.kind, r.status as raid_status
    from raid_entries e left join raids r on r.match_id = e.match_id
    where e.user_id = ${userId}
    order by e.created_at desc limit 1`);
  const x = r.rows[0];
  if (!x || x.status !== "voided" || x.kind !== "tile" || x.raid_status !== "voided") return null;
  return { at: new Date(x.settled_at ?? x.created_at).getTime(), tileKey: x.tile_key };
}
