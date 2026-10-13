import { sql, type SQL } from "drizzle-orm";

/**
 * Player metrics in /admin leave out our own traffic (Vlad 13.10): admin accounts (users.role) and
 * every actor id listed in analytics_exclude (QA accounts, QA guest ids; migration 026). An actor is
 * a users.id or a guest session id, as raid_entries / raid_exits store it.
 */

/** SQL predicate: the actor id in `col` counts in player metrics. `col` is a uuid expression. */
export function countedActor(col: SQL): SQL {
  return sql`(not exists (select 1 from analytics_exclude ae_x where ae_x.actor_id = ${col})
    and not exists (select 1 from users ae_u where ae_u.id = ${col} and ae_u.role is not null))`;
}

/** The same predicate, or `true` when the page's "include our own traffic" switch is on. */
export function countedActorUnless(includeInternal: boolean, col: SQL): SQL {
  return includeInternal ? sql`true` : countedActor(col);
}
