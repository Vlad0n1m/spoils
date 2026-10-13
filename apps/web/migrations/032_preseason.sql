-- Preseason points fixes (WP-1, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md P-1):
--   raid_entries.guild_id   the guild of the raid session: the player's live guild when the entry is
--                           admitted from the lobby (POST /api/raids/enter, lib/inventory/world.ts
--                           enterRaid); null for guests and players without a guild. Season points of
--                           the exit go to this guild only, and only while the player is still in it
--                           (lib/season/points.ts). No FK (guild ids are checked by code, plan §0.2).
-- When the column is first added, entries still active get their player's current guild, so raids in
-- flight during the release keep scoring; a re-run changes nothing (the backfill only runs with the
-- column's creation).
-- Names match the Drizzle schema (block `// --- WP-1 ---`), so `pnpm --filter web db:push` shows no
-- diff afterwards.
-- Idempotent, extending only:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/032_preseason.sql
begin;
set local lock_timeout = '2s';

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = current_schema() and table_name = 'raid_entries' and column_name = 'guild_id'
  ) then
    alter table raid_entries add column guild_id uuid;
    update raid_entries e set guild_id = m.guild_id
    from guild_members m join guilds g on g.id = m.guild_id and g.disbanded_at is null
    where e.status = 'active' and not e.guest and m.user_id = e.user_id;
  end if;
end $$;

commit;
