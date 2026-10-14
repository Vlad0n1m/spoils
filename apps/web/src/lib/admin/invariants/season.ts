import { sql } from "drizzle-orm";
import { SEASON_RULES } from "@extract/shared";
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
 *   was closed with (points + bonus ≤ Σ the guild's rows of that week that were not held, as the journal stood when
 *   the cache was written — rows and marks up to updated_at: a void or hold of the review after the close never
 *   trips it; a compensation goes with its row's mark; a later leave before the lock only lowers the journal's S
 *   over holders, never raises it above the cache's rows). Sample `season:guild:week`.
 * - season_scored_items: every item with scored_at (GS P-2) is in exactly one extract row — the row of the entry
 *   that created it (its first item_events ref, else found_entry_id), not voided away as a duplicate. Sample `id`.
 * - season_roster_score: after T−21 the guild score counts by season_rosters only — the cache of a guild week
 *   closed (written) after the season's roster lock equals Σ the rows of that guild week by its roster members (the
 *   row's holder key coalesce(lock_user_id, user_id): a merge after the lock keeps the roster's account), as the
 *   journal stood when the cache was written (rows and marks up to updated_at: a later void or hold never trips it).
 *   Sample `season:guild:week`.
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
      with w as (
        select season_id, guild_id, week, points + bonus as cached, updated_at from season_guild_weeks where closed
      ),
      j as (
        select w.season_id, w.guild_id, w.week, coalesce(sum(p.points), 0)::bigint as s
        from w
        left join season_points p on p.season_id = w.season_id and p.guild_id = w.guild_id and p.week = w.week and p.at <= w.updated_at
          and coalesce((select m.kind from season_point_marks m where m.point_id = coalesce(p.voids_id, p.id) and m.at <= w.updated_at
            order by m.at desc, m.id desc limit 1), 'release') <> 'hold'
        group by 1, 2, 3
      )
      select w.season_id || ':' || w.guild_id::text || ':' || w.week::text as id
      from w join j on j.season_id = w.season_id and j.guild_id = w.guild_id and j.week = w.week
      where w.cached > greatest(j.s, 0)`,
    ),
};

export const seasonScoredItemsCheck: CheckDef = {
  key: "season_scored_items",
  title: "Предмет с scored_at — ровно в одной строке extract (своей сессии, P-2)",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      with i as (
        select it.id, coalesce((select e.ref_id from item_events e where e.item_id = it.id order by e.id limit 1), it.found_entry_id::text) as entry
        from items it where it.scored_at is not null
      )
      select i.id::text as id from i
      where (select count(*) from season_points p where p.source = 'extract' and p.voids_id is null
        and (p.ref_id = i.entry or p.ref_id = lower(i.entry))) <> 1`,
    ),
};

export const seasonRosterScoreCheck: CheckDef = {
  key: "season_roster_score",
  title: "После T−21 счёт гильдии — только по season_rosters (кэш закрытой недели = строки состава)",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      with w as (
        select w.season_id, w.guild_id, w.week, w.points + w.bonus as cached, w.updated_at
        from season_guild_weeks w join seasons s on s.id = w.season_id
        where w.closed and s.status <> 'preseason'
          and w.updated_at >= coalesce(s.roster_lock_at, s.ends_at - make_interval(days => ${SEASON_RULES.ROSTER_LOCK_DAYS}))
          and exists (select 1 from season_rosters r where r.season_id = w.season_id)
      ),
      j as (
        select w.season_id, w.guild_id, w.week, coalesce(sum(p.points), 0)::bigint as s
        from w
        left join season_points p on p.season_id = w.season_id and p.guild_id = w.guild_id and p.week = w.week and p.at <= w.updated_at
          and exists (select 1 from season_rosters r where r.season_id = p.season_id and r.guild_id = p.guild_id and r.user_id = coalesce(p.lock_user_id, p.user_id))
          and coalesce((select m.kind from season_point_marks m where m.point_id = coalesce(p.voids_id, p.id) and m.at <= w.updated_at
            order by m.at desc, m.id desc limit 1), 'release') <> 'hold'
        group by 1, 2, 3
      )
      select w.season_id || ':' || w.guild_id::text || ':' || w.week::text as id
      from w join j on j.season_id = w.season_id and j.guild_id = w.guild_id and j.week = w.week
      where w.cached <> greatest(j.s, 0)`,
    ),
};

export const SEASON_CHECKS: readonly CheckDef[] = [
  seasonUserWeeksCheck,
  seasonCompensationsCheck,
  seasonClaimsCheck,
  seasonGuildWeeksCheck,
  seasonScoredItemsCheck,
  seasonRosterScoreCheck,
];
