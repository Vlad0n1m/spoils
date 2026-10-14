-- Guild base and membership (WP-12, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md §4–§5; rules book
-- packages/shared/src/guild-base.ts):
--   guild_bases           one row per guild: the base level (1..8, BASE.LEVELS), never lowered; created with the
--                         guild (and here for every live guild).
--   guild_base_store      the base store: BP by resource (B-2: donations, WP-10), spent by upgrades (B-3) and
--                         burnt as ration fuel (B-5). Hundredths of BP (a ration burns 0.25 BP of oil).
--   guild_donations       one row per donation (WP-10 writes them: POST /api/guild/base/donate, requestId
--                         idempotent per user); the base tab reads them.
--   guild_base_log        the journal the whole guild sees: upgrades, rations, storage deposits / withdrawals,
--                         donations (WP-10), with the actor and the details.
--   guild_rations         one ration per user and UTC day (B-4): the kit, the oil it burnt.
--   guild_storage         the shared storage (B-6): a unique item (items.state 'guild_store', owner NULL) or a
--                         stack of a def (one row per guild and def). An item that went through it is
--                         items.clean = false forever (GS §4.5, P-2).
--   guild_member_history  one row per membership span (the rules book's MembershipSpan: user_id, guild_id,
--                         joined_at, ended_at, "end" = left | kicked | disbanded; open while ended_at is NULL;
--                         `reason` — recruit_term, merge, account_deleted). The web's scoreHolders /
--                         prizeHolders (lib/guild/holders.ts) and WP-13's integrity adapter read it. Backfilled
--                         with an open span for every current member.
--   guild_pending_actions a kick, leader transfer or disband waiting for an officer's veto (M-5, M-6, the top-10
--                         delay after T−21): run_at, then done / cancelled / void.
--   guild_tag_holds       M-7: tags of guilds with season points held until Final + 90 days (`until`), prize
--                         winners' tags forever (until NULL, WP-16 writes them).
--   guild_designs         B-7: the designs a guild owns (bought in the store for SPOILS by the leader or an officer;
--                         the catalog: packages/shared/src/guild-designs.ts).
--   guild_slots           B-7: the design worn in each cosmetic slot its base level opened (one per guild and slot).
--   guild_cosmetic_orders B-7 and the workshop (GS §4.6): a design purchase or a skin print waiting for its SPOILS
--                         payment intent (reason guild_design / guild_print, ref = the order id); a print holds the
--                         BP it took from the base store (`spend`) and gives it back when the intent dies unpaid.
--   guild_top10_marks     M-6: guilds that placed in the board's top 10 this season (first and last time, best
--                         place): "a guild ever in the top 10 cannot disband until Final".
--   pass_unlocks_source + 'workshop'  a skin printed in a guild workshop for its member (bound to them).
--   guild_members.recruit_since   M-2: set while the member sits on a recruit seat (joined below level 10 with the
--                         20 main seats full); cleared when a main seat frees; the 21-day term counts from it.
--   item_state 'guild_store'      a unique lying in a guild storage.
--   economy_params base_cost_scale (1) and released_resources (JSON null = the release schedule of
--                         RES_EVENTS.PHASE_FROM_DAY; an object {resource: ISO time} holds a phase back or opens it
--                         early — a public changelog line on every edit, GS §8.7).
-- No FK between packages (plan §0.2): guild ids, user ids and item ids are checked by code and the nightly
-- invariants (lib/admin/invariants/guild-base.ts).
--
-- Names match the Drizzle schema (block `// --- WP-12 ---`), so `pnpm --filter web db:push` shows no diff
-- afterwards. Extending only: new tables, a nullable column, an enum value, wider CHECKs, parameter rows, a backfill.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/038_guild_base.sql

-- An enum value cannot be used in the transaction that adds it: on its own, before everything else.
alter type item_state add value if not exists 'guild_store';

begin;
set local lock_timeout = '2s';

create table if not exists guild_bases (
  guild_id uuid primary key,
  level smallint not null default 1,
  created_at timestamp with time zone not null default now(),
  upgraded_at timestamp with time zone,
  constraint guild_bases_level check (level between 1 and 8)
);

create table if not exists guild_base_store (
  guild_id uuid not null,
  resource text not null,
  bp numeric(14, 2) not null default 0,
  updated_at timestamp with time zone not null default now(),
  constraint guild_base_store_guild_id_resource_pk primary key (guild_id, resource),
  constraint guild_base_store_bp check (bp >= 0),
  constraint guild_base_store_resource check (resource in ('oil', 'water', 'provisions', 'scrap', 'electronics', 'gold', 'serum'))
);

create table if not exists guild_donations (
  id bigserial primary key,
  guild_id uuid not null,
  user_id uuid not null,
  request_id text not null,
  resource text not null,
  units integer not null,
  bp numeric(14, 2) not null,
  at timestamp with time zone not null default now(),
  constraint guild_donations_units check (units > 0 and bp >= 0)
);
create unique index if not exists guild_donations_request_idx on guild_donations (user_id, request_id);
create index if not exists guild_donations_guild_idx on guild_donations (guild_id, at);

create table if not exists guild_base_log (
  id bigserial primary key,
  guild_id uuid not null,
  user_id uuid,
  kind text not null,
  data jsonb not null default '{}'::jsonb,
  at timestamp with time zone not null default now(),
  constraint guild_base_log_kind check (kind in ('upgrade', 'ration', 'deposit', 'withdraw', 'donate', 'design', 'equip', 'print'))
);
-- A database that ran an earlier draft of this file (before design / equip / print): the same check, rebuilt.
alter table guild_base_log drop constraint if exists guild_base_log_kind;
alter table guild_base_log add constraint guild_base_log_kind
  check (kind in ('upgrade', 'ration', 'deposit', 'withdraw', 'donate', 'design', 'equip', 'print'));
create index if not exists guild_base_log_guild_idx on guild_base_log (guild_id, id);
create index if not exists guild_base_log_take_idx on guild_base_log (user_id, at) where kind = 'withdraw';

create table if not exists guild_rations (
  user_id uuid not null,
  day date not null,
  guild_id uuid not null,
  kit text not null,
  oil_bp numeric(8, 2) not null,
  at timestamp with time zone not null default now(),
  constraint guild_rations_user_id_day_pk primary key (user_id, day)
);
create index if not exists guild_rations_guild_idx on guild_rations (guild_id, day);

create table if not exists guild_storage (
  id bigserial primary key,
  guild_id uuid not null,
  item_id uuid,
  def_id text not null,
  qty integer not null default 1,
  deposited_by uuid,
  deposited_at timestamp with time zone not null default now(),
  constraint guild_storage_qty check (qty > 0 and (item_id is null or qty = 1))
);
create index if not exists guild_storage_guild_idx on guild_storage (guild_id);
create unique index if not exists guild_storage_item_idx on guild_storage (item_id) where item_id is not null;
create unique index if not exists guild_storage_stack_idx on guild_storage (guild_id, def_id) where item_id is null;

create table if not exists guild_member_history (
  id bigserial primary key,
  user_id uuid not null,
  guild_id uuid not null,
  joined_at timestamp with time zone not null,
  ended_at timestamp with time zone,
  "end" text,
  reason text,
  constraint guild_member_history_end check ("end" is null or "end" in ('left', 'kicked', 'disbanded')),
  constraint guild_member_history_closed check ((ended_at is null) = ("end" is null))
);
create unique index if not exists guild_member_history_open_idx on guild_member_history (user_id) where ended_at is null;
create index if not exists guild_member_history_guild_idx on guild_member_history (guild_id, joined_at);
create index if not exists guild_member_history_user_idx on guild_member_history (user_id, joined_at);

create table if not exists guild_pending_actions (
  id bigserial primary key,
  guild_id uuid not null,
  kind text not null,
  target_id uuid,
  actor_id uuid not null,
  created_at timestamp with time zone not null default now(),
  run_at timestamp with time zone not null,
  status text not null default 'pending',
  closed_at timestamp with time zone,
  closed_by uuid,
  constraint guild_pending_actions_kind check (kind in ('kick', 'transfer', 'disband')),
  constraint guild_pending_actions_status check (status in ('pending', 'done', 'cancelled', 'void'))
);
create index if not exists guild_pending_actions_guild_idx on guild_pending_actions (guild_id) where status = 'pending';
create index if not exists guild_pending_actions_due_idx on guild_pending_actions (run_at) where status = 'pending';

create table if not exists guild_tag_holds (
  tag text primary key,
  guild_id uuid not null,
  reason text not null,
  until timestamp with time zone,
  created_at timestamp with time zone not null default now(),
  constraint guild_tag_holds_reason check (reason in ('season', 'prize'))
);

create table if not exists guild_designs (
  guild_id uuid not null,
  design_id text not null,
  bought_by uuid,
  order_id uuid,
  at timestamp with time zone not null default now(),
  constraint guild_designs_guild_id_design_id_pk primary key (guild_id, design_id)
);

create table if not exists guild_slots (
  guild_id uuid not null,
  slot text not null,
  design_id text not null,
  set_by uuid,
  at timestamp with time zone not null default now(),
  constraint guild_slots_guild_id_slot_pk primary key (guild_id, slot),
  constraint guild_slots_slot check (slot in ('tag_color', 'emblem', 'flag', 'extract_anim', 'tag_frame', 'banner', 'base_look'))
);

create table if not exists guild_cosmetic_orders (
  id uuid primary key,
  guild_id uuid not null,
  user_id uuid not null,
  kind text not null,
  item_id text not null,
  target_id uuid,
  intent_id uuid not null,
  spend jsonb not null default '{}'::jsonb,
  status text not null default 'pending',
  created_at timestamp with time zone not null default now(),
  closed_at timestamp with time zone,
  constraint guild_cosmetic_orders_kind check (kind in ('design', 'print')),
  constraint guild_cosmetic_orders_status check (status in ('pending', 'done', 'returned'))
);
create unique index if not exists guild_cosmetic_orders_intent_idx on guild_cosmetic_orders (intent_id);
create index if not exists guild_cosmetic_orders_guild_idx on guild_cosmetic_orders (guild_id) where status = 'pending';

create table if not exists guild_top10_marks (
  season_id text not null,
  guild_id uuid not null,
  first_at timestamp with time zone not null,
  last_at timestamp with time zone not null,
  best_place smallint not null,
  constraint guild_top10_marks_season_id_guild_id_pk primary key (season_id, guild_id)
);

alter table pass_unlocks drop constraint if exists pass_unlocks_source;
alter table pass_unlocks add constraint pass_unlocks_source
  check (source in ('pass', 'trophy', 'invite', 'donation', 'seeker', 'skr', 'store', 'cr', 'workshop'));

alter table guild_members add column if not exists recruit_since timestamp with time zone;

insert into economy_params (key, value) values
  ('base_cost_scale', '1'::jsonb), ('released_resources', 'null'::jsonb)
on conflict (key) do nothing;

commit;

-- Backfill (idempotent): a base for every live guild, an open history span for every current member.
begin;
set local lock_timeout = '2s';

insert into guild_bases (guild_id, level, created_at)
select g.id, 1, g.created_at from guilds g where g.disbanded_at is null
on conflict (guild_id) do nothing;

insert into guild_member_history (user_id, guild_id, joined_at)
select m.user_id, m.guild_id, m.joined_at from guild_members m
where not exists (select 1 from guild_member_history h where h.user_id = m.user_id and h.ended_at is null);

commit;
