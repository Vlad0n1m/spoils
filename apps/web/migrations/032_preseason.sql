-- Preseason points fixes (WP-1, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md P-1, §1):
--   raid_entries.guild_id   the guild of the raid session: the player's live guild when the entry is
--                           admitted from the lobby (POST /api/raids/enter, lib/inventory/world.ts
--                           enterRaid); null for guests and players without a guild. Season points of
--                           the exit go to this guild only, and only while the player is still in that
--                           membership (lib/season/points.ts). No FK (guild ids are checked by code,
--                           plan §0.2).
-- When the column is first added, entries still active get their player's current guild, so raids in
-- flight during the release keep scoring; a re-run changes nothing (the backfill only runs with the
-- column's creation).
--
-- GS §1: points earned before the hex world launches are the preseason, season `s0` in the journal
-- (SEASON.PRESEASON_ID; lib/season/config.ts SeasonInfo.pointsId while SPOILS_PRESEASON is on). The
-- points already on record were all earned in the preseason, so they are re-tagged `s0` once —
-- season_points and season_guild_weeks (week totals merged per guild and week); a verified daily ref
-- `<season>:<day>:<user>` gets the `s0` prefix too, so a member who got the bonus today before the
-- release cannot get it again under the new id. Passes and the prize pool keep their season (SPOILS_SEASON_ID): a preseason pass stays
-- valid for Season 1. The re-tag runs only while no `s0` row exists and no raid entry carries a guild
-- snapshot yet (the new code writes one on every guild member's entry), so a re-run after the release
-- — or after the hex world launch, when Season 1 points exist — changes nothing.
--
-- Names match the Drizzle schema (block `// --- WP-1 ---`), so `pnpm --filter web db:push` shows no
-- diff afterwards.
-- Idempotent, extending only:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/032_preseason.sql
begin;
set local lock_timeout = '2s';

do $$
declare
  fresh boolean := not exists (
    select 1 from information_schema.columns
    where table_schema = current_schema() and table_name = 'raid_entries' and column_name = 'guild_id'
  );
begin
  if fresh then
    alter table raid_entries add column guild_id uuid;
  end if;

  if not exists (select 1 from season_points where season_id = 's0')
     and not exists (select 1 from season_guild_weeks where season_id = 's0')
     and not exists (select 1 from raid_entries where guild_id is not null) then
    -- One `s0:<day>:<user>` ref per day and member: should two season ids hold the same day's bonus
    -- (a test season beside s1), the later rows keep their own ref (still unique).
    with v as (
      select id, 's0' || substr(ref_id, length(season_id) + 1) as ref,
        row_number() over (partition by substr(ref_id, length(season_id) + 1) order by id) as n
      from season_points
      where source = 'verified_daily' and left(ref_id, length(season_id) + 1) = season_id || ':'
    )
    update season_points p set ref_id = v.ref from v where p.id = v.id and v.n = 1;
    update season_points set season_id = 's0';
    -- Week totals merged per guild and week: rows of two season ids for one guild-week would clash
    -- on the primary key if re-tagged in place.
    insert into season_guild_weeks (season_id, guild_id, week, points, bonus, updated_at)
      select 's0', guild_id, week, sum(points)::int, sum(bonus)::int, max(updated_at)
      from season_guild_weeks group by guild_id, week;
    delete from season_guild_weeks where season_id <> 's0';
  end if;

  if fresh then
    update raid_entries e set guild_id = m.guild_id
    from guild_members m join guilds g on g.id = m.guild_id and g.disbanded_at is null
    where e.status = 'active' and not e.guest and m.user_id = e.user_id;
  end if;
end $$;

commit;
