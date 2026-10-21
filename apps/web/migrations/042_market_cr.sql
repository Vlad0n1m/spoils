-- Player market lots priced in CR or in SPOILS (pivot 21.10, docs/SPOILS_ECONOMY_V2.md «Рынок»): additive only.
--   spoils_listings.currency, resource_listings.currency  `spoils` (the wallet-to-wallet rails, every lot before this
--                          migration) or `cr` (bought at once on the CR ledger: the buyer pays the price, the seller gets
--                          the price − MARKET.FEE_BPS, the fee is burned; lib/p2p/cr.ts). price_spoils keeps its name and
--                          holds the price in the lot's currency.
-- Idempotent: safe to run again; the running web build keeps working (a new column with a default).
begin;
alter table spoils_listings add column if not exists currency text not null default 'spoils';
alter table resource_listings add column if not exists currency text not null default 'spoils';
do $$ begin
  alter table spoils_listings add constraint spoils_listings_currency check (currency in ('spoils', 'cr'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table resource_listings add constraint resource_listings_currency check (currency in ('spoils', 'cr'));
exception when duplicate_object then null; end $$;
commit;
