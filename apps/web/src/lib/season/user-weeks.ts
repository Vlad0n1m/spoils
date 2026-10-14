/**
 * GS P-11 counters (season_user_weeks, WP-11): one row per account and season week, Σ the account's rows of the
 * week (compensations included) = counted — the nightly invariant season_user_weeks checks it.
 */
import { sql } from "drizzle-orm";
import type { Tx } from "../inventory/db";

/**
 * A season_user_weeks row, created from the journal when missing (rows written before it existed — before
 * migration 037, or by an older web during a deploy — count in it from the start). Never overwrites a row.
 *
 * The account's rows are coalesce(orig_user_id, user_id) = it, read in two parts so the exit's transaction never
 * scans the whole week: its own rows (user_id, not re-pointed) through season_points_user_week_idx, and the rows a
 * merge re-pointed away from it (orig_user_id) — only for an account merged into another (users.merged_into; a
 * row's orig_user_id is only ever such an account), a one-time filter otherwise.
 */
export async function ensureUserWeek(tx: Pick<Tx, "execute">, seasonId: string, userId: string, week: string): Promise<void> {
  await tx.execute(sql`
    insert into season_user_weeks (season_id, user_id, week, counted, raw)
    select ${seasonId}, ${userId}::uuid, ${week}::date, coalesce(sum(j.points), 0)::int, coalesce(sum(j.raw_points), 0)::int
    from (
      select points, raw_points from season_points
      where season_id = ${seasonId} and user_id = ${userId}::uuid and week = ${week}::date and orig_user_id is null
      union all
      select points, raw_points from season_points
      where season_id = ${seasonId} and week = ${week}::date and orig_user_id = ${userId}::uuid
        and exists (select 1 from users x where x.id = ${userId}::uuid and x.merged_into is not null)
    ) j
    on conflict do nothing`);
}
