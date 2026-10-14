-- Preseason sweep (WP-1, docs/GUILD_SEASON_RULES.md §1, docs/OPERATIONS.md «Предсезон»): the one-time
-- data step of the WP-1 release, kept out of migration 032 (plan §0.2: migrations only extend). Safe to
-- run any number of times, also after the hex world launch:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v season=s1 -f apps/web/scripts/preseason-sweep.sql
-- (`season` = SPOILS_SEASON_ID, `s1` unless set).
--
-- 1. Raid entries the old web admitted get their guild snapshot — the same fill as 032 (the old web
--    keeps admitting entries between `psql 032` and the deploy). Their exits get the same guild even
--    before this runs (applyExit, lib/inventory/raids.ts, by the guild tag of the stored response).
-- 2. Points the old web journaled under the Season 1 id go to the preseason `s0`: all points earned
--    before WP-1 and the few the old web writes during the deploy. The new web journals `s0` only while
--    SPOILS_PRESEASON is on and the Season 1 id only after it is off, so a Season 1 row is always
--    inserted after the newest `s0` row and a preseason one before it: only rows with an id below the
--    newest `s0` row move. Before the first `s0` row exists nothing moves (run it again a few minutes
--    after the deploy); after the hex world launch nothing moves at all. Refs keep their text (a
--    verified daily ref `<season>:<day>:<user>` stays unique; lib/season/points.ts also checks it, so
--    nobody gets that day's bonus twice).
-- 3. The week totals of both ids are recounted from the journal (season_guild_weeks is its cache).
-- Step 1 is its own transaction, committed before the point tables are locked: an exit holds its
-- entry row (applyExit, `for update`) and then writes points, so one transaction that took the table
-- lock first and an exit's entry row second could deadlock with that exit.
-- Steps 2–3 lock the two point tables against writes for the few milliseconds they take, so no exit
-- lands between the move and the recount (the web's exits wait; lock_timeout 2 s, then simply run it
-- again). How many rows still wait for the move:
--   select count(*) from season_points where season_id = :'season'
--     and id < (select max(id) from season_points where season_id = 's0');
begin;
set local lock_timeout = '2s';
update raid_entries e set guild_id = m.guild_id
from guild_members m join guilds g on g.id = m.guild_id and g.disbanded_at is null
where e.status = 'active' and not e.guest and e.guild_id is null
  and m.user_id = e.user_id and m.joined_at <= e.created_at;
commit;

begin;
set local lock_timeout = '2s';
lock table season_points, season_guild_weeks in share row exclusive mode;

update season_points set season_id = 's0'
where season_id = :'season' and :'season' <> 's0'
  and id < (select max(id) from season_points where season_id = 's0');

insert into season_guild_weeks (season_id, guild_id, week, points, bonus, updated_at)
  select season_id, guild_id, week,
    coalesce(sum(points) filter (where source <> 'verified_daily'), 0)::int,
    coalesce(sum(points) filter (where source = 'verified_daily'), 0)::int,
    now()
  from season_points where season_id in ('s0', :'season') group by season_id, guild_id, week
  on conflict (season_id, guild_id, week) do update
    set points = excluded.points, bonus = excluded.bonus, updated_at = excluded.updated_at
    where (season_guild_weeks.points, season_guild_weeks.bonus) is distinct from (excluded.points, excluded.bonus);
delete from season_guild_weeks w
where w.season_id in ('s0', :'season')
  and not exists (select 1 from season_points p where p.season_id = w.season_id and p.guild_id = w.guild_id and p.week = w.week);

commit;
