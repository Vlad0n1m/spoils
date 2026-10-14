-- Hex world: servers, tiles, rooms, seats (WP-7, docs/HEX_WORLD_PLAN.md; docs/HEX_WORLD.md §4, §5, §7.4, §8.1, §14):
--   world_servers       one row per world server (`eu1`): name, region, layout, status starting | open |
--                       draining | closed (full and maintenance are computed), its blue host count.
--   world_tiles         which host runs a tile of a server (host_id = the host's GAME_SERVER_ID, plan §5 p. 113);
--                       next_host_id takes the tile over at its next wipe (deploy/scripts/bluegreen.sh move).
--   world_tile_open     open level changes of a server (HW §4): daily recalculation, rush raise, Vlad's override;
--                       the history every openTiles call reads and the public changelog.
--   room_heartbeats     UNLOGGED: one row per room, upserted every SERVER.HEARTBEAT_MS (seat holders, humans,
--                       bodies, runtimes left, tick p99, seats by side, active sessions, asleep, paid extracts left);
--                       server_id / at let bluegreen.sh up refuse a GAME_SERVER_ID that is alive (plan §5 p. 114).
--                       A Postgres crash empties it; the stale void never reads a missing row as stale.
--   seat_claims         seats W promised (lobby ticket SEAT.LOBBY_CLAIM_TTL_MS, then SEAT.CLAIM_LINGER_MS after
--                       the entry; hop reserves and party holds — WP-8); one lobby claim per user.
--   tile_evac_uses      paid T2 extracts started (EVAC.PAID_PER_CYCLE per world, tile and tile cycle); use_id
--                       (the host's id of one channel start) is unique, so a retried post counts once.
--   world_metrics       hourly counters of the hex world (HW §7.4 tile_full_denied{tile, side}, HW §8.6
--                       entry_limit_hit{level}): one row per (hour, name, labels).
--   world_fill_samples  once a minute per server: the open tiles' seat fill (rush raise), active sessions (the
--                       daily p75 of the open level) and seat holders (load).
--   raids               + world_id, tile_key, tile_cycle, layout_id, map_hash, host_path, reopen, reopen_empty,
--                       protocol_v, site_kind: a hex room is kind 'tile'; raids_tile_cycle = one room per
--                       (world, tile, cycle, reopen), raids_reopen_empty = a reopen is always empty (HW §5.5).
--   raid_entries        + world_id, tile_key (the session's tile now), leg_no, party_id.
--   users.world_server  the server the player picked (HW §5.3).
--   parties.drop_tile   the leader's T1 pick for the party's drops ("q,r"; null = Auto): in a party the leader
--                       picks the tile (HW §8.3, §12.2), whoever presses PLAY first.
--   guilds.home_server_id, home_set_at   the guild's home server (GS §5.6).
-- No FK between packages (plan §0.2).
--
-- Names match the Drizzle schema (block `// --- WP-7 ---`), so `pnpm --filter web db:push` shows no diff
-- afterwards. Extending only: new tables, new nullable / defaulted columns. Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/034_world.sql
begin;
set local lock_timeout = '2s';

create table if not exists world_servers (
  id text primary key,
  name text not null,
  region text not null default 'EU',
  layout_id text not null,
  status text not null default 'starting',
  hosts smallint not null default 4,
  sort smallint not null default 0,
  created_at timestamp with time zone not null default now(),
  opened_at timestamp with time zone,
  draining_since timestamp with time zone,
  closed_at timestamp with time zone,
  constraint world_servers_status check (status in ('starting', 'open', 'draining', 'closed')),
  constraint world_servers_hosts check (hosts between 1 and 16)
);

create table if not exists world_tiles (
  world_id text not null,
  tile_key text not null,
  host_id text,
  next_host_id text,
  updated_at timestamp with time zone not null default now(),
  constraint world_tiles_world_id_tile_key_pk primary key (world_id, tile_key)
);
create index if not exists world_tiles_host_idx on world_tiles (host_id);

create table if not exists world_tile_open (
  id bigserial primary key,
  world_id text not null,
  at timestamp with time zone not null,
  level smallint not null,
  prev_level smallint,
  source text not null,
  reason text,
  p75 double precision,
  by uuid,
  created_at timestamp with time zone not null default now(),
  constraint world_tile_open_level check (level between 0 and 3),
  constraint world_tile_open_source check (source in ('init', 'daily', 'rush', 'override'))
);
create index if not exists world_tile_open_world_idx on world_tile_open (world_id, at);

create unlogged table if not exists room_heartbeats (
  match_id uuid primary key,
  server_id text not null,
  instance_id text not null,
  world_id text not null,
  tile_key text not null,
  tile_cycle integer not null,
  at timestamp with time zone not null,
  seat_holders smallint not null default 0,
  humans smallint not null default 0,
  bodies smallint not null default 0,
  runtimes_left smallint not null default 0,
  step_p99 double precision not null default 0,
  by_side jsonb not null default '{}'::jsonb,
  active smallint not null default 0,
  asleep boolean not null default false,
  evac_left smallint not null default 0
);
create index if not exists room_heartbeats_tile_idx on room_heartbeats (world_id, tile_key);
create index if not exists room_heartbeats_server_idx on room_heartbeats (server_id, at);

create table if not exists seat_claims (
  id uuid primary key default gen_random_uuid(),
  world_id text not null,
  tile_key text not null,
  tile_cycle integer not null,
  match_id uuid not null,
  user_id uuid not null,
  side text not null,
  kind text not null,
  seats smallint not null default 1,
  entry_id uuid,
  expires_at timestamp with time zone not null,
  created_at timestamp with time zone not null default now(),
  constraint seat_claims_kind check (kind in ('lobby', 'hop', 'party'))
);
create index if not exists seat_claims_match_idx on seat_claims (match_id, expires_at);
create unique index if not exists seat_claims_user_lobby on seat_claims (user_id) where kind = 'lobby';

create table if not exists tile_evac_uses (
  id bigserial primary key,
  world_id text not null,
  tile_key text not null,
  tile_cycle integer not null,
  match_id uuid not null,
  entry_id uuid not null,
  user_id uuid not null,
  use_id uuid not null,
  at timestamp with time zone not null default now()
);
create index if not exists tile_evac_uses_tile_idx on tile_evac_uses (world_id, tile_key, tile_cycle);
create unique index if not exists tile_evac_uses_use_id on tile_evac_uses (use_id);

create table if not exists world_metrics (
  hour timestamp with time zone not null,
  name text not null,
  labels text not null default '',
  n integer not null default 0,
  constraint world_metrics_hour_name_labels_pk primary key (hour, name, labels)
);

create table if not exists world_fill_samples (
  world_id text not null,
  at timestamp with time zone not null,
  fill double precision not null,
  held integer not null,
  cap integer not null,
  active integer not null,
  load integer not null,
  constraint world_fill_samples_world_id_at_pk primary key (world_id, at)
);

alter table raids add column if not exists world_id text;
alter table raids add column if not exists tile_key text;
alter table raids add column if not exists tile_cycle integer;
alter table raids add column if not exists layout_id text;
alter table raids add column if not exists map_hash text;
alter table raids add column if not exists host_path text;
alter table raids add column if not exists reopen smallint not null default 0;
alter table raids add column if not exists reopen_empty boolean not null default false;
alter table raids add column if not exists protocol_v smallint;
alter table raids add column if not exists site_kind text;
create unique index if not exists raids_tile_cycle on raids (world_id, tile_key, tile_cycle, reopen) where world_id is not null;
do $$ begin
  alter table raids add constraint raids_reopen_empty check (reopen = 0 or reopen_empty);
exception when duplicate_object then null;
end $$;

alter table raid_entries add column if not exists world_id text;
alter table raid_entries add column if not exists tile_key text;
alter table raid_entries add column if not exists leg_no smallint not null default 0;
alter table raid_entries add column if not exists party_id uuid;
create index if not exists raid_entries_tile_active_idx on raid_entries (world_id, tile_key) where status = 'active';

alter table users add column if not exists world_server text;

alter table parties add column if not exists drop_tile text;

alter table guilds add column if not exists home_server_id text;
alter table guilds add column if not exists home_set_at timestamp with time zone;

commit;
