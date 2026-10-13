-- SPOILS payment rails (src/lib/spoils-pay, docs/SPOILS_ECONOMY_V2.md «Платёжный слой»): one payment
-- intent per thing bought (unique reason + ref_id), its confirmation (a wallet transaction signature
-- or the iDos order), its splits (50 % owner / 50 % season pool by default; a P2P seller later) and
-- the season prize pool balance (SPOILS that reached the pool wallet on chain + SPOILS owed to it
-- from iDos spends, which land in the iDos developer share and are moved by hand).
-- Double-grant guards: one non-duplicate payment per intent (partial unique index), a signature or
-- iDos ref never used twice (unique), status guards in the code (pending → paid → granted).
-- Amounts are SPOILS base units (6 decimals; the whole supply, 1e15, fits a bigint and a JS number).
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/029_spoils_pay.sql
begin;

create table if not exists spoils_intents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  reason text not null,
  ref_id text not null,
  season_id text not null,
  usd_cents integer,
  price_usd double precision,
  amount_base bigint not null,
  splits jsonb not null,
  status text not null default 'pending',
  backend text,
  payer text,
  tx_message text,
  last_valid_block_height bigint,
  last_signature text,
  idos_legs jsonb,
  detail jsonb,
  grant_error text,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  expires_at timestamp with time zone not null,
  paid_at timestamp with time zone,
  granted_at timestamp with time zone,
  constraint spoils_intents_user_id_users_id_fk foreign key (user_id) references users (id),
  constraint spoils_intents_status check (status in ('pending', 'paid', 'granted', 'refund_owed', 'cancelled')),
  constraint spoils_intents_backend check (backend is null or backend in ('wallet', 'idos')),
  constraint spoils_intents_amount check (amount_base > 0)
);
create unique index if not exists spoils_intents_ref_idx on spoils_intents (reason, ref_id);
create index if not exists spoils_intents_user_idx on spoils_intents (user_id, created_at);
create index if not exists spoils_intents_status_idx on spoils_intents (status, created_at);

create table if not exists spoils_payments (
  id bigserial primary key,
  intent_id uuid not null,
  backend text not null,
  signature text,
  idos_ref text,
  payer text,
  amount_base bigint not null,
  slot bigint,
  duplicate boolean not null default false,
  created_at timestamp with time zone not null default now(),
  constraint spoils_payments_intent_id_spoils_intents_id_fk foreign key (intent_id) references spoils_intents (id),
  constraint spoils_payments_backend check (backend in ('wallet', 'idos')),
  constraint spoils_payments_proof check ((backend = 'wallet' and signature is not null) or (backend = 'idos' and idos_ref is not null))
);
create unique index if not exists spoils_payments_signature_idx on spoils_payments (signature);
create unique index if not exists spoils_payments_idos_ref_idx on spoils_payments (idos_ref);
create unique index if not exists spoils_payments_once_idx on spoils_payments (intent_id) where not duplicate;

create table if not exists spoils_pay_splits (
  intent_id uuid not null,
  idx smallint not null,
  kind text not null,
  wallet text,
  amount_base bigint not null,
  settlement text not null,
  season_id text not null,
  created_at timestamp with time zone not null default now(),
  constraint spoils_pay_splits_intent_id_idx_pk primary key (intent_id, idx),
  constraint spoils_pay_splits_intent_id_spoils_intents_id_fk foreign key (intent_id) references spoils_intents (id),
  constraint spoils_pay_splits_kind check (kind in ('owner', 'pool', 'recipient')),
  constraint spoils_pay_splits_settlement check (settlement in ('onchain', 'idos_dev_share', 'owed_to_pool')),
  constraint spoils_pay_splits_amount check (amount_base > 0)
);
create index if not exists spoils_pay_splits_season_idx on spoils_pay_splits (season_id, kind);

create table if not exists spoils_season_pool (
  season_id text primary key,
  onchain_base bigint not null default 0,
  owed_base bigint not null default 0,
  moved_base bigint not null default 0,
  updated_at timestamp with time zone not null default now(),
  constraint spoils_season_pool_nonneg check (onchain_base >= 0 and owed_base >= 0 and moved_base >= 0 and moved_base <= owed_base)
);

commit;
