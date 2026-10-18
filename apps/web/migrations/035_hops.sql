-- Hex world: gates and the exactly-once hop (WP-8, docs/HEX_WORLD_PLAN.md; docs/HEX_WORLD.md §7.5–§7.6, §14):
--   raid_hops    one row per hop of a session from room A (from_match) to room B (to_match): reserved → committed →
--                arrived, or reserved → aborted / expired. Only a commit moves items and the session. hop_id is the
--                idempotency key of every call (reserve, commit, abort, arrive); the commit's answer (the transit
--                ticket) and the TransitSnapshot are stored so a repeat or a late abort gets the same answer.
--                raid_hops_one_open: a session has at most one open hop (reserved or committed). A tombstone row
--                (state aborted, to_match null) remembers an abort of a reserve W never saw, so that reserve, if it
--                ever lands late, is refused.
--   raid_legs    one row per leg (a session's stay in one room): entered_at / left_at by W's clock (onMapMs of the
--                session = Σ of them, HW §7.5), the leg report of a closed leg (stats, tierMs, kills, boss hits).
--   raid_kills   the kills of every leg (entry_id, leg_no, seq): the victim's session and the kill time (GS P-7).
--   raid_boss_hits  the bosses every leg hit (entry_id, leg_no, boss_id): the boss's life in its room, its tier and the
--                session's damage share (GS P-6); the session's boss row merges them by boss_id (one boss life — one
--                hit, the highest share), so a boss two legs list never counts twice.
--   pvp_kills    + killer_guild_id, victim_guild_id (the guild snapshots of the two sessions), victim_entry_id,
--                victim_stake_cents, victim_dmg, tile_key, tier, killed_at, leg_no (the killer's leg: raid_kills.leg_no).
--   users.first_crossing_at   `First crossing` done and its bound evac flare granted (HW §8.5): once a player.
-- No FK between packages (plan §0.2).
--
-- Names match the Drizzle schema (block `// --- WP-8 ---`), so `pnpm --filter web db:push` shows no diff
-- afterwards. Extending only: new tables, new nullable columns. Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/035_hops.sql
begin;
set local lock_timeout = '2s';

create table if not exists raid_hops (
  hop_id uuid primary key,
  entry_id uuid not null,
  user_id uuid not null,
  world_id text,
  leg_no smallint not null default 0,
  from_match uuid not null,
  to_match uuid,
  from_tile text,
  to_tile text,
  slot smallint,
  party_id uuid,
  side text,
  kit_cents integer not null default 0,
  state text not null,
  reserved_at timestamp with time zone not null default now(),
  committed_at timestamp with time zone,
  arrived_at timestamp with time zone,
  closed_at timestamp with time zone,
  arrived_by text,
  snapshot jsonb,
  response jsonb,
  items_hash text,
  reason text,
  constraint raid_hops_state check (state in ('reserved', 'committed', 'arrived', 'aborted', 'expired'))
);
create unique index if not exists raid_hops_one_open on raid_hops (entry_id) where state in ('reserved', 'committed');
create index if not exists raid_hops_from_idx on raid_hops (from_match, state);
create index if not exists raid_hops_to_idx on raid_hops (to_match, state);
create index if not exists raid_hops_entry_idx on raid_hops (entry_id, reserved_at);

create table if not exists raid_legs (
  entry_id uuid not null,
  leg_no smallint not null,
  match_id uuid not null,
  tile_key text,
  tier smallint,
  hop_id uuid,
  entered_at timestamp with time zone not null,
  left_at timestamp with time zone,
  left_hop_id uuid,
  leg jsonb,
  constraint raid_legs_entry_id_leg_no_pk primary key (entry_id, leg_no)
);
create index if not exists raid_legs_match_idx on raid_legs (match_id);

create table if not exists raid_kills (
  entry_id uuid not null,
  leg_no smallint not null,
  seq smallint not null,
  killer_id uuid not null,
  victim_id uuid not null,
  victim_entry_id uuid,
  match_id uuid not null,
  tile_key text,
  tier smallint,
  at_ms integer not null default 0,
  victim_stake_cents integer not null default 0,
  victim_on_map_ms integer not null default 0,
  victim_dmg integer not null default 0,
  at timestamp with time zone not null default now(),
  constraint raid_kills_entry_id_leg_no_seq_pk primary key (entry_id, leg_no, seq)
);
create index if not exists raid_kills_victim_idx on raid_kills (victim_id, at);

create table if not exists raid_boss_hits (
  entry_id uuid not null,
  leg_no smallint not null,
  boss_id text not null,
  match_id uuid not null,
  kind text,
  tier smallint not null,
  dmg_bps integer not null default 0,
  at timestamp with time zone not null default now(),
  constraint raid_boss_hits_entry_id_leg_no_boss_id_pk primary key (entry_id, leg_no, boss_id)
);

alter table pvp_kills add column if not exists killer_guild_id uuid;
alter table pvp_kills add column if not exists victim_guild_id uuid;
alter table pvp_kills add column if not exists victim_entry_id uuid;
alter table pvp_kills add column if not exists victim_stake_cents integer;
alter table pvp_kills add column if not exists victim_dmg integer;
alter table pvp_kills add column if not exists tile_key text;
alter table pvp_kills add column if not exists tier smallint;
alter table pvp_kills add column if not exists killed_at timestamp with time zone;
alter table pvp_kills add column if not exists leg_no smallint;

alter table users add column if not exists first_crossing_at timestamp with time zone;

commit;
