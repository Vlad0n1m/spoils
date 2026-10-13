/**
 * JSON shapes of the guild API (GET /api/guild, GET /api/guild/search, GET /api/guild/chat,
 * POST /api/guild/<action>, POST /api/guild/chat). Types only, shared by the routes, the lobby's
 * Guild panel and the public /g/<TAG> page. Players are named by nickname; user and guild ids never
 * leave the server (a guild is named by its tag). Times are wall ms.
 */
import type { GuildJoinMode, GuildRole, Presence } from "@extract/shared";

export type { GuildJoinMode, GuildRole } from "@extract/shared";

export interface GuildMemberDto {
  nickname: string;
  level: number;
  role: GuildRole;
  presence: Presence;
  /** The member's party: the caller's own, another one (of ≥ 2), or none. */
  party: "mine" | "other" | null;
  /** Their party (when "other") has room for one more: "Ask to join" can work. */
  partyRoom: boolean;
  you: boolean;
  joinedAt: number;
  seeker?: boolean;
  /** Holds this season's pass (eligible for season prizes). */
  verified: boolean;
}

export interface GuildInviteOutDto {
  nickname: string;
  level: number;
  expiresAt: number;
  verified: boolean;
}

export interface GuildRequestInDto {
  nickname: string;
  level: number;
  at: number;
  /** Holds this season's pass: the officer sees it before accepting. */
  verified: boolean;
}

/** The caller's guild. `invited` / `requests` are filled for officers and the leader only. */
export interface GuildDto {
  name: string;
  tag: string;
  description: string;
  joinMode: GuildJoinMode;
  createdAt: number;
  myRole: GuildRole;
  /** Online first (in a raid, in the menu, offline), then by role and nickname. */
  members: GuildMemberDto[];
  maxMembers: number;
  invited: GuildInviteOutDto[];
  requests: GuildRequestInDto[];
  /** Chat lines after the caller's last read. */
  unread: number;
}

/** A live invite to the caller. */
export interface GuildInviteDto {
  tag: string;
  name: string;
  from: string;
  members: number;
  expiresAt: number;
}

/** The caller's open join request. */
export interface GuildRequestOutDto {
  tag: string;
  name: string;
  at: number;
}

/** One guild in the search list / on the public page. */
export interface GuildListItemDto {
  tag: string;
  name: string;
  description: string;
  joinMode: GuildJoinMode;
  members: number;
  maxMembers: number;
  /** Members holding this season's pass. */
  verified: number;
}

/** GET /api/guild/by-tag/<TAG> and the /g/<TAG> page. */
export interface GuildPublicDto extends GuildListItemDto {
  createdAt: number;
  leader: string;
  /** Leader first, then officers, then by join date. */
  roster: Array<{ nickname: string; level: number; role: GuildRole; verified: boolean }>;
}

/** A guild being founded for SPOILS (create-pay.ts): paid or still being paid, not founded yet. */
export interface GuildPendingCreateDto {
  name: string;
  tag: string;
  intentId: string;
  status: "pending" | "paid";
  expiresAt: number;
  /** The payment is in, the founding failed (e.g. "in_guild"): it is retried on the next load. */
  grantError: string | null;
}

/** GET /api/guild */
export interface GuildStateDto {
  serverTime: number;
  guild: GuildDto | null;
  invites: GuildInviteDto[];
  requests: GuildRequestOutDto[];
  /** The pause after leaving / a kick: no guild before this (null = none). */
  cooldownUntil: number | null;
  /** The caller's unfinished paid founding (Create shows it). */
  pendingCreate: GuildPendingCreateDto | null;
  /** The caller holds this season's pass. */
  verified: boolean;
  limits: { maxMembers: number; maxRequests: number; createUsdCents: number; nameMax: number; tagMax: number; descriptionMax: number };
}

/** GET /api/guild/search */
export interface GuildSearchDto {
  guilds: GuildListItemDto[];
}

export interface GuildChatLineDto {
  id: number;
  nickname: string;
  kind: "msg" | "system";
  body: string;
  at: number;
  mine: boolean;
}

/** GET /api/guild/chat?after=<id> */
export interface GuildChatDto {
  serverTime: number;
  messages: GuildChatLineDto[];
  /** Officers and the leader delete lines. */
  canModerate: boolean;
}

/** The menu's guild dot, carried by the party poll (PartyStateDto.guild). */
export interface GuildDotDto {
  tag: string | null;
  /** Open join requests (officers and the leader only, else 0). */
  requests: number;
  /** Unread chat lines. */
  unread: number;
  /** Live invites to the caller (players without a guild). */
  invites: number;
}

export type GuildErrCode =
  | "unauthenticated"
  | "guest"
  | "bad_body"
  | "rate_limited"
  | "not_found"
  | "self"
  | "no_guild"
  | "in_guild"
  | "cooldown"
  | "bad_name"
  | "bad_tag"
  | "bad_text"
  | "name_taken"
  | "tag_taken"
  | "create_pending"
  | "not_officer"
  | "not_leader"
  | "rank"
  | "not_member"
  | "guild_full"
  | "target_in_guild"
  | "already_member"
  | "already_invited"
  | "no_invite"
  | "invite_expired"
  | "request_limit"
  | "already_requested"
  | "no_request"
  | "invite_only"
  | "request_only"
  | "is_open"
  | "chat_slow"
  | "no_message"
  | "already_reported";

export interface GuildErrorBody {
  error: GuildErrCode;
  message: string;
  retryAfterSec?: number;
  /** cooldown: when the pause ends. */
  until?: number;
}

/** POST /api/guild/<action> success body. */
export interface GuildOkBody {
  ok: true;
  /** One line for the menu toast. */
  message: string;
  /** create / join / accept-invite: the guild's tag. */
  tag?: string;
}

/** POST /api/guild/create success body: pay this intent (components/spoils-pay/pay-client.ts payIntent). */
export interface GuildCreateOkBody {
  ok: true;
  message: string;
  name: string;
  tag: string;
  intent: import("../spoils-pay/ledger").IntentDto;
}
