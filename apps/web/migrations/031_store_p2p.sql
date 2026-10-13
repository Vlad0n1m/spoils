-- SPOILS store and the player market in SPOILS (docs/SPOILS_ECONOMY_V2.md «Сделано: магазин», «Сделано:
-- рынок»; lib/store, lib/p2p). Both are paid through the payment rails of migration 029 (spoils_intents).
--   - pass_unlocks.source gets 'store': a cosmetic bought in the store (a name colour for now).
--   - spoils_listings: player lots priced in whole SPOILS. One active lot per item (partial unique
--     index); a buyer reserves a lot with a payment intent (reserve_n numbers the attempts, the intent
--     ref is `<lot id>.<reserve_n>`); the grant moves the item to the buyer once.
-- Store gear needs no table: the intent (reason 'store', ref `<product>.<request id>`) is the order, and
-- the grant writes the items (origin 'primary_sale', lock_raids 3) with item_events rows.
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/031_store_p2p.sql
begin;

alter table pass_unlocks drop constraint if exists pass_unlocks_source;
alter table pass_unlocks add constraint pass_unlocks_source check (source in ('pass', 'trophy', 'invite', 'donation', 'seeker', 'skr', 'store'));

create table if not exists spoils_listings (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null,
  seller_id uuid not null,
  template text not null,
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
  constraint spoils_listings_item_id_items_id_fk foreign key (item_id) references items (id),
  constraint spoils_listings_seller_id_users_id_fk foreign key (seller_id) references users (id),
  constraint spoils_listings_status check (status in ('active', 'sold', 'cancelled', 'expired')),
  constraint spoils_listings_price check (price_spoils > 0)
);
create unique index if not exists spoils_listings_one_open_item on spoils_listings (item_id) where status = 'active';
create index if not exists spoils_listings_status_template_price_idx on spoils_listings (status, template, price_spoils);
create index if not exists spoils_listings_seller_status_idx on spoils_listings (seller_id, status);

commit;
