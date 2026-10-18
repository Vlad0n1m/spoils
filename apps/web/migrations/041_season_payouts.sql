-- Season end, payouts and prize NFTs (WP-16, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md §7):
--   season_payouts     one prize per account, season and kind (GS §7.5, PAYOUT_KINDS): `spoils` (the account's share of
--                      its place's S_g, base units), `nft` (gold / silver / bronze of places 1–3 — every recipient,
--                      also with P_u = 0 or without a payout address, Vlad 14.10), `cosmetic` (places 4–10). Status
--                      PAYOUT_STATUSES: draft (written by the Final) → approved (Vlad, after the sanctions screening of
--                      the wallets, GS §7.6) → sent (the signature of the transaction Vlad signed); held (Z-6 flag,
--                      an address no longer matching its link, a wallet linked after T−14, no wallet yet for the NFT —
--                      `hold_reason`); returned (an NFT without a wallet after NFT_WALLET_WAIT_DAYS, an unclaimed
--                      share after UNCLAIMED_DAYS: to the next season's pool). `manifest_sha256` — the Final's
--                      manifest the row comes from; `batch_id` / `valid_until_height` — the last unsigned batch built
--                      for it, `batch_tx` its transaction in it (the SPOILS memo …:<nnn>) and `batch_at` when it was
--                      built (lib/season/payout.ts: a row of a batch comes back only after reconcileBatches found
--                      on chain that the expired batch never landed; a sent row is never re-batched);
--                      a sent row carries its proof in `tx_sig` (the Solana signature, or `idos:<ref>` of a transfer
--                      Vlad made in iDos) — only a cosmetic is sent without one (granted in the game).
--                      `carried_to` — a returned share: the season whose fund took it (GS §7.3, final.ts fundCarry).
--                      `wallet_checked` — an NFT whose wallet was linked after T−14: the wallet Vlad checked by hand
--                      (he released its `late_wallet` hold; any other wallet waits for the check again, GS Z-6).
--   season_nft_mints   the on-chain side of an `nft` payout (one per payout, one per account and season): the owner
--                      wallet, the asset address of the last built CreateV1 transaction, its batch and signature;
--                      status pending → prepared → minted, or returned.
--   season_manifests   the manifest of the Provisional (rewritten while the appeals run) and of the Final (written
--                      once): sha256 of its canonical JSON, the fund it splits and the body (GS §7.5: built twice with
--                      the same hash, sum ≤ the fund, every unpaid amount a line to the next pool); `carried_to` — a
--                      final manifest: the season whose fund took its unallocated total.
-- No FK between packages (plan §0.2): ids are checked by code and the nightly invariants
-- (lib/admin/invariants/payouts.ts). The review's checklist marks are admin_audit rows (GS §7.4), the removals
-- season_results rows (`removed` + rule, migration 037).
--
--   pass_unlocks_source + 'season'  the season cosmetic of places 4–10 (packages/shared COSMETIC_LIST grant `season`,
--                      `t-s1-top10`), granted with the payout approval.
-- Names match the Drizzle schema (block `// --- WP-16 ---`, and the pass_unlocks CHECK), so `pnpm --filter web db:push`
-- shows no diff afterwards. Extending only: new tables, one CHECK widened.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/041_season_payouts.sql
begin;
set local lock_timeout = '2s';

create table if not exists season_payouts (
  id bigserial primary key,
  season_id text not null,
  user_id uuid not null,
  kind text not null,
  guild_id uuid not null,
  place integer not null,
  amount_base bigint not null default 0,
  p_milli bigint not null default 0,
  share_ppm integer not null default 0,
  dest text,
  status text not null default 'draft',
  hold_reason text,
  manifest_sha256 text not null,
  batch_id text,
  batch_tx integer,
  batch_at timestamp with time zone,
  valid_until_height bigint,
  tx_sig text,
  note text,
  approved_at timestamp with time zone,
  approved_by uuid,
  sent_at timestamp with time zone,
  carried_to text,
  wallet_checked text,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint season_payouts_kind check (kind in ('spoils', 'nft', 'cosmetic')),
  constraint season_payouts_status check (status in ('draft', 'approved', 'sent', 'held', 'returned')),
  constraint season_payouts_amount check (amount_base >= 0 and (kind = 'spoils' or amount_base = 0)),
  constraint season_payouts_sent check (status <> 'sent' or tx_sig is not null or kind = 'cosmetic')
);
-- A database where an earlier draft of 041 ran (local dev): the columns added since.
alter table season_payouts add column if not exists batch_tx integer;
alter table season_payouts add column if not exists batch_at timestamp with time zone;
alter table season_payouts add column if not exists carried_to text;
alter table season_payouts add column if not exists wallet_checked text;
create unique index if not exists season_payouts_once_idx on season_payouts (season_id, user_id, kind);
create index if not exists season_payouts_status_idx on season_payouts (season_id, status);

create table if not exists season_nft_mints (
  id bigserial primary key,
  payout_id bigint not null,
  season_id text not null,
  user_id uuid not null,
  tier text not null,
  place integer not null,
  owner text,
  asset text,
  status text not null default 'pending',
  batch_id text,
  valid_until_height bigint,
  tx_sig text,
  prepared_at timestamp with time zone,
  minted_at timestamp with time zone,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint season_nft_mints_tier check (tier in ('gold', 'silver', 'bronze')),
  constraint season_nft_mints_status check (status in ('pending', 'prepared', 'minted', 'returned'))
);
create unique index if not exists season_nft_mints_payout_idx on season_nft_mints (payout_id);
create unique index if not exists season_nft_mints_once_idx on season_nft_mints (season_id, user_id);

create table if not exists season_manifests (
  season_id text not null,
  kind text not null,
  sha256 text not null,
  fund_base bigint not null,
  body jsonb not null,
  by uuid,
  created_at timestamp with time zone not null default now(),
  carried_to text,
  constraint season_manifests_season_id_kind_pk primary key (season_id, kind),
  constraint season_manifests_kind check (kind in ('provisional', 'final'))
);
alter table season_manifests add column if not exists carried_to text;

alter table pass_unlocks drop constraint if exists pass_unlocks_source;
alter table pass_unlocks add constraint pass_unlocks_source
  check (source in ('pass', 'trophy', 'invite', 'donation', 'seeker', 'skr', 'store', 'cr', 'workshop', 'season'));

commit;
