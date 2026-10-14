-- Preseason points fixes (WP-1, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md P-1, P-7, P-8):
--   raid_entries.guild_id           the guild of the raid session: the player's live guild when the entry
--                                   is admitted from the lobby (POST /api/raids/enter, lib/inventory/world.ts
--                                   enterRaid); null for guests and players without a guild. Season points
--                                   of the exit go to this guild only, and only while the player is still in
--                                   that membership (lib/season/points.ts). No FK (guild ids are checked by
--                                   code, plan §0.2).
--   pvp_kills_victim_idx            (victim_id, at): GS P-7 counts a victim's counted deaths of a UTC day
--                                   at every ranked kill of an extract (lib/season/points.ts countedKills);
--                                   without it that read scans the day's ranked kills of all players
--                                   (pvp_kills_board_idx) under the exit's locks.
--   season_points_verified_day_idx  (season_id, guild_id, at) where source = 'verified_daily': GS P-8's
--                                   ≤ 20 bonuses a guild a day, read at every exit of a verified member
--                                   while the guild's week row is locked; season_points_guild_idx alone
--                                   reads the guild's whole season.
-- Both tables are small in the preseason: the index builds take milliseconds (lock_timeout below).
-- Entries in flight that the old web admitted have no snapshot: they get the guild the player was
-- already in when the entry was admitted (a membership of a live guild that began at or before the
-- entry) — exactly what enterRaid snapshots now. Only empty snapshots of active entries are filled and
-- a written one is never changed; an entry whose player joined a guild mid-raid stays empty (the
-- membership began after the entry). So the fill is idempotent at any time: a re-run, before or after
-- the web deploy, writes nothing the new web would not have written itself. (Entries the old web admits
-- after this fill get the same guild at their exit: applyExit, lib/inventory/raids.ts, by the guild tag
-- of the stored entry response.)
--
-- Extending only (plan §0.2): one new nullable column and its fill, two indexes; no stored value is
-- changed or removed. Moving the points the old web journaled under the Season 1 id into the preseason
-- `s0` is not a migration step: apps/web/scripts/preseason-sweep.sql, run after the web deploy
-- (docs/OPERATIONS.md «Предсезон»).
--
-- Names match the Drizzle schema (blocks `// --- WP-1 ---`), so `pnpm --filter web db:push` shows no
-- diff afterwards.
-- Idempotent, extending only:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/032_preseason.sql
begin;
set local lock_timeout = '2s';

alter table raid_entries add column if not exists guild_id uuid;

update raid_entries e set guild_id = m.guild_id
from guild_members m join guilds g on g.id = m.guild_id and g.disbanded_at is null
where e.status = 'active' and not e.guest and e.guild_id is null
  and m.user_id = e.user_id and m.joined_at <= e.created_at;

commit;

-- The indexes in a transaction of their own: the column above holds raid_entries exclusively (no
-- entry, no exit) only for the column and its fill, not for the index builds.
begin;
set local lock_timeout = '2s';

create index if not exists pvp_kills_victim_idx on pvp_kills (victim_id, at);
create index if not exists season_points_verified_day_idx on season_points (season_id, guild_id, at)
  where source = 'verified_daily';

commit;
