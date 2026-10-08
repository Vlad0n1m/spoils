-- Seeker skin (src/lib/seeker, README "Seeker Genesis Token perk"): a character skin owned with the Seeker
-- frame claim (pass_unlocks source 'seeker', permanent) or while the linked wallet holds any SKR on mainnet
-- (source 'skr', removed again when the wallet no longer holds SKR). The SKR balance is read in the same
-- read-only mainnet check as the Seeker Genesis Token and cached with it in seeker_checks.skr_amount
-- (base units as text; NULL = a row from before this migration, re-checked on the next look).
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent: safe to re-run.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/019_seeker_skin.sql

begin;

alter table seeker_checks add column if not exists skr_amount text;

alter table pass_unlocks drop constraint if exists pass_unlocks_source;
alter table pass_unlocks add constraint pass_unlocks_source check (source in ('pass', 'trophy', 'invite', 'donation', 'seeker', 'skr'));

commit;
