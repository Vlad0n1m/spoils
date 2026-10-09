-- Account linking and merge (src/lib/account, app/api/account/link*): one-time link codes (only the
-- sha256 of the normalized code is stored; 10 minutes, single use) and users.merged_into, set on the
-- secondary account of a merge to the account it now lives in (sign-ins of the old account resolve
-- there; its sessions are dropped).
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent: safe to re-run.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/020_account_link.sql

begin;

alter table users add column if not exists merged_into uuid;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'users_merged_into_users_id_fk') then
    alter table users add constraint users_merged_into_users_id_fk
      foreign key (merged_into) references users (id) on delete no action on update no action;
  end if;
end $$;
create index if not exists users_merged_into_idx on users (merged_into);

create table if not exists account_link_codes (
  code_hash text primary key,
  user_id uuid not null,
  created_at timestamp with time zone not null default now(),
  expires_at timestamp with time zone not null,
  used_at timestamp with time zone
);
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'account_link_codes_user_id_users_id_fk') then
    alter table account_link_codes add constraint account_link_codes_user_id_users_id_fk
      foreign key (user_id) references users (id) on delete cascade on update no action;
  end if;
end $$;
create index if not exists account_link_codes_user_idx on account_link_codes (user_id);

commit;
