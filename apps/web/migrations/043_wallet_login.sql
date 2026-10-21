-- Wallet sign-in (Sign-In with Solana as an auth method, src/lib/wallet/login.ts; Vlad 21.10, Seeker):
--   wallet_login_nonces        single-use SIWS challenges of POST /api/auth/wallet/nonce — not bound to a user
--                              (the signer may have no account yet), bound to the domain / URI / chain the
--                              message must carry. Separate from wallet_link_nonces, so a link signature can
--                              never be replayed as a sign-in and back.
--   users.nickname_pick_until  an account made by a wallet sign-up got a generated nickname; until this time
--                              it may pick its own once (POST /api/auth/wallet/nickname). NULL = no free pick.
-- Additive and idempotent; names match the Drizzle schema, so `db:check` shows no diff afterwards.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/043_wallet_login.sql

begin;

alter table users add column if not exists nickname_pick_until timestamptz;

create table if not exists wallet_login_nonces (
  nonce text primary key,
  domain text not null,
  uri text not null,
  chain_id text not null,
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists wallet_login_nonces_expires_idx on wallet_login_nonces (expires_at);

commit;
