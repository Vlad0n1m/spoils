/**
 * «Verified» = holds this season's pass (season_passes, migration 030). Read helpers for guild views
 * and points, and the pass grant. No import of the payment ledger here: lib/spoils-pay/grants.ts and
 * lib/guild import this module (the purchase lives in pass.ts).
 */
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../inventory/db";
import type { GrantHandler } from "../spoils-pay/grants";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** SQL boolean: the user (an SQL expression of a users.id) holds the pass of `seasonId`. */
export function verifiedSql(userExpr: SQL, seasonId: string): SQL {
  return sql`exists (select 1 from season_passes sp where sp.user_id = ${userExpr} and sp.season_id = ${seasonId})`;
}

export async function hasPass(q: Q, userId: string, seasonId: string): Promise<boolean> {
  const r = await q.execute(sql`select 1 from season_passes where season_id = ${seasonId} and user_id = ${userId}::uuid`);
  return r.rows.length > 0;
}

export interface PassStatus {
  seasonId: string;
  has: boolean;
  since: number | null;
}

export async function passStatus(q: Q, userId: string, seasonId: string): Promise<PassStatus> {
  const r = await q.execute<{ created_at: Date | string }>(sql`
    select created_at from season_passes where season_id = ${seasonId} and user_id = ${userId}::uuid`);
  const row = r.rows[0];
  return { seasonId, has: Boolean(row), since: row ? new Date(row.created_at).getTime() : null };
}

/**
 * Grant of reason `season_pass` (lib/spoils-pay/grants.ts): the pass row, once per player and season.
 * A second paid pass intent throws (stays paid with grant_error already_has_pass: refund on record).
 */
export const grantSeasonPass: GrantHandler = async (tx, it) => {
  const r = await tx.execute(sql`
    insert into season_passes (season_id, user_id, intent_id, created_at) values (${it.seasonId}, ${it.userId}::uuid, ${it.id}::uuid, now())
    on conflict do nothing returning user_id`);
  if (r.rows.length === 0) throw new Error("already_has_pass");
  return { seasonId: it.seasonId, pass: true };
};
