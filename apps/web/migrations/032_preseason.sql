-- Preseason points fixes (WP-1, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md P-1):
--   raid_entries.guild_id   the guild of the raid session: the player's live guild when the entry is
--                           admitted from the lobby (POST /api/raids/enter, lib/inventory/world.ts
--                           enterRaid); null for guests and players without a guild. Season points of
--                           the exit go to this guild only, and only while the player is still in that
--                           membership (lib/season/points.ts). No FK (guild ids are checked by code,
--                           plan §0.2).
-- Entries in flight that the old web admitted have no snapshot: they get the guild the player was
-- already in when the entry was admitted (a membership of a live guild that began at or before the
-- entry) — exactly what enterRaid snapshots now. Only empty snapshots of active entries are filled and
-- a written one is never changed; an entry whose player joined a guild mid-raid stays empty (the
-- membership began after the entry). So the fill is idempotent at any time: a re-run, before or after
-- the web deploy, writes nothing the new web would not have written itself.
--
-- Extending only (plan §0.2): one new nullable column and its fill; no stored value is changed or
-- removed. Moving the points the old web journaled under the Season 1 id into the preseason `s0` is
-- not a migration step: apps/web/scripts/preseason-sweep.sql, run after the web deploy
-- (docs/OPERATIONS.md «Предсезон»).
--
-- Names match the Drizzle schema (block `// --- WP-1 ---`), so `pnpm --filter web db:push` shows no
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
