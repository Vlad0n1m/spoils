-- Guilds on SPOILS + Season 1 (src/lib/guild/create-pay.ts, src/lib/season, docs/GUILDS.md «Сезон»,
-- docs/SPOILS_ECONOMY_V2.md «Цифры»):
--   guild_create_orders  a guild founded for SPOILS: the name and tag held by one payment intent
--                        (reason guild_create); the guild row is created by the grant after the
--                        payment is confirmed (guild_id set then).
--   season_passes        the season pass (reason season_pass): one per player per season; a holder is
--                        «verified» (eligible for season prizes).
--   season_points        the season points ledger: one row per earning (source + ref unique), with the
--                        guild the player was in at that moment (no FK: a disbanded guild's row may go
--                        when its tag is reused; the points stay on record) and the points credited
--                        after the weekly guild cap (raw = before the cap).
--   season_guild_weeks   per guild and UTC week (Monday): capped raid points + the uncapped verified
--                        daily bonus; the leaderboard sums it, the cap reads it under a row lock.
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/030_guild_season.sql
begin;

create table if not exists guild_create_orders (
  id uuid primary key,
  user_id uuid not null,
  intent_id uuid not null,
  name text not null,
  tag text not null,
  guild_id uuid,
  created_at timestamp with time zone not null default now(),
  constraint guild_create_orders_user_id_users_id_fk foreign key (user_id) references users (id) on delete cascade,
  constraint guild_create_orders_intent_id_spoils_intents_id_fk foreign key (intent_id) references spoils_intents (id)
);
create unique index if not exists guild_create_orders_intent_idx on guild_create_orders (intent_id);
create index if not exists guild_create_orders_tag_idx on guild_create_orders (tag);
create index if not exists guild_create_orders_name_idx on guild_create_orders (lower(name));
create index if not exists guild_create_orders_user_idx on guild_create_orders (user_id, created_at);

create table if not exists season_passes (
  season_id text not null,
  user_id uuid not null,
  intent_id uuid,
  created_at timestamp with time zone not null default now(),
  constraint season_passes_season_id_user_id_pk primary key (season_id, user_id),
  constraint season_passes_user_id_users_id_fk foreign key (user_id) references users (id) on delete cascade,
  constraint season_passes_intent_id_spoils_intents_id_fk foreign key (intent_id) references spoils_intents (id)
);
create unique index if not exists season_passes_intent_idx on season_passes (intent_id);

create table if not exists season_points (
  id bigserial primary key,
  season_id text not null,
  guild_id uuid not null,
  user_id uuid not null,
  source text not null,
  ref_id text not null,
  raw_points integer not null,
  points integer not null,
  week date not null,
  at timestamp with time zone not null default now(),
  constraint season_points_user_id_users_id_fk foreign key (user_id) references users (id) on delete cascade,
  constraint season_points_source check (source in ('extract', 'boss', 'pvp', 'verified_daily')),
  constraint season_points_amounts check (points >= 0 and raw_points >= points)
);
create unique index if not exists season_points_ref_idx on season_points (source, ref_id);
create index if not exists season_points_member_idx on season_points (season_id, user_id, guild_id);
create index if not exists season_points_guild_idx on season_points (season_id, guild_id);

create table if not exists season_guild_weeks (
  season_id text not null,
  guild_id uuid not null,
  week date not null,
  points integer not null default 0,
  bonus integer not null default 0,
  updated_at timestamp with time zone not null default now(),
  constraint season_guild_weeks_season_id_guild_id_week_pk primary key (season_id, guild_id, week),
  constraint season_guild_weeks_nonneg check (points >= 0 and bonus >= 0)
);

commit;
