/**
 * GS P-11 counters (season_user_weeks, WP-11): one row per account and season week, Σ the account's rows of the
 * week (compensations included) = counted — the nightly invariant season_user_weeks checks it.
 */
import { sql } from "drizzle-orm";
import type { Tx } from "../inventory/db";

/**
 * A season_user_weeks row, created from the journal when missing (rows written before it existed — before
 * migration 037, or by an older web during a deploy — count in it from the start). Never overwrites a row.
 */
export async function ensureUserWeek(tx: Pick<Tx, "execute">, seasonId: string, userId: string, week: string): Promise<void> {
  await tx.execute(sql`
    insert into season_user_weeks (season_id, user_id, week, counted, raw)
    select ${seasonId}, ${userId}::uuid, ${week}::date, coalesce(sum(points), 0)::int, coalesce(sum(raw_points), 0)::int
    from season_points where season_id = ${seasonId} and coalesce(orig_user_id, user_id) = ${userId}::uuid and week = ${week}::date
    on conflict do nothing`);
}

