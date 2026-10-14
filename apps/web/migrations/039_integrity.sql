-- Integrity and anti-abuse (WP-13, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md §8; docs/HEX_WORLD.md §13):
--   session_marks     per account, UTC day and kind: an HMAC (INTEGRITY_HASH_SECRET, salt = the season) of the
--                     network prefix (IPv4 /24, IPv6 /48), of the device fingerprint, or of the visitor cookie —
--                     never the value itself (GS §8.2, privacy page). Written only while INTEGRITY_HASH_SECRET
--                     is set; rows older than INTEGRITY.MARKS.RETENTION_DAYS are deleted by the integrity cron.
--   wallet_roots      the funding root of a linked wallet: the source of its first incoming SOL, followed
--                     INTEGRITY.ROOT_HOPS hops back (lib/integrity/roots.ts); whitelisted exchanges stop it.
--   account_links     one row per pair of accounts (user_lo < user_hi) with its direct strong signals
--                     (evidence) and their weight; linked = weight ≥ INTEGRITY.LINK_MIN_WEIGHT. Pairs only:
--                     no component is ever built (lib/integrity/graph.ts).
--   integrity_flags   detector findings (A-1…A-15, Z-6, Z-9), idempotent by (rule, subject_id, window_key); a
--                     subject user | guild | pair | group (a crowd); a side killer | victim | self;
--                     open → dismissed | confirmed by the admin (no automatic bans).
--   user_sanctions    chat and season sanctions (GS §8.4); a live `ban` closes the account's sessions
--                     (caller(), lib/integrity/session-gate.ts). WP-14's chat (040) uses the same table.
--   sanction_appeals  one appeal per sanction (Appeal in the notice).
--   replay_pins       replays kept past the retention (a flag: the season end + 30 days; the weekly top
--                     sessions of the top-10 guilds; an admin pin). Pinned replays are never deleted, not
--                     even by the emergency disk purge (HW §13).
--   spoils_faucet     per account and season: quest and social SPOILS received, iDos spends counted so far and
--                     the pool share those spends did not add because quest SPOILS paid them (GS §8.9).
--   raid_exits.telemetry   the exit's A-11 counters (PlayerExitReport.telemetry).
--   users.session_epoch    bumped by «Log out everywhere» and by an admin reset: older sessions die (GS §8.8).
--   users.payout_dest, payout_dest_at   the SPOILS payout destination (`sol:<wallet>` or `idos:<iDos id>`)
--                     and when it was set (Z-6); a change after T−14 raises a Z-6 flag (payout held).
--   replay_chunks.data     nullable: with REPLAY_DIR set the chunk lives on disk (<REPLAY_DIR>/<match>/<seq>.bin)
--                     and the row is its index (HW §13).
-- No FK between packages (plan §0.2): user ids, guild ids and match ids are checked by code and the
-- nightly invariants (lib/admin/invariants/{links,staff}.ts).
--
-- Names match the Drizzle schema (block `// --- WP-13 ---`), so `pnpm --filter web db:push` shows no
-- diff afterwards. Extending only: new tables, new nullable / defaulted columns, one NOT NULL dropped.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/039_integrity.sql
begin;
set local lock_timeout = '2s';

create table if not exists session_marks (
  user_id uuid not null,
  day date not null,
  kind text not null,
  hash text not null,
  salt text not null,
  first_at timestamp with time zone not null default now(),
  last_at timestamp with time zone not null default now(),
  hits integer not null default 1,
  constraint session_marks_user_id_day_kind_hash_pk primary key (user_id, day, kind, hash),
  constraint session_marks_kind check (kind in ('ip', 'dev', 'visitor'))
);
create index if not exists session_marks_match_idx on session_marks (kind, hash, day);
create index if not exists session_marks_day_idx on session_marks (day);

create table if not exists wallet_roots (
  wallet text primary key,
  status text not null default 'pending',
  path jsonb not null default '[]'::jsonb,
  root text,
  first_sig text,
  attempts integer not null default 0,
  last_error text,
  checked_at timestamp with time zone,
  created_at timestamp with time zone not null default now(),
  constraint wallet_roots_status check (status in ('pending', 'resolved', 'whitelisted', 'unknown', 'failed'))
);
create index if not exists wallet_roots_root_idx on wallet_roots (root) where root is not null;
create index if not exists wallet_roots_status_idx on wallet_roots (status, checked_at);

create table if not exists account_links (
  user_lo uuid not null,
  user_hi uuid not null,
  weight smallint not null default 0,
  linked boolean not null default false,
  evidence jsonb not null default '[]'::jsonb,
  first_at timestamp with time zone not null default now(),
  linked_at timestamp with time zone,
  updated_at timestamp with time zone not null default now(),
  constraint account_links_user_lo_user_hi_pk primary key (user_lo, user_hi),
  constraint account_links_order check (user_lo < user_hi)
);
create index if not exists account_links_hi_idx on account_links (user_hi);

create table if not exists integrity_flags (
  id bigserial primary key,
  rule text not null,
  detector text not null,
  subject_kind text not null,
  subject_id text not null,
  side text not null,
  window_key text not null,
  season_id text,
  user_ids uuid[] not null,
  guild_id uuid,
  status text not null default 'open',
  evidence jsonb not null default '{}'::jsonb,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  resolved_at timestamp with time zone,
  resolved_by uuid,
  resolution text,
  constraint integrity_flags_subject_kind check (subject_kind in ('user', 'guild', 'pair', 'group')),
  constraint integrity_flags_side check (side in ('killer', 'victim', 'self')),
  constraint integrity_flags_status check (status in ('open', 'dismissed', 'confirmed'))
);
-- A database that ran an earlier draft of this file has the subject check without 'group' (crowds): widen it.
do $$
begin
  if exists (select 1 from pg_constraint where conname = 'integrity_flags_subject_kind' and conrelid = 'integrity_flags'::regclass
             and pg_get_constraintdef(oid) not like '%group%') then
    alter table integrity_flags drop constraint integrity_flags_subject_kind;
    alter table integrity_flags add constraint integrity_flags_subject_kind check (subject_kind in ('user', 'guild', 'pair', 'group'));
  end if;
end $$;
create unique index if not exists integrity_flags_window_idx on integrity_flags (rule, subject_id, window_key);
create index if not exists integrity_flags_status_idx on integrity_flags (status, created_at);
create index if not exists integrity_flags_guild_idx on integrity_flags (guild_id) where guild_id is not null;

create table if not exists user_sanctions (
  id bigserial primary key,
  user_id uuid not null,
  kind text not null,
  scope text not null,
  season_id text,
  reason text not null,
  until timestamp with time zone,
  source text not null,
  by uuid,
  flag_id bigint,
  at timestamp with time zone not null default now(),
  revoked_at timestamp with time zone,
  revoked_by uuid,
  revoke_note text,
  appeal_id bigint,
  constraint user_sanctions_kind check (kind in ('warn', 'strike', 'chat_hide', 'chat_mute', 'chat_shadow', 'chat_ban', 'name_reset', 'reports_ignored', 'no_points', 'no_prize', 'ban')),
  constraint user_sanctions_scope check (scope in ('chat', 'season', 'account')),
  constraint user_sanctions_source check (source in ('auto', 'admin'))
);
create index if not exists user_sanctions_user_idx on user_sanctions (user_id, at);
create index if not exists user_sanctions_live_idx on user_sanctions (kind, user_id) where revoked_at is null;

create table if not exists sanction_appeals (
  id bigserial primary key,
  sanction_id bigint not null,
  user_id uuid not null,
  text text not null,
  status text not null default 'open',
  at timestamp with time zone not null default now(),
  decided_at timestamp with time zone,
  decided_by uuid,
  decision text,
  constraint sanction_appeals_status check (status in ('open', 'upheld', 'granted'))
);
create unique index if not exists sanction_appeals_sanction_idx on sanction_appeals (sanction_id);
create index if not exists sanction_appeals_status_idx on sanction_appeals (status, at);

create table if not exists replay_pins (
  match_id uuid not null,
  reason text not null,
  ref text not null default '',
  until timestamp with time zone,
  by uuid,
  at timestamp with time zone not null default now(),
  constraint replay_pins_match_id_reason_ref_pk primary key (match_id, reason, ref),
  constraint replay_pins_reason check (reason in ('flag', 'weekly', 'admin'))
);
create index if not exists replay_pins_until_idx on replay_pins (until);

create table if not exists spoils_faucet (
  user_id uuid not null,
  season_id text not null,
  received_base bigint not null default 0,
  idos_spent_base bigint not null default 0,
  pool_skipped_base bigint not null default 0,
  updated_at timestamp with time zone not null default now(),
  constraint spoils_faucet_user_id_season_id_pk primary key (user_id, season_id),
  constraint spoils_faucet_nonneg check (received_base >= 0 and idos_spent_base >= 0 and pool_skipped_base >= 0)
);

commit;

-- Columns of the hot tables in transactions of their own: each holds its table only for the catalog
-- change (no rewrite: nullable or constant-default columns, PostgreSQL ≥ 11).
begin;
set local lock_timeout = '2s';
alter table raid_exits add column if not exists telemetry jsonb;
commit;

begin;
set local lock_timeout = '2s';
alter table users add column if not exists session_epoch integer not null default 0;
alter table users add column if not exists payout_dest text;
alter table users add column if not exists payout_dest_at timestamp with time zone;
-- NOT VALID: no scan of users under this lock; the scan is the VALIDATE below, which takes only SHARE UPDATE
-- EXCLUSIVE (reads and writes go on). Added once: a re-run finds it and leaves it.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'users_payout_dest_kind' and conrelid = 'users'::regclass) then
    alter table users add constraint users_payout_dest_kind check (payout_dest is null or payout_dest ~ '^(sol|idos):.+$') not valid;
  end if;
end $$;
commit;

begin;
set local lock_timeout = '2s';
alter table users validate constraint users_payout_dest_kind;
commit;

begin;
set local lock_timeout = '2s';
alter table replay_chunks alter column data drop not null;
commit;
