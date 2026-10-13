-- Guilds, layer 1 (docs/GUILDS.md "Слой 1", src/lib/guild): guilds of up to 20 registered players,
-- roles leader / officer / member, invites (24 h), join requests (≤ 5 open per player), the guild chat
-- (last 200 messages per guild) and its reports, the 12 h pause after leaving or a kick, and the tag
-- of a disbanded guild held 7 days (the guilds row stays with disbanded_at; a new guild with that tag
-- purges it once the hold is over). Also party_requests: "Ask to join" a guildmate's party (§18c).
-- Creating a guild costs 5 000 CR through credit_ledger (reason 'guild_create', ref = the guild id).
-- Names match the Drizzle schema, so `pnpm --filter web db:push` shows no diff afterwards.
-- Idempotent:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/026_guilds.sql
begin;

create table if not exists guilds (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  tag text not null,
  description text not null default '',
  join_mode text not null default 'request',
  created_by uuid,
  created_at timestamp with time zone not null default now(),
  disbanded_at timestamp with time zone,
  constraint guilds_created_by_users_id_fk foreign key (created_by) references users (id) on delete set null,
  constraint guilds_join_mode check (join_mode in ('open', 'request', 'invite')),
  constraint guilds_tag_format check (tag ~ '^[A-Z0-9]{2,4}$'),
  constraint guilds_name_length check (char_length(name) between 3 and 24),
  constraint guilds_description_length check (char_length(description) <= 200)
);
-- A tag is unique over every row, disbanded ones included (the 7-day hold); a name only among live guilds.
create unique index if not exists guilds_tag_idx on guilds (tag);
create unique index if not exists guilds_name_live_idx on guilds (lower(name)) where disbanded_at is null;

-- primary key on user_id = one guild per player
create table if not exists guild_members (
  user_id uuid primary key,
  guild_id uuid not null,
  role text not null default 'member',
  joined_at timestamp with time zone not null default now(),
  chat_seen_id bigint not null default 0,
  constraint guild_members_user_id_users_id_fk foreign key (user_id) references users (id) on delete cascade,
  constraint guild_members_guild_id_guilds_id_fk foreign key (guild_id) references guilds (id) on delete cascade,
  constraint guild_members_role check (role in ('leader', 'officer', 'member'))
);
create index if not exists guild_members_guild_idx on guild_members (guild_id);
create unique index if not exists guild_members_one_leader_idx on guild_members (guild_id) where role = 'leader';

create table if not exists guild_invites (
  guild_id uuid not null,
  to_id uuid not null,
  from_id uuid not null,
  created_at timestamp with time zone not null default now(),
  expires_at timestamp with time zone not null,
  constraint guild_invites_guild_id_to_id_pk primary key (guild_id, to_id),
  constraint guild_invites_guild_id_guilds_id_fk foreign key (guild_id) references guilds (id) on delete cascade,
  constraint guild_invites_to_id_users_id_fk foreign key (to_id) references users (id) on delete cascade,
  constraint guild_invites_from_id_users_id_fk foreign key (from_id) references users (id) on delete cascade
);
create index if not exists guild_invites_to_idx on guild_invites (to_id);

create table if not exists guild_requests (
  guild_id uuid not null,
  user_id uuid not null,
  created_at timestamp with time zone not null default now(),
  constraint guild_requests_guild_id_user_id_pk primary key (guild_id, user_id),
  constraint guild_requests_guild_id_guilds_id_fk foreign key (guild_id) references guilds (id) on delete cascade,
  constraint guild_requests_user_id_users_id_fk foreign key (user_id) references users (id) on delete cascade
);
create index if not exists guild_requests_user_idx on guild_requests (user_id);

-- kind 'msg' (a member's line) or 'system' ("X joined"); nickname copied so a line outlives its author
create table if not exists guild_chat (
  id bigserial primary key,
  guild_id uuid not null,
  user_id uuid,
  nickname text not null default '',
  kind text not null default 'msg',
  body text not null,
  created_at timestamp with time zone not null default now(),
  constraint guild_chat_guild_id_guilds_id_fk foreign key (guild_id) references guilds (id) on delete cascade,
  constraint guild_chat_user_id_users_id_fk foreign key (user_id) references users (id) on delete set null,
  constraint guild_chat_kind check (kind in ('msg', 'system')),
  constraint guild_chat_body_length check (char_length(body) between 1 and 200)
);
create index if not exists guild_chat_guild_id_idx on guild_chat (guild_id, id);

-- Reports keep a copy of the line: the message itself may be deleted or trimmed later.
create table if not exists guild_chat_reports (
  id bigserial primary key,
  message_id bigint not null,
  guild_id uuid,
  reporter_id uuid not null,
  author_id uuid,
  author_nickname text not null default '',
  body text not null,
  created_at timestamp with time zone not null default now(),
  constraint guild_chat_reports_reporter_id_users_id_fk foreign key (reporter_id) references users (id) on delete cascade,
  constraint guild_chat_reports_guild_id_guilds_id_fk foreign key (guild_id) references guilds (id) on delete set null
);
create unique index if not exists guild_chat_reports_once_idx on guild_chat_reports (message_id, reporter_id);
create index if not exists guild_chat_reports_created_idx on guild_chat_reports (created_at);

-- The pause after leaving or a kick: no guild until `until`.
create table if not exists guild_cooldowns (
  user_id uuid primary key,
  until timestamp with time zone not null,
  constraint guild_cooldowns_user_id_users_id_fk foreign key (user_id) references users (id) on delete cascade
);

-- "Ask to join" a party (a guildmate's): the leader admits in one tap; dead after expires_at.
create table if not exists party_requests (
  party_id uuid not null,
  from_id uuid not null,
  created_at timestamp with time zone not null default now(),
  expires_at timestamp with time zone not null,
  constraint party_requests_party_id_from_id_pk primary key (party_id, from_id),
  constraint party_requests_party_id_parties_id_fk foreign key (party_id) references parties (id) on delete cascade,
  constraint party_requests_from_id_users_id_fk foreign key (from_id) references users (id) on delete cascade
);
create index if not exists party_requests_from_idx on party_requests (from_id);

commit;
