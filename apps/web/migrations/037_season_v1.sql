-- Season points engine v1 (WP-11, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md §1–§3, §6.8, §8.6–§8.7):
--   seasons                 one row per season, written once and shown publicly (GS §1): id, name, starts_at,
--                           ends_at (null = not set yet), rules_version / rules_sha256 (Rules v1.0 once frozen),
--                           roster_lock_at (T−21), status preseason | live | final. Points belong to the season
--                           whose [starts_at, ends_at) holds their time (lib/season/config.ts seasonAt) — not to
--                           env SPOILS_SEASON_*/SPOILS_PRESEASON any more. The preseason `s0` row is inserted
--                           here (starts Monday 2026-10-12, the week of the first season points; open-ended
--                           until the Season 1 row is inserted by apps/web/scripts/season-start.ts).
--   season_rules_changelog  public changelog of every change that touches the competition (GS §8.7): rules
--                           versions, season dates, season_points_paused, … — time, was → now, reason.
--   season_week_digests     the closed week's digest (GS §8.7): sha256 of the week's ordered rows
--                           (id, guild_id, source, points, state) and the totals per guild.
--   season_user_weeks       GS P-11: counted / raw points of one account in one season week; the row an exit
--                           locks (no hot row per guild). Σ rows of (account, week) = counted (invariant); filled
--                           here from the rows already journaled (s0).
--   season_claims           GS M-8: one prize claim per account and season (the guild of the T−21 roster).
--   season_rosters          GS M-8: the T−21 roster snapshot (cron season-roster-lock, written once).
--   season_results          the season's standings at the review (WP-16 fills it; `removed` + rule drops a
--                           guild from the prizes, GS §7.2).
--   season_board_daily      the board's daily snapshot (GS §6.6 «Daily standings», GET /api/season/board/daily;
--                           the trend arrow): the season place and score, and the place on that week's board
--                           (week, week_pos — the trend of the This week tab).
--   season_point_marks      hold / release of point rows (GS §8.7): the latest mark of a row wins.
--   season_points           + tier, leg_no, zero_reason (GS §2.12), voids_id + rule (compensating rows, points
--                           ≤ 0), orig_user_id (account merges re-point user_id for display only, GS §5.7),
--                           lock_user_id (a merge after the season's roster lock keeps the account the T−21
--                           roster names — the row's holder key, GS §5.7, M-8),
--                           victim_guild_id (P-7 pair limit, P-12); guild_id nullable (personal-only rows:
--                           no_guild, guild_changed, level, staff); sources + donate, trophy; the sign CHECK
--                           of compensations. The journal is append-only: a trigger refuses DELETE and every
--                           UPDATE except a merge's user_id re-point (it fills orig_user_id itself), and the app
--                           role has no UPDATE / DELETE on it: the web connects as the table's owner, so the
--                           owner's own privileges are revoked (an owner may make a table read-only for itself)
--                           and UPDATE is granted back on user_id only — the merge's re-point. A superuser
--                           bypasses privileges; the trigger holds there. PUBLIC loses them too.
--   season_guild_weeks      becomes the cache of the guild week (lib/season/week-close.ts): raw, w (GS P-13),
--                           closed, reached_at, digest. The board reads the journal; the cache is written at
--                           the week close and checked against it.
--   economy_params          season_points_paused (0): 1 marks every new row `held` (GS P-10, §8.7).
-- No FK between packages (plan §0.2): ids are checked by code and the nightly invariants
-- (lib/admin/invariants/season.ts).
--
-- Names match the Drizzle schema (block `// --- WP-11 ---`), so `pnpm --filter web db:push` shows no diff
-- afterwards (the trigger is SQL-only: drizzle-kit does not see triggers). Extending only: new tables, new
-- nullable / defaulted columns, one NOT NULL dropped, two CHECKs widened, one CHECK added.
-- Run apps/web/scripts/preseason-sweep.sql BEFORE this migration if it still has rows to move: afterwards
-- the journal refuses its UPDATE (docs/OPERATIONS.md «Сезон v1»).
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/037_season_v1.sql
begin;
set local lock_timeout = '2s';

create table if not exists seasons (
  id text primary key,
  name text not null,
  starts_at timestamp with time zone not null,
  ends_at timestamp with time zone,
  rules_version text not null,
  rules_sha256 text,
  roster_lock_at timestamp with time zone,
  status text not null default 'live',
  created_at timestamp with time zone not null default now(),
  constraint seasons_status check (status in ('preseason', 'live', 'final')),
  constraint seasons_dates check (ends_at is null or ends_at > starts_at)
);
create index if not exists seasons_starts_idx on seasons (starts_at);

insert into seasons (id, name, starts_at, ends_at, rules_version, status)
values ('s0', 'Preseason', '2026-10-12 00:00:00+00', null, '1.0-draft', 'preseason')
on conflict (id) do nothing;

create table if not exists season_rules_changelog (
  id bigserial primary key,
  season_id text not null,
  version text not null,
  effective_week integer,
  param text not null,
  old_value jsonb,
  new_value jsonb,
  reason text not null,
  by uuid,
  at timestamp with time zone not null default now()
);
create index if not exists season_rules_changelog_season_idx on season_rules_changelog (season_id, at);

create table if not exists season_week_digests (
  season_id text not null,
  week date not null,
  week_no integer not null,
  sha256 text not null,
  row_count integer not null,
  totals jsonb not null,
  closed_at timestamp with time zone not null default now(),
  constraint season_week_digests_season_id_week_pk primary key (season_id, week)
);

create table if not exists season_user_weeks (
  season_id text not null,
  user_id uuid not null,
  week date not null,
  counted integer not null default 0,
  raw integer not null default 0,
  updated_at timestamp with time zone not null default now(),
  constraint season_user_weeks_season_id_user_id_week_pk primary key (season_id, user_id, week)
);

create table if not exists season_claims (
  season_id text not null,
  user_id uuid not null,
  guild_id uuid not null,
  at timestamp with time zone not null default now(),
  constraint season_claims_season_id_user_id_pk primary key (season_id, user_id)
);
create index if not exists season_claims_guild_idx on season_claims (season_id, guild_id);

create table if not exists season_rosters (
  season_id text not null,
  user_id uuid not null,
  guild_id uuid not null,
  kind text not null default 'member',
  joined_at timestamp with time zone,
  locked_at timestamp with time zone not null default now(),
  constraint season_rosters_season_id_user_id_pk primary key (season_id, user_id),
  constraint season_rosters_kind check (kind in ('member', 'kicked'))
);
create index if not exists season_rosters_guild_idx on season_rosters (season_id, guild_id);

create table if not exists season_results (
  season_id text not null,
  guild_id uuid not null,
  pos integer not null,
  prize_rank integer,
  score integer not null,
  status text not null default 'draft',
  rule text,
  note text,
  data jsonb,
  updated_at timestamp with time zone not null default now(),
  constraint season_results_season_id_guild_id_pk primary key (season_id, guild_id),
  constraint season_results_status check (status in ('draft', 'provisional', 'final', 'removed'))
);

create table if not exists season_board_daily (
  season_id text not null,
  day date not null,
  guild_id uuid not null,
  pos integer not null,
  score integer not null,
  week_counted integer not null default 0,
  week date,
  week_pos integer,
  constraint season_board_daily_season_id_day_guild_id_pk primary key (season_id, day, guild_id)
);
alter table season_board_daily add column if not exists week date;
alter table season_board_daily add column if not exists week_pos integer;

create table if not exists season_point_marks (
  id bigserial primary key,
  point_id bigint not null,
  kind text not null,
  rule text,
  flag_id bigint,
  by uuid,
  note text,
  at timestamp with time zone not null default now(),
  constraint season_point_marks_kind check (kind in ('hold', 'release'))
);
create index if not exists season_point_marks_point_idx on season_point_marks (point_id, at);

alter table season_points add column if not exists tier smallint;
alter table season_points add column if not exists leg_no smallint;
alter table season_points add column if not exists zero_reason text;
alter table season_points add column if not exists voids_id bigint;
alter table season_points add column if not exists rule text;
alter table season_points add column if not exists orig_user_id uuid;
alter table season_points add column if not exists lock_user_id uuid;
alter table season_points add column if not exists victim_guild_id uuid;
alter table season_points alter column guild_id drop not null;
do $$
begin
  alter table season_points drop constraint if exists season_points_source;
  alter table season_points add constraint season_points_source
    check (source in ('extract', 'donate', 'trophy', 'boss', 'pvp', 'verified_daily'));
  alter table season_points drop constraint if exists season_points_amounts;
  alter table season_points add constraint season_points_amounts check (raw_points >= points);
  if not exists (select 1 from pg_constraint where conname = 'season_points_sign') then
    alter table season_points add constraint season_points_sign
      check ((voids_id is null and points >= 0) or (voids_id is not null and points <= 0));
  end if;
end $$;
create index if not exists season_points_week_idx on season_points (season_id, week);
create index if not exists season_points_voids_idx on season_points (voids_id) where voids_id is not null;
create index if not exists season_points_user_week_idx on season_points (season_id, user_id, week);
create index if not exists season_points_guild_at_idx on season_points (guild_id, at) where guild_id is not null;

alter table season_guild_weeks add column if not exists raw integer not null default 0;
alter table season_guild_weeks add column if not exists w integer not null default 0;
alter table season_guild_weeks add column if not exists closed boolean not null default false;
alter table season_guild_weeks add column if not exists reached_at timestamp with time zone;
alter table season_guild_weeks add column if not exists digest text;

insert into economy_params (key, value) values ('season_points_paused', '0'::jsonb) on conflict (key) do nothing;

-- GS §0.3: a rule change applies from the next week. The v1 week close (P-11 for linked accounts, P-12 PvP cuts)
-- runs on the s0 weeks from the one after this migration; the earlier weeks, journaled by the WP-1 engine, close as
-- they stand (the cache and the digest, no compensating rows; lib/season/week-close.ts engineFromWeek). One public
-- changelog line, written once.
insert into season_rules_changelog (season_id, version, effective_week, param, old_value, new_value, reason)
select s.id, s.rules_version, greatest(1, floor(extract(epoch from (now() - s.starts_at)) / 604800)::int + 2), 'engine',
  '"v0"'::jsonb, '"v1"'::jsonb,
  'Season points engine v1: the weekly cuts for linked accounts (P-11) and PvP (P-12) apply from this week (GS §0.3)'
from seasons s
where s.id = 's0' and not exists (select 1 from season_rules_changelog c where c.season_id = 's0' and c.param = 'engine');

-- P-11 counters of the rows already journaled (the preseason s0): one row per account and week, never overwritten
-- (a re-run adds only pairs that have none; the web seeds a missing pair from the journal the same way).
insert into season_user_weeks (season_id, user_id, week, counted, raw)
select season_id, coalesce(orig_user_id, user_id), week, sum(points)::int, sum(raw_points)::int
from season_points group by 1, 2, 3
on conflict do nothing;

-- GS §8.7: season_points is append-only. A merge (lib/account/merge.ts) re-points user_id to the primary
-- account for display; the original account stays in orig_user_id (filled here when the merge does not).
-- GS §5.7, M-8: the board matches a row to the score holders by coalesce(lock_user_id, user_id). Before the row
-- season's roster lock the holders are current accounts (a merge moves the membership and its history to the
-- primary), so a re-point keeps lock_user_id null; from the lock on the holders are the T−21 roster, so the first
-- re-point after it stores the account the roster knows — the frozen score never moves with a merge. The lock is
-- seasons.roster_lock_at, else ends_at − SEASON_RULES.ROSTER_LOCK_DAYS (21, checked by season-v1.test.ts); none in
-- the preseason.
create or replace function season_points_append_only() returns trigger language plpgsql as $f$
begin
  if tg_op = 'DELETE' then
    raise exception 'season_points is append-only (GS §8.7): write a compensating row instead';
  end if;
  if new.user_id is distinct from old.user_id then
    new.orig_user_id := coalesce(old.orig_user_id, old.user_id);
    if exists (select 1 from seasons s where s.id = old.season_id and s.status <> 'preseason'
        and coalesce(s.roster_lock_at, s.ends_at - interval '21 days') <= now()) then
      new.lock_user_id := coalesce(old.lock_user_id, old.user_id);
    else
      new.lock_user_id := old.lock_user_id;
    end if;
  end if;
  if (new.id, new.season_id, new.guild_id, new.source, new.ref_id, new.raw_points, new.points, new.week, new.at,
      new.tier, new.leg_no, new.zero_reason, new.voids_id, new.rule, new.victim_guild_id)
     is distinct from
     (old.id, old.season_id, old.guild_id, old.source, old.ref_id, old.raw_points, old.points, old.week, old.at,
      old.tier, old.leg_no, old.zero_reason, old.voids_id, old.rule, old.victim_guild_id)
     or new.orig_user_id is distinct from coalesce(old.orig_user_id, case when new.user_id is distinct from old.user_id then old.user_id end)
     or (new.user_id is not distinct from old.user_id and new.lock_user_id is distinct from old.lock_user_id) then
    raise exception 'season_points is append-only (GS §8.7): only an account merge may re-point user_id';
  end if;
  return new;
end
$f$;
drop trigger if exists season_points_append_only on season_points;
create trigger season_points_append_only before update or delete on season_points
  for each row execute function season_points_append_only();
-- Plan WP-11: the app role (the table's owner, which the web connects as) keeps SELECT, INSERT and TRUNCATE; UPDATE
-- only on user_id (lib/account/merge.ts re-points rows — the trigger above still checks the rest); no DELETE.
do $$
declare
  owner_role text;
begin
  select c.relowner::regrole::text into owner_role from pg_class c
  where c.oid = to_regclass('season_points');
  execute format('revoke update, delete on season_points from %s', owner_role);
  execute format('grant update (user_id) on season_points to %s', owner_role);
end $$;
revoke update, delete on season_points from public;

commit;
