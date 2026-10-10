-- SPOILS for daily tasks (src/lib/idos/spoils-grants.ts, knowledge/iDos/Раздача SPOILS из reward pool.md):
-- one spoils_grants row per daily task a linked iDos player finished on a UTC day, sent to the iDos
-- Title (Cloud Code spoilsAward, then ClaimQuestReward) with the player's live ticket.
--   pending ─execute ok─▶ sent ─claim─▶ claimed (Main) | iou (Main_IOU, the reward pool was empty)
--      └── script error / refusal × 8, or the quest cycle ended before the claim ─▶ failed
-- quest_slot = n, the order of the task among the day's finished tasks (1st/2nd/3rd → iDos quest
-- spoils_slot{n}, 100/200/500 SPOILS); task_slot = our quest_slots slot 0..2 that finished it (UI).
-- grant_id = '{day}:{n}:{user id}' is the idempotency key here and the dedup key in the script.
-- spoils_grant_days is the title-wide daily budget (env SPOILS_REWARD_DAILY_GRANTS).
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/019_spoils_grants.sql
begin;

create table if not exists spoils_grants (
  grant_id text primary key,
  user_id uuid not null references users (id) on delete cascade,
  idos_user_id text not null,
  quest_slot smallint not null,
  task_slot smallint not null,
  day date not null,
  metric text not null,
  quest_id text not null,
  amount_hint bigint,
  status text not null default 'pending',
  attempts integer not null default 0,
  last_error text,
  sent_day date,
  lease_until timestamp with time zone,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint spoils_grants_status check (status in ('pending', 'sent', 'claimed', 'iou', 'failed')),
  constraint spoils_grants_slot check (quest_slot between 1 and 3)
);
create index if not exists spoils_grants_user_idx on spoils_grants (user_id, status);
create index if not exists spoils_grants_day_idx on spoils_grants (day);

create table if not exists spoils_grant_days (
  day date primary key,
  grants integer not null default 0
);

commit;
