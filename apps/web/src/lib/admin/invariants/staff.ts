import { sql } from "drizzle-orm";
import { PRESEASON_ID } from "../../season/config";
import { countAndSample, type CheckDef } from "./check";

/**
 * WP-13 (GS §5.8, A-13 staff_link): staff — users.role 'admin', analytics_exclude — and the accounts
 * directly linked to them earn no season points and hold no prize. WP-11 writes their rows with 0 (`staff`);
 * this check lists every positive season point row of such an account outside the preseason seasons
 * (`seasons.status = 'preseason'`, no prizes). Sample: `user:season`.
 */
export const staffCheck: CheckDef = {
  key: "staff_points",
  title: "Персонал и его связанные аккаунты без очков сезона",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      with staff as (
        select id from users where role = 'admin' union select actor_id from analytics_exclude
      ), near as (
        select id from staff
        union select case when l.user_lo in (select id from staff) then l.user_hi else l.user_lo end
        from account_links l where l.linked and (l.user_lo in (select id from staff) or l.user_hi in (select id from staff))
      )
      select distinct p.user_id::text || ':' || p.season_id as id
      from season_points p join near n on n.id = p.user_id
      where p.points > 0 and p.voids_id is null
        and p.season_id <> ${PRESEASON_ID} and p.season_id not in (select id from seasons where status = 'preseason')`,
    ),
};
