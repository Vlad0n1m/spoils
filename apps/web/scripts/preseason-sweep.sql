-- Preseason sweep (WP-1, docs/GUILD_SEASON_RULES.md §1, docs/OPERATIONS.md «Предсезон»). MANUAL ONLY — never
-- part of a migration run: after the hex world launch it would move Season 1 points away.
--
-- While SPOILS_PRESEASON is on, the web journals season points as `s0` only. Rows under the Season 1 id
-- can then only come from the old web in the minute between `psql 032` and the web deploy. This moves
-- them to `s0` (week totals merged), so they count for the preseason and the Season 1 board starts from
-- zero. Run it after the WP-1 deploy (and once more before setting SPOILS_PRESEASON=0) when
--   select count(*) from season_points where season_id = :'season';
-- is not 0. Idempotent; verified daily refs keep their text (a ref never moves between seasons).
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v season=s1 -f apps/web/scripts/preseason-sweep.sql
-- (`season` = SPOILS_SEASON_ID, `s1` unless set).
begin;
set local lock_timeout = '2s';

insert into season_guild_weeks (season_id, guild_id, week, points, bonus, updated_at)
  select 's0', guild_id, week, points, bonus, now() from season_guild_weeks where season_id = :'season' and :'season' <> 's0'
  on conflict (season_id, guild_id, week) do update
    set points = season_guild_weeks.points + excluded.points,
        bonus = season_guild_weeks.bonus + excluded.bonus,
        updated_at = excluded.updated_at;
delete from season_guild_weeks where season_id = :'season' and :'season' <> 's0';
update season_points set season_id = 's0' where season_id = :'season' and :'season' <> 's0';

commit;
