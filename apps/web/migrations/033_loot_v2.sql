-- Loot v2 on the Steppe (WP-3, docs/HEX_WORLD_PLAN.md; docs/HEX_WORLD.md §10; docs/GUILD_SEASON_RULES.md P-2):
--   items.found_by / found_entry_id / found_tier / found_at / found_world / mint_class
--                                   the find record of a unique the game created in a raid (budget mint or
--                                   Worn field find): first human to pick it up, that session, the room's tier
--                                   (the Steppe: STEPPE_BUDGET.TIER), when, which world ('steppe' until the
--                                   hexes), and its class fixed at the first pick-up ('tradable' | 'worn').
--                                   Written once at the extract that creates the row (lib/inventory/raids.ts).
--   items.scored_at                 season points took the find's value (GS P-2): one uid scores once ever.
--   items.clean                     false once an item went through a guild store (GS §4.5; WP-12 writes it).
--   items_found_day_idx             the daily soft cap of tradable finds (BUDGET.DAILY_TRADABLE_SOFT_CAP) per
--                                   finder and UTC day, read at every extract with a find.
--   items_found_tier_idx            the regulator's M (RV of mints by found_tier over 7 days, economy-daily).
--   item_events_destroyed_at_idx    the regulator's D (tradable items destroyed over 7 days).
--   raids.legendary_token           raids/open gave this room the right to one legendary (at most
--                                   BUDGET.LEGENDARY_PER_SERVER_DAY legendaries a UTC day: a room that ended without
--                                   one gives its token back, lib/inventory/world.ts); a replay returns the same token.
--   raids_legendary_day_idx         the count of today's tokens under the day's advisory lock.
--   spoils_price_samples            the SPOILS price once a minute (cron spoils-price): the intent price guard
--                                   (min of spot, TWAP 30 min, TWAP 6 h; pause on a jump; SHOP_GUARD.INTENT).
--   economy_param_log               every automatic step of a public economy parameter (mint_mult by tier,
--                                   autosell): the public "Economy changes" journal (HW §10.15).
--   economy_params mint_mult_t1..t4 the regulator's multipliers, 1 until the first daily step.
--   item_origin 'mint'              the origin of every unique the game creates from loot v2 on.
--   pass_unlocks_source + 'cr'      a CR cosmetic bought from the trader (HW §10.11).
--   users.spray / kill_banner       the worn kill-feed spray and banner (CR cosmetics; equip like the title).
--
-- Data (the old economy closes, HW §10.3), in a transaction of its own, idempotent:
--   CR lots: active / pending player lots → cancelled, the item back to the seller's stash (reason
--   v2_market_closed); treasury lots → cancelled and the item destroyed (v2_pool_closed).
--   The lost pool and the treasury: every lost_pool / treasury item → destroyed (v2_pool_closed).
--   The SOL escrow: every onchain item → destroyed (v2_devnet_closed; devnet assets, no value).
--   ALPHA LOOT finds (origin 'alpha') → bound (red-team: 38 unbound in 7 stashes), and the Raider kit's items
--   bought before loot v2 → bound (decision 22, HW §10.14; found by their store grant); a P2P lot of one that
--   no payment holds is cancelled first. Each bound item gets an item_events row (reason v2_alpha_bound /
--   v2_kit_bound), so the journal is the migration's list; NOTICE prints the counts. A lot a payment holds
--   is left alone (its grant moves it to the buyer); re-running the migration binds it then.
--
-- Extending only (plan §0.2): new nullable columns and tables, indexes, parameter rows; the data steps change
-- item states the new web never writes again (lost_pool, treasury, onchain). Names match the Drizzle schema
-- (blocks `// --- WP-3 ---`), so `pnpm --filter web db:push` shows no diff afterwards.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/033_loot_v2.sql

-- An enum value cannot be used in the transaction that adds it: on its own, before everything else.
alter type item_origin add value if not exists 'mint';

begin;
set local lock_timeout = '2s';

alter table items add column if not exists found_by uuid;
alter table items add column if not exists found_entry_id uuid;
alter table items add column if not exists found_tier smallint;
alter table items add column if not exists found_at timestamptz;
alter table items add column if not exists found_world text;
alter table items add column if not exists mint_class text;
alter table items add column if not exists scored_at timestamptz;
alter table items add column if not exists clean boolean not null default true;
do $$ begin
  alter table items add constraint items_mint_class check (mint_class is null or mint_class in ('tradable', 'worn'));
exception when duplicate_object then null;
end $$;

alter table raids add column if not exists legendary_token text;

-- The CR cosmetics a player wears besides the title (HW §10.11): a kill-feed spray and a kill-feed banner
-- (ids of @extract/shared COSMETICS, NULL = none; set only through POST /api/quests/equip).
alter table users add column if not exists spray text;
alter table users add column if not exists kill_banner text;

create table if not exists spoils_price_samples (
  id bigserial primary key,
  at timestamptz not null default now(),
  usd_per_spoils double precision not null,
  source text not null,
  constraint spoils_price_samples_price check (usd_per_spoils > 0)
);

create table if not exists economy_param_log (
  id bigserial primary key,
  key text not null,
  from_value jsonb,
  to_value jsonb not null,
  reason text not null,
  data jsonb,
  at timestamptz not null default now()
);

-- CR cosmetics (HW §10.11) are owned through pass_unlocks rows of source 'cr'.
alter table pass_unlocks drop constraint if exists pass_unlocks_source;
alter table pass_unlocks add constraint pass_unlocks_source
  check (source in ('pass', 'trophy', 'invite', 'donation', 'seeker', 'skr', 'store', 'cr'));

insert into economy_params (key, value) values
  ('mint_mult_t1', '1'::jsonb), ('mint_mult_t2', '1'::jsonb), ('mint_mult_t3', '1'::jsonb), ('mint_mult_t4', '1'::jsonb)
on conflict (key) do nothing;

commit;

-- Indexes in a transaction of their own (items and item_events are the busiest tables).
begin;
set local lock_timeout = '2s';

create index if not exists items_found_day_idx on items (found_by, found_at) where mint_class = 'tradable';
create index if not exists items_found_tier_idx on items (found_tier, found_at) where found_tier is not null;
create index if not exists item_events_destroyed_at_idx on item_events (at) where to_state = 'destroyed';
create index if not exists raids_legendary_day_idx on raids (started_at) where legendary_token is not null;
create index if not exists spoils_price_samples_at_idx on spoils_price_samples (at);
create index if not exists economy_param_log_key_at_idx on economy_param_log (key, at);

commit;

-- The old economy closes (HW §10.3). Every step is guarded by the state it moves from: a re-run moves nothing.
begin;
set local lock_timeout = '2s';

do $$
declare
  n_lots int; n_npc int; n_pool int; n_chain int; n_p2p int; n_alpha int; n_kit int;
begin
  -- CR lots of players: cancelled, the item back to its seller.
  with lots as (
    select l.id, l.item_id, l.seller_id from listings l
    where l.status in ('active', 'pending') and l.seller_id is not null for update of l
  ), closed as (
    update listings l set status = 'cancelled', closed_at = now() from lots where l.id = lots.id returning lots.*
  ), moved as (
    update items i set state = 'in_stash', owner_id = closed.seller_id, version = i.version + 1, updated_at = now()
    from closed where i.id = closed.item_id and i.state = 'listed'
    returning i.id, closed.id as lot_id, closed.seller_id, i.durability
  ), ev as (
    insert into item_events (item_id, from_state, to_state, from_owner, to_owner, reason, ref_id, durability)
    select id, 'listed', 'in_stash', seller_id, seller_id, 'v2_market_closed', lot_id::text, durability from moved
    on conflict do nothing returning 1
  )
  select count(*) into n_lots from ev;

  -- Treasury (NPC) lots: cancelled, the item destroyed with the pool.
  with lots as (
    select l.id, l.item_id from listings l where l.status in ('active', 'pending') and l.seller_id is null for update of l
  ), closed as (
    update listings l set status = 'cancelled', closed_at = now() from lots where l.id = lots.id returning lots.*
  ), moved as (
    update items i set state = 'destroyed', owner_id = null, match_id = null, loadout_id = null, version = i.version + 1, updated_at = now()
    from closed where i.id = closed.item_id and i.state = 'listed'
    returning i.id, i.durability
  ), ev as (
    insert into item_events (item_id, from_state, to_state, reason, ref_id, durability)
    select id, 'listed', 'destroyed', 'v2_pool_closed', 'migration-033', durability from moved
    on conflict do nothing returning 1
  )
  select count(*) into n_npc from ev;

  -- The lost pool and the treasury.
  with old as (
    select id, state from items where state in ('lost_pool', 'treasury') for update
  ), moved as (
    update items i set state = 'destroyed', owner_id = null, match_id = null, loadout_id = null, version = i.version + 1, updated_at = now()
    from old where i.id = old.id
    returning i.id, old.state as from_state, i.durability
  ), ev as (
    insert into item_events (item_id, from_state, to_state, reason, ref_id, durability)
    select id, from_state, 'destroyed', 'v2_pool_closed', 'migration-033', durability from moved
    on conflict do nothing returning 1
  )
  select count(*) into n_pool from ev;

  -- The SOL escrow's devnet items.
  with old as (
    select id, owner_id from items where state = 'onchain' for update
  ), moved as (
    update items i set state = 'destroyed', owner_id = null, match_id = null, loadout_id = null, version = i.version + 1, updated_at = now()
    from old where i.id = old.id
    returning i.id, old.owner_id, i.durability
  ), ev as (
    insert into item_events (item_id, from_state, to_state, from_owner, reason, ref_id, durability)
    select id, 'onchain', 'destroyed', owner_id, 'v2_devnet_closed', 'migration-033', durability from moved
    on conflict do nothing returning 1
  )
  select count(*) into n_chain from ev;

  -- Items to bind: ALPHA LOOT finds (v2_alpha_bound) and the Raider kit's items bought before loot v2
  -- (v2_kit_bound; decision 22, HW §10.14 — new purchases come bound from lib/store/grant.ts). A kit
  -- item is known by its store grant: an item_events 'grant' row with ref 'store:<intent>' of a 'store'
  -- intent for the product raider_kit (ref_id 'raider_kit.<request>').
  create temporary table v2_bind on commit drop as
    select i.id, 'v2_alpha_bound'::text as why from items i
    where i.origin = 'alpha' and not i.bound and i.state <> 'destroyed'
    union all
    select i.id, 'v2_kit_bound' from items i
    where i.origin = 'primary_sale' and not i.bound and i.state <> 'destroyed'
      and exists (
        select 1 from item_events e join spoils_intents si on e.ref_id = 'store:' || si.id::text
        where e.item_id = i.id and e.reason = 'grant' and si.reason = 'store' and split_part(si.ref_id, '.', 1) = 'raider_kit');

  -- P2P lots of those items that no payment holds: cancelled, the item back to the seller's stash.
  with lots as (
    select l.id, l.item_id, l.seller_id from spoils_listings l join items i on i.id = l.item_id
    where l.status = 'active' and i.id in (select id from v2_bind) and not i.bound
      and not (l.reserved_by is not null and (l.reserved_until > now() or exists (
        select 1 from spoils_intents si where si.id = l.intent_id
          and (si.status = 'paid' or (si.status = 'pending' and si.last_signature is not null)))))
    for update of l
  ), closed as (
    update spoils_listings l set status = 'cancelled', closed_at = now() from lots where l.id = lots.id returning lots.*
  ), moved as (
    update items i set state = 'in_stash', version = i.version + 1, updated_at = now()
    from closed where i.id = closed.item_id and i.state = 'listed'
    returning i.id, closed.id as lot_id, closed.seller_id, i.durability
  ), ev as (
    insert into item_events (item_id, from_state, to_state, from_owner, to_owner, reason, ref_id, durability)
    select id, 'listed', 'in_stash', seller_id, seller_id, 'p2p_cancel', lot_id::text, durability from moved
    on conflict do nothing returning 1
  )
  select count(*) into n_p2p from ev;

  -- Those items → bound (not those still on a P2P lot a payment holds). The journal row is the list.
  with old as (
    select i.id, i.state, i.owner_id, i.durability, b.why from items i join v2_bind b on b.id = i.id
    where not i.bound and i.state <> 'destroyed'
      and not exists (select 1 from spoils_listings l where l.item_id = i.id and l.status = 'active')
    for update of i
  ), moved as (
    update items i set bound = true, version = i.version + 1, updated_at = now() from old where i.id = old.id
    returning i.id, old.state, old.owner_id, old.durability, old.why
  ), ev as (
    insert into item_events (item_id, from_state, to_state, from_owner, to_owner, reason, ref_id, durability)
    select id, state, state, owner_id, owner_id, why, 'migration-033', durability from moved
    on conflict do nothing returning reason
  )
  select count(*) filter (where reason = 'v2_alpha_bound'), count(*) filter (where reason = 'v2_kit_bound') into n_alpha, n_kit from ev;

  raise notice '033 loot v2: CR lots back to sellers %, treasury lots destroyed %, pool / treasury destroyed %, onchain destroyed %, alpha / kit P2P lots cancelled %, alpha items bound %, Raider kit items bound %',
    n_lots, n_npc, n_pool, n_chain, n_p2p, n_alpha, n_kit;
end $$;

commit;
