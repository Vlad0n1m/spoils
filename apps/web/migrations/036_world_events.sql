-- Hex world: resource events and the resource ledger (WP-10, docs/HEX_WORLD_PLAN.md; docs/HEX_WORLD.md §9;
-- docs/GUILD_SEASON_RULES.md P-4, P-5, §4.3; rules book packages/shared/src/resource-events.ts):
--   world_events      one row per tile cycle that has a main event (HW §9.2, §9.10): a resource event (oil, water,
--                     convoy, scrap, crash, vault, lab) or an event boss (warden, foreman, commander). The planner
--                     (cron world-event-plan, lib/world/event-planner.ts) writes it in [T0 − 20 min; T0 − 5 min) of
--                     the cycle under `insert … on conflict do nothing` (world_events_tile_cycle): PLANNED → DONE
--                     (the room's summary: DEPLETED / EXPIRED kept in end_state) or VOID (a room crash, a plan the
--                     room skipped). seed_hash = sha256(r) is published with the plan, r (`seed`) after DONE
--                     (GET /api/world/events/<id>). summary: {plan: the planner's inputs (H, Gd, budgets), ledger:
--                     the room's EventLedger at DONE (rounds, sides, pairs, hits)}. contested — some side of it was
--                     contested at DONE (the season changelog's events per server, lib/season/public-log.ts).
--   world_event_participants  one row per side of a done event (HW §9.4, §9.11): units minted to it, its holders,
--                     the PvP damage it exchanged in the zone + 800 px (qualifying shooters only, GS P-4 p. 5) and
--                     `contested` — contestedFor(G, hits, rivals) decided by W at DONE (DonatedUnit.contested).
--   resource_units    the only book of resources (HW §9.9): one row per unit, key (event_id, seq), seq 1…cap in
--                     the order of the grants. `match_id` — the room where the unit is while state = 'in_raid'. The
--                     transitions are guarded UPDATEs (mint upsert, hop A → B, exit → in_stash, death `break`, room
--                     end `mia` / `expire`, room crash `void`, donation `donated`, the market `listed`, the guild
--                     storage `guild_store` — that one sets clean = false forever, GS §4.5). acq — the chain of
--                     hand-overs from the mint (P-4 p. 2), ground — some step picked it up from the ground (A-8),
--                     tk / tv / tg / kid — the last corpse_kill (P-5). Event invariant: Σ states = count(*) ≤ cap.
--   resource_listings the player market's resource lots (HW §9.8 «лот 5–100 единиц одного def», RES_MARKET; WP-10):
--                     a lot names `units` in_stash units of one def of its seller; they go `listed` with listing_id = the
--                     lot, back to in_stash on a cancel / expiry, to the buyer's stash on the verified payment (clean =
--                     false: a bought unit never scores, GS P-4 p. 2). Same rails as spoils_listings (reserve → SPOILS
--                     intent `p2p_res` → grant, lib/p2p/resource-lots.ts).
--   resource_unit_events  the book's journal (HW §9.11 «каждая seq: выдача, match_id, цепочка acq, судьба»): one row per
--                     move of a unit next to its guarded UPDATE (mint, mint_late, hop, extract, break, expire, mia, void,
--                     donate, list, delist, buy; lib/world/resource-journal.ts), UNIQUE (event_id, seq, reason, ref_id) —
--                     a replayed move journals once. Its own table: item_events is the journal of unique items (items rows,
--                     the item_state enum) and its nightly checks compare it with items.
--   resource_stash_v  the book seen as stashes (HW §9.9 «группировка по владельцу, def, зачётности, сроку»): per owner, def,
--                     state (in_stash / listed), whether the units are the owner's own (`own`: extracted by him for the
--                     guild they were minted to, passed only inside it, never in the storage — the static half of P-4
--                     p. 1–2) and their donate deadline (`deadline_at`, P-4 p. 4: the end of the extract's season week +
--                     DONATE_GRACE_MS, by the season in force now — as donateDeadline; null without a seasons row), with
--                     units, BP and the first / last extract. The event's contest is judged by lib/guild/donate.ts.
--   economy_params    event_density (1): RES_PLAN.DENSITY, read by the planner from the next planning hour.
-- No FK between packages (plan §0.2): event, user, guild and match ids are checked by code and the nightly
-- invariants (lib/admin/invariants/resources.ts).
--
-- Names match the Drizzle schema (block `// --- WP-10 ---`), so `pnpm --filter web db:push` shows no diff
-- afterwards (the view is declared `.existing()` there: drizzle-kit neither creates nor drops it). Extending only: new
-- tables, a view (its new column `deadline_at` comes last, so `create or replace` keeps working), a parameter row.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/036_world_events.sql
begin;
set local lock_timeout = '2s';

create table if not exists world_events (
  id uuid primary key,
  world_id text not null,
  tile_key text not null,
  tile_cycle integer not null,
  tier smallint not null,
  kind text not null,
  state text not null default 'PLANNED',
  starts_at timestamp with time zone not null,
  ends_at timestamp with time zone not null,
  cap integer not null default 0,
  minted integer not null default 0,
  contested boolean not null default false,
  seed_hash text not null,
  seed text,
  match_id uuid,
  end_state text,
  summary jsonb not null default '{}'::jsonb,
  created_at timestamp with time zone not null default now(),
  done_at timestamp with time zone,
  constraint world_events_state check (state in ('PLANNED', 'ANNOUNCED', 'ACTIVE', 'DEPLETED', 'EXPIRED', 'VOID', 'DONE')),
  constraint world_events_kind check (kind in ('oil', 'water', 'convoy', 'scrap', 'crash', 'vault', 'lab', 'warden', 'foreman', 'commander')),
  constraint world_events_cap check (cap >= 0 and minted >= 0 and minted <= cap)
);
create unique index if not exists world_events_tile_cycle on world_events (world_id, tile_key, tile_cycle);
create index if not exists world_events_world_starts_idx on world_events (world_id, starts_at);
create index if not exists world_events_open_idx on world_events (state, ends_at) where state not in ('DONE', 'VOID');

create table if not exists world_event_participants (
  event_id uuid not null,
  side text not null,
  guild_id uuid,
  units integer not null default 0,
  holders integer not null default 0,
  dmg_dealt integer not null default 0,
  dmg_taken integer not null default 0,
  contest_dmg integer not null default 0,
  contested boolean not null default false,
  quota_at_ms integer,
  first_unit_at_ms integer,
  last_in_zone_at_ms integer,
  constraint world_event_participants_event_id_side_pk primary key (event_id, side)
);
create index if not exists world_event_participants_guild_idx on world_event_participants (guild_id, event_id) where guild_id is not null;

create table if not exists resource_units (
  event_id uuid not null,
  seq integer not null,
  world_id text not null,
  def text not null,
  w smallint not null,
  state text not null,
  match_id uuid,
  minted_to uuid not null,
  mint_guild uuid,
  mint_entry uuid,
  minted_at timestamp with time zone not null default now(),
  acq text[] not null default '{mint}'::text[],
  ground boolean not null default false,
  tk uuid,
  tv uuid,
  tg uuid,
  kid text,
  owner uuid,
  extracted_by uuid,
  extracted_guild_id uuid,
  extracted_entry uuid,
  extracted_at timestamp with time zone,
  clean boolean not null default true,
  donation_id bigint,
  listing_id uuid,
  end_reason text,
  updated_at timestamp with time zone not null default now(),
  constraint resource_units_event_id_seq_pk primary key (event_id, seq),
  constraint resource_units_state check (state in ('in_raid', 'in_stash', 'listed', 'guild_store', 'donated', 'destroyed', 'void')),
  constraint resource_units_seq check (seq >= 1),
  constraint resource_units_end_reason check (end_reason is null or end_reason in ('break', 'mia', 'expire', 'void', 'fuel', 'hop_dropped'))
);
create index if not exists resource_units_room_idx on resource_units (match_id) where state = 'in_raid';
-- A stash's units, in_stash and on the market: the donation, the lot's pick and GET /api/stash (resource_stash_v reads
-- both states — a partial index of in_stash alone left that view a sequential scan of the whole book on every stash
-- read). The earlier in_stash-only index of this migration (never shipped) goes.
drop index if exists resource_units_owner_idx;
create index if not exists resource_units_holder_idx on resource_units (owner, def) where state in ('in_stash', 'listed');
create index if not exists resource_units_event_state_idx on resource_units (event_id, state);
create index if not exists resource_units_donation_idx on resource_units (donation_id) where donation_id is not null;
create index if not exists resource_units_extracted_idx on resource_units (extracted_by, extracted_at) where extracted_by is not null;
-- The trophies (P-5: units taken from a body, tg = the killer's guild): the A-5 feeder loader reads them by guild and
-- week at every event's DONE (lib/integrity/event-done.ts) — without it each DONE scanned the whole book.
create index if not exists resource_units_trophy_idx on resource_units (tg, extracted_at) where tg is not null;

create table if not exists resource_listings (
  id uuid primary key,
  seller_id uuid not null,
  def text not null,
  units integer not null,
  bp integer not null,
  price_spoils bigint not null,
  status text not null default 'active',
  reserve_n integer not null default 0,
  reserved_by uuid,
  reserved_until timestamp with time zone,
  intent_id uuid,
  buyer_id uuid,
  created_at timestamp with time zone not null default now(),
  expires_at timestamp with time zone not null,
  closed_at timestamp with time zone,
  constraint resource_listings_status check (status in ('active', 'sold', 'cancelled', 'expired')),
  constraint resource_listings_units check (units >= 5 and units <= 100),
  constraint resource_listings_price check (price_spoils > 0)
);
create index if not exists resource_listings_browse_idx on resource_listings (status, def, price_spoils);
create index if not exists resource_listings_seller_idx on resource_listings (seller_id, status);
create index if not exists resource_units_listing_idx on resource_units (listing_id) where listing_id is not null;

create table if not exists resource_unit_events (
  id bigserial primary key,
  event_id uuid not null,
  seq integer not null,
  from_state text,
  to_state text not null,
  user_id uuid,
  match_id uuid,
  reason text not null,
  ref_id text not null,
  acq text[],
  at timestamp with time zone not null default now(),
  constraint resource_unit_events_reason check (reason in ('mint', 'mint_late', 'hop', 'extract', 'break', 'expire', 'mia', 'void', 'donate', 'list', 'delist', 'buy'))
);
create unique index if not exists resource_unit_events_once on resource_unit_events (event_id, seq, reason, ref_id);
create index if not exists resource_unit_events_hop_idx on resource_unit_events (ref_id) where reason in ('hop', 'mint_late');

-- The season in force now as lib/season/config.ts pickSeason reads it (the latest started, else the first), and the
-- deadline rule of donateDeadline (SEASON_RULES.LENGTH_DAYS 100, WEEK_DAYS 7, DONATE_GRACE_MS 24 h; the web test
-- `resource_stash_v deadline_at = donateDeadline` keeps the two equal).
create or replace view resource_stash_v as
  with s as (
    select starts_at from seasons
    order by (starts_at <= now()) desc,
      case when starts_at <= now() then -extract(epoch from starts_at) else extract(epoch from starts_at) end, id
    limit 1
  ),
  u as (
    select r.owner, r.def, r.state, r.w, r.extracted_at,
      (r.extracted_by = r.owner and r.mint_guild is not null and r.mint_guild = r.extracted_guild_id and r.acq <@ '{mint,pass}'::text[] and r.clean) as own,
      case
        when s.starts_at is null or r.extracted_at is null then null
        when r.extracted_at < s.starts_at then s.starts_at - interval '1 millisecond'
        when r.extracted_at >= s.starts_at + interval '100 days' then s.starts_at + interval '100 days' + interval '24 hours'
        else least(
          s.starts_at + (floor(extract(epoch from (r.extracted_at - s.starts_at)) / 604800) + 1) * interval '7 days',
          s.starts_at + interval '100 days') + interval '24 hours'
      end as deadline_at
    from resource_units r left join s on true
    where r.state in ('in_stash', 'listed') and r.owner is not null
  )
  select owner, def, state, own,
    count(*)::int as units, coalesce(sum(w), 0)::int as bp, min(extracted_at) as first_extracted_at, max(extracted_at) as last_extracted_at,
    deadline_at
  from u
  group by owner, def, state, own, deadline_at;

insert into economy_params (key, value) values ('event_density', '1'::jsonb) on conflict (key) do nothing;

commit;
