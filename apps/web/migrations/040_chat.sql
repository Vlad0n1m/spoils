-- Chat, the world feed and moderation (WP-14, docs/HEX_WORLD.md §11; docs/HEX_WORLD_PLAN.md WP-14):
--   chat_messages          every line of every channel: Global `g:<world>`, Guild `guild:<id>`, Party `party:<id>`,
--                          the world feed `sys:<world>` (lib/chat). `ckind` — the channel kind (retention per kind).
--                          `rev` comes from chat_rev_seq on the insert AND on every later change of the line (hidden,
--                          deleted, unhidden): a poll reads `rev > after` per channel, so a change reaches clients
--                          like a new line. Inserts and changes of one channel take its advisory lock first, so
--                          revisions of a channel commit in order (lib/chat/send.ts). `state`: ok | hidden (author
--                          and admins see it, others «Hidden pending review») | shadow (only the author) | deleted
--                          (kept for admins: Guild CHAT.CHANNELS.guild.deletedKeepMs) | queued (a feed line waiting for
--                          its gap, CHAT.FEED_QUEUE). `to_user` — a line only that account sees (an appeal decision).
--                          `mentions` — the accounts an @Nick named (≤ CHAT.FILTER.MENTIONS_MAX).
--   chat_cursors           the last line id an account has read in a channel (unread badges in /api/party).
--   user_blocks            «Block» by account (≤ CHAT.BLOCK_MAX): their lines are cut on the server; no party
--                          invites or friend requests between the two.
--   chat_reports           reports with a copy of the line and ±CHAT.REPORT.CONTEXT_LINES lines of context; the
--                          reporter's group (guild, or `none`) and whether the report counts for the auto action
--                          (reporter age and level, not reports_ignored) are fixed when it is filed.
--   chat_channel_settings  per channel: the admin's slow mode / lock, the auto slow mode of Global with its
--                          hysteresis (quiet_since), the time of the last system line (feed gaps).
--   user_sanctions.chat_scope   null — every chat channel; 'g' — Global only (the auto 30 min mute, HW §11.5).
--   users.feed_hide_name   «Hide my name in the world feed» (the feed says CHAT.HIDE_NAME_AS).
-- The guild chat moves here: guild_chat rows keep their ids (the old shell's /api/guild/chat?after=<id> stays
-- valid), chat_messages_id_seq moves past them with room for the lines the old web writes until the new one is live,
-- guild_chat_reports become chat_reports, and every member without a guild cursor gets one at the newest line.
-- Each copied row is marked (guild_chat.moved_at, guild_chat_reports.moved_at) in the same statement that copies it,
-- so running this file again — right after the web deploy, for the lines the old web wrote in between, or any time
-- later — copies only unmarked rows: never a line the new chat has trimmed or deleted, never a guild disbanded since
-- (only live guilds are copied), and it moves no cursor. A run while the new web is live blocks old-web writes to
-- guild_chat for the copy, takes the advisory locks of the guild channels it writes (lib/chat/send.ts lockChannels:
-- class 727140, hashtext(channel), C order), so revisions of a channel commit in order, and tells every web
-- process to drop its rings (spoils_chat_ctl {"rings":"reset"}: they re-read the database).
-- guild_chat / guild_chat_reports stay (extending only) and are no longer written by the new web; drop them after
-- shell build #1.
-- No FK between packages (plan §0.2). Needs 039 (user_sanctions).
-- Names match the Drizzle schema (block `// --- WP-14 ---`), so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/040_chat.sql

-- The move markers on the old tables first (nullable, no rewrite), in a transaction of their own.
begin;
set local lock_timeout = '2s';
alter table guild_chat add column if not exists moved_at timestamp with time zone;
alter table guild_chat_reports add column if not exists moved_at timestamp with time zone;
commit;

begin;
set local lock_timeout = '2s';

create sequence if not exists chat_rev_seq;

create table if not exists chat_messages (
  id bigserial primary key,
  rev bigint not null default nextval('chat_rev_seq'),
  channel text not null,
  ckind text not null,
  user_id uuid,
  nickname text not null default '',
  tag text,
  kind text not null default 'msg',
  body text not null,
  meta jsonb,
  mentions uuid[],
  state text not null default 'ok',
  to_user uuid,
  deleted_by uuid,
  deleted_at timestamp with time zone,
  created_at timestamp with time zone not null default now(),
  constraint chat_messages_ckind check (ckind in ('g', 'guild', 'party', 'sys')),
  constraint chat_messages_kind check (kind in ('msg', 'system', 'feed')),
  constraint chat_messages_state check (state in ('ok', 'hidden', 'shadow', 'deleted', 'queued')),
  constraint chat_messages_body_length check (char_length(body) between 1 and 500)
);
create index if not exists chat_messages_channel_rev_idx on chat_messages (channel, rev);
create index if not exists chat_messages_channel_id_idx on chat_messages (channel, id);
create index if not exists chat_messages_channel_at_idx on chat_messages (channel, created_at);
create index if not exists chat_messages_user_idx on chat_messages (user_id, created_at) where user_id is not null;
create index if not exists chat_messages_ckind_at_idx on chat_messages (ckind, created_at);
create index if not exists chat_messages_mentions_idx on chat_messages using gin (mentions) where mentions is not null;
create index if not exists chat_messages_queued_idx on chat_messages (channel, id) where state = 'queued';

create table if not exists chat_cursors (
  user_id uuid not null,
  channel text not null,
  last_read_id bigint not null default 0,
  updated_at timestamp with time zone not null default now(),
  constraint chat_cursors_user_id_channel_pk primary key (user_id, channel)
);
create index if not exists chat_cursors_channel_idx on chat_cursors (channel);

create table if not exists user_blocks (
  user_id uuid not null,
  blocked_id uuid not null,
  created_at timestamp with time zone not null default now(),
  constraint user_blocks_user_id_blocked_id_pk primary key (user_id, blocked_id),
  constraint user_blocks_not_self check (user_id <> blocked_id)
);
create index if not exists user_blocks_blocked_idx on user_blocks (blocked_id);

create table if not exists chat_reports (
  id bigserial primary key,
  message_id bigint not null,
  channel text not null,
  reporter_id uuid,
  author_id uuid,
  author_nickname text not null default '',
  body text not null,
  reason text not null,
  context jsonb not null default '[]'::jsonb,
  reporter_group text,
  counts boolean not null default false,
  status text not null default 'open',
  priority smallint not null default 0,
  auto boolean not null default false,
  created_at timestamp with time zone not null default now(),
  decided_at timestamp with time zone,
  decided_by uuid,
  constraint chat_reports_reason check (reason in ('spam', 'abuse', 'scam', 'cheating', 'other')),
  constraint chat_reports_status check (status in ('open', 'confirmed', 'rejected'))
);
create unique index if not exists chat_reports_once_idx on chat_reports (message_id, reporter_id);
create index if not exists chat_reports_author_idx on chat_reports (author_id, created_at);
create index if not exists chat_reports_reporter_idx on chat_reports (reporter_id, created_at);
create index if not exists chat_reports_queue_idx on chat_reports (status, priority, created_at);

create table if not exists chat_channel_settings (
  channel text primary key,
  slow_ms integer not null default 0,
  locked boolean not null default false,
  auto_slow_ms integer not null default 0,
  quiet_since timestamp with time zone,
  last_sys_at timestamp with time zone,
  updated_by uuid,
  updated_at timestamp with time zone not null default now(),
  constraint chat_channel_settings_slow check (slow_ms between 0 and 120000 and auto_slow_ms between 0 and 120000)
);

-- The guild chat moves in, ids kept (in id order, so revisions follow the old order). The old web cannot write
-- guild_chat meanwhile (reads go on); the channels written are locked like lib/chat/send.ts locks them.
lock table guild_chat, guild_chat_reports in share row exclusive mode;
do $$
declare ch text;
begin
  for ch in
    select k from (
      select distinct 'guild:' || c.guild_id::text as k from guild_chat c join guilds g on g.id = c.guild_id
      where c.moved_at is null and g.disbanded_at is null) x
    order by k collate "C"
  loop
    perform pg_advisory_xact_lock(727140, hashtext(ch));
  end loop;
end $$;

with moved as (
  update guild_chat c set moved_at = now() where c.moved_at is null
  returning c.id, c.guild_id, c.user_id, c.nickname, c.kind, c.body, c.created_at)
insert into chat_messages (id, channel, ckind, user_id, nickname, kind, body, state, meta, created_at)
select m.id, 'guild:' || m.guild_id::text, 'guild', m.user_id, m.nickname, m.kind, m.body, 'ok', '{"legacy":true}'::jsonb, m.created_at
from moved m join guilds g on g.id = m.guild_id and g.disbanded_at is null
order by m.id
on conflict (id) do nothing;

-- New lines start well past every old id, the ones the old web may still write before the switch included.
select setval('chat_messages_id_seq', greatest(
  (select last_value from chat_messages_id_seq),
  (select coalesce(max(id), 0) from chat_messages),
  (select coalesce(max(id), 0) from guild_chat) + 100000));

with moved as (
  update guild_chat_reports r set moved_at = now() where r.moved_at is null
  returning r.id, r.message_id, r.guild_id, r.reporter_id, r.author_id, r.author_nickname, r.body, r.created_at)
insert into chat_reports (message_id, channel, reporter_id, author_id, author_nickname, body, reason, status, created_at)
select r.message_id, 'guild:' || coalesce(r.guild_id::text, 'gone'), r.reporter_id, r.author_id, r.author_nickname, r.body, 'other', 'open', r.created_at
from moved r
order by r.id
on conflict (message_id, reporter_id) do nothing;

-- A cursor at the newest line for every member without one: the move makes nobody's badge jump. An existing
-- cursor stays where the player left it (a later run must not mark the new chat's lines read).
insert into chat_cursors (user_id, channel, last_read_id)
select m.user_id, 'guild:' || m.guild_id::text,
  coalesce((select max(x.id) from chat_messages x where x.channel = 'guild:' || m.guild_id::text), 0)
from guild_members m
on conflict (user_id, channel) do nothing;

-- A live web re-reads its rings (sent at commit; nobody listens before the deploy).
select pg_notify('spoils_chat_ctl', '{"rings":"reset"}');

commit;

-- Columns of other packages' tables in transactions of their own (no rewrite: nullable or constant default).
begin;
set local lock_timeout = '2s';
alter table user_sanctions add column if not exists chat_scope text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'user_sanctions_chat_scope' and conrelid = 'user_sanctions'::regclass) then
    alter table user_sanctions add constraint user_sanctions_chat_scope check (chat_scope is null or chat_scope in ('g', 'guild', 'party')) not valid;
  end if;
end $$;
commit;

begin;
set local lock_timeout = '2s';
alter table user_sanctions validate constraint user_sanctions_chat_scope;
commit;

begin;
set local lock_timeout = '2s';
alter table users add column if not exists feed_hide_name boolean not null default false;
commit;
