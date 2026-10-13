-- Guest save prompt (Vlad 13.10, src/lib/world/me.ts guestSave): a guest who extracted on the
-- first-raid quest chain is asked once, in the lobby, to make an account. The "asked" mark lives on
-- that raid_exits row so it holds on every device of the guest session.
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent: safe to re-run.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/025_guest_save_prompt.sql

begin;

alter table raid_exits add column if not exists save_prompt_at timestamp with time zone;

commit;
