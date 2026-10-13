-- Player analytics exclusions (Vlad 13.10, src/lib/admin/exclude.ts): our own QA accounts and guest
-- ids stay out of every player metric in /admin (admins are out by users.role, no row needed).
-- actor_id is a users.id or a guest session id, so it is not a FK. Filled by hand:
--   insert into analytics_exclude (actor_id, note) values ('<uuid>', 'qa') on conflict do nothing;
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent: safe to re-run.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/026_analytics_exclude.sql

begin;

create table if not exists analytics_exclude (
  actor_id uuid primary key,
  note text,
  created_at timestamp with time zone not null default now()
);

commit;
