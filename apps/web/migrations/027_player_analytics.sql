-- Player analytics (Vlad 13.10, src/lib/analytics, /admin «Обзор», /admin/retention, /admin/funnel).
-- Until now only raids were recorded; a lobby visit without a raid, the platform and the source of a
-- player were lost. First-party only: no IPs, no emails, no third-party analytics.
--   activity_days: one row per actor (users.id or guest session id), UTC day and platform (web / idos /
--     apk / seeker); upserted by the lobby load and PLAY (lib/analytics/track.ts trackActivity), at most
--     about once per actor per few minutes (in-memory throttle). hits = throttled writes, not requests.
--   visitors: the anonymous first-party cookie `sv` of the landing / play pages (POST /api/visit), with
--     its first-touch attribution (referrer host, utm_*, landing path). Written once.
--   player_origin: the first time an actor was seen (session created, or first lobby load), its
--     platform and attribution (copied from its visitor when the `sv` cookie was there). Written once.
--   funnel_events: one row per (subject, step), the first time it happened; subject = a visitor id for
--     landing_view / play_click, an actor id for the rest. returned_d1 is derived from activity_days.
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent: safe to re-run. Backfill afterwards: apps/web/scripts/backfill-player-analytics.ts.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/027_player_analytics.sql

begin;

create table if not exists activity_days (
  actor_id uuid not null,
  day date not null,
  source text not null,
  guest boolean not null default false,
  first_at timestamp with time zone not null default now(),
  last_at timestamp with time zone not null default now(),
  hits integer not null default 1,
  constraint activity_days_actor_id_day_source_pk primary key (actor_id, day, source),
  constraint activity_days_source check (source in ('web', 'idos', 'apk', 'seeker'))
);
create index if not exists activity_days_day_idx on activity_days (day);

create table if not exists visitors (
  visitor_id uuid primary key,
  first_at timestamp with time zone not null default now(),
  source text not null,
  referrer_host text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  landing_path text,
  constraint visitors_source check (source in ('web', 'idos', 'apk', 'seeker'))
);

create table if not exists player_origin (
  actor_id uuid primary key,
  first_at timestamp with time zone not null default now(),
  source text not null,
  guest boolean not null default false,
  visitor_id uuid,
  referrer_host text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  landing_path text,
  constraint player_origin_source check (source in ('web', 'idos', 'apk', 'seeker'))
);
create index if not exists player_origin_visitor_idx on player_origin (visitor_id) where visitor_id is not null;

create table if not exists funnel_events (
  subject_id uuid not null,
  step text not null,
  at timestamp with time zone not null default now(),
  source text,
  constraint funnel_events_subject_id_step_pk primary key (subject_id, step),
  constraint funnel_events_step check (step in ('landing_view', 'play_click', 'session', 'map_join', 'first_raid_end', 'first_extract', 'second_raid', 'registered'))
);
create index if not exists funnel_events_at_idx on funnel_events (at);

commit;
