import { sql } from "drizzle-orm";
import { countAndSample, type CheckDef } from "./check";

/**
 * WP-11 (GS §8.10, §8.7): the season journal and its caches.
 * - season_user_weeks: Σ rows of (season, account, week) = counted — the P-11 counter never drifts from the
 *   journal (the earning account: orig_user_id when a merge re-pointed the row). Sample `season:user:week`.
 * - season_compensations: a compensating row voids a row of the same season, account and source, never more
 *   than that row had (Σ voids of a row ≥ −its points), and an original row is never negative. Sample `id`.
 * - season_claims_roster: at most one claim per account (the key) and every claim is a row of the T−21 roster
 *   of its guild — the score after T−21 counts by season_rosters only. Sample `season:user`.
 * - season_guild_weeks_closed: the cache of a closed week equals the journal's S of the week over the rows it
 *   was closed with (points + bonus ≤ Σ the guild's rows of that week that are not held; a later leave before
 *   the lock only lowers the journal's S over holders, never raises it above the cache's rows). Sample
 *   `season:guild:week`.
 */
export const seasonUserWeeksCheck: CheckDef = {
  key: "season_user_weeks",
  title: "Очки сезона: сумма строк аккаунта за неделю = season_user_weeks.counted (P-11)",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      with j as (
        select season_id, coalesce(orig_user_id, user_id) as user_id, week, sum(points)::bigint as s
        from season_points group by 1, 2, 3
      )
      select coalesce(j.season_id, w.season_id) || ':' || coalesce(j.user_id, w.user_id)::text || ':' || coalesce(j.week, w.week)::text as id
      from j full join season_user_weeks w on w.season_id = j.season_id and w.user_id = j.user_id and w.week = j.week
      where coalesce(j.s, 0) <> coalesce(w.counted, 0)`,
    ),
};

export const seasonCompensationsCheck: CheckDef = {
  key: "season_compensations",
  title: "Компенсирующие строки: та же строка-оригинал (сезон, аккаунт, источник), не больше её очков",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      select c.id::text as id from season_points c left join season_points o on o.id = c.voids_id
      where c.voids_id is not null and (o.id is null or o.voids_id is not null or o.season_id <> c.season_id
        or coalesce(o.orig_user_id, o.user_id) <> coalesce(c.orig_user_id, c.user_id) or o.source <> c.source)
      union
      select o.id::text from season_points o
      where o.voids_id is null and (o.points < 0
        or o.points + coalesce((select sum(c.points) from season_points c where c.voids_id = o.id), 0) < 0)`,
    ),
};

export const seasonClaimsCheck: CheckDef = {
  key: "season_claims_roster",
  title: "Право на приз: одна заявка на аккаунт, и только из состава T−21 своей гильдии",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      select c.season_id || ':' || c.user_id::text as id from season_claims c
      left join season_rosters r on r.season_id = c.season_id and r.user_id = c.user_id and r.guild_id = c.guild_id
      where r.user_id is null`,
    ),
};

export const seasonGuildWeeksCheck: CheckDef = {
  key: "season_guild_weeks_closed",
  title: "Кэш закрытой недели гильдии не больше журнала (S недели)",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      with held as (select distinct on (point_id) point_id, kind from season_point_marks order by point_id, at desc, id desc),
      j as (
        select p.season_id, p.guild_id, p.week, sum(p.points)::bigint as s from season_points p
        left join held on held.point_id = p.id
        where p.guild_id is not null and coalesce(held.kind, 'release') <> 'hold' group by 1, 2, 3
      )
      select w.season_id || ':' || w.guild_id::text || ':' || w.week::text as id
      from season_guild_weeks w left join j on j.season_id = w.season_id and j.guild_id = w.guild_id and j.week = w.week
      where w.closed and w.points + w.bonus > greatest(coalesce(j.s, 0), 0)`,
    ),
};

export const SEASON_CHECKS: readonly CheckDef[] = [seasonUserWeeksCheck, seasonCompensationsCheck, seasonClaimsCheck, seasonGuildWeeksCheck];
