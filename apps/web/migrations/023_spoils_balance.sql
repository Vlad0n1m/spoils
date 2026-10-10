-- Last known SPOILS balance (src/lib/idos/spoils-balance.ts): every successful live read of the iDos
-- game balance (POST /api/idos/balance, inside the iDos client, with the player's ticket) is stored on
-- the account, so the lobby top bar can show it on spoils.gg too, where there is no iDos ticket
-- (GET /api/idos/balance → { spoils, at, live: false }). Display only: nothing pays from it.
-- spoils_balance NULL = never read. Moves with idos_user_id on an account merge (lib/account/merge.ts).
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent: safe to re-run.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/023_spoils_balance.sql

begin;

alter table users add column if not exists spoils_balance numeric;
alter table users add column if not exists spoils_balance_at timestamp with time zone;

commit;
