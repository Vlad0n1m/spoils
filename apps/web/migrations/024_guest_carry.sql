-- Guest carry-over (Vlad 11.10, src/lib/inventory/raids.ts carryGuestExtract): when a guest registers
-- or signs in, their newest extraction of the last 24 h is settled again for the account (its loot,
-- the junk CR and the XP), once. The raid_exits row moves to the account: carried_from = the guest
-- id, carried_at = when. users.guest_origin = the guest session the account was registered from
-- (audit / funnel only).
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent: safe to re-run.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/024_guest_carry.sql

begin;

alter table users add column if not exists guest_origin uuid;
alter table raid_exits add column if not exists carried_from uuid;
alter table raid_exits add column if not exists carried_at timestamp with time zone;
create index if not exists raid_exits_carried_from_idx on raid_exits (carried_from) where carried_from is not null;

commit;
