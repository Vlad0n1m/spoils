-- Social tasks "Earn SPOILS" (src/lib/idos/spoils-social.ts, spoils-social-db.ts): one-time tasks per
-- account (follow on X / TikTok / YouTube, like and follow SPOILS on iDos, join the Telegram channel,
-- post on X). A verified task becomes a spoils_grants row (grant_id 'social:{task}:{user}', metric =
-- quest_id = the task id = the iDos permanent quest id, quest_slot 0 = permanent, task_slot -1) sent by
-- the same flush as the daily-task grants (no CycleID on the claim).
--   social_task_progress: started (visit timer, telegram code issued) → done (proof: post URL, tg id).
--   social_tg_links: the account's Telegram deep-link code and the Telegram user id bound by the bot
--     webhook (one Telegram account per SPOILS account and back).
--   spoils_social_days: title-wide social grants per UTC day (env SPOILS_SOCIAL_DAILY_GRANTS), apart
--     from the daily-task budget spoils_grant_days.
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/022_social_tasks.sql
begin;

-- Social grants use quest_slot 0 (a permanent iDos quest, not a daily rank).
alter table spoils_grants drop constraint if exists spoils_grants_slot;
alter table spoils_grants add constraint spoils_grants_slot check (quest_slot between 0 and 3);

create table if not exists social_task_progress (
  user_id uuid not null,
  task_id text not null,
  status text not null default 'started',
  started_at timestamp with time zone not null default now(),
  done_at timestamp with time zone,
  proof text,
  x_status_id text,
  x_author text,
  constraint social_task_progress_user_id_task_id_pk primary key (user_id, task_id),
  constraint social_task_progress_user_id_users_id_fk foreign key (user_id) references users (id) on delete cascade,
  constraint social_task_progress_status check (status in ('started', 'done'))
);
create unique index if not exists social_task_progress_x_status_idx on social_task_progress (x_status_id);
create index if not exists social_task_progress_x_author_idx on social_task_progress (x_author);

create table if not exists social_tg_links (
  user_id uuid not null,
  code text not null,
  tg_user_id bigint,
  created_at timestamp with time zone not null default now(),
  bound_at timestamp with time zone,
  constraint social_tg_links_pkey primary key (user_id),
  constraint social_tg_links_user_id_users_id_fk foreign key (user_id) references users (id) on delete cascade
);
create unique index if not exists social_tg_links_code_idx on social_tg_links (code);
create unique index if not exists social_tg_links_tg_user_idx on social_tg_links (tg_user_id);

create table if not exists spoils_social_days (
  day date primary key,
  grants integer not null default 0
);

commit;
