/**
 * JSON shapes of the guild API (GET /api/guild, GET /api/guild/search, GET /api/guild/chat,
 * POST /api/guild/<action>, POST /api/guild/chat). Types only, shared by the routes, the lobby's
 * Guild panel and the public /g/<TAG> page. Players are named by nickname; user and guild ids never
 * leave the server (a guild is named by its tag). Times are wall ms.
 */
import type { BannerPattern, EmblemGlyph, FrameStyle, GuildJoinMode, GuildRole, GuildSlot, Presence } from "@extract/shared";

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
  /** M-2: on a recruit seat — "Recruit · 12 days left" (rules book recruitLabel); null on a main seat. */
  recruit?: string | null;
}

/** A kick, leader transfer or disband waiting for an officer's veto (M-5, M-6, top-10 after T−21). */
export interface GuildPendingDto {
  kind: "kick" | "transfer" | "disband";
  /** The member it is about (kick, transfer); null for a disband. */
  nickname: string | null;
  by: string;
  runAt: number;
  /** "Kick of Rook pending — any officer can cancel" (pendingActionLabel). */
  label: string;
}

/** The caller's season standing in their guild (M-4, M-6). */
export interface GuildSeasonDto {
  /** The caller's season points in this guild. */
  myPoints: number;
  /** The guild has season points (a disband then waits BASE.DISBAND_DELAY_MS and needs the tag typed). */
  hasPoints: boolean;
  rosterLocked: boolean;
  /** The season is final (the payout is done): leaving changes nothing for it, the M-4 warning is not shown. */
  final: boolean;
  /** The leave confirmation (leaveGuildLabel, M-4). */
  leaveLabel: string;
  /** Disband is impossible now (DISBAND_LOCKED_LABEL): roster locked or a top-10 guild. */
  disbandLocked: boolean;
  /**
   * The caller is the last member of a guild with season points (M-6): leaving would disband it, so they
   * cannot leave — lastMemberLabel (disband it instead, or locked until Final). null = Leave works.
   */
  leaveBlocked: string | null;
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
  /** What the guild wears (B-7): tag colour and frame, emblem, flag, banner. */
  look: GuildLookDto;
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
  // --- WP-12
  /** Main and recruit seats taken (M-1, M-2): "Members 18/20 · Recruits 2/4" (seatsLabel). */
  seats: { main: number; recruits: number; label: string };
  /** The base level (GS §4.2) and its name: "Lv 3 · Outpost" (baseLevelLabel). */
  baseLevel: number;
  baseLabel: string;
  /** Officers and the cap of the base level: "Officers 3/4". */
  officersLabel: string;
  /** The base level has an officer seat free (a promotion can go through). */
  officerRoom: boolean;
  pending: GuildPendingDto[];
  season: GuildSeasonDto;
}

// ---------------------------------------------------------------------------- the Base tab (GS §6.4, WP-12)

export interface GuildBaseStoreDto {
  resource: string;
  name: string;
  bp: number;
  /** "1,200 BP". */
  label: string;
  /** Released and live for the gates (B-1). */
  released: boolean;
}

export interface GuildGateRowDto {
  label: string;
  ok: boolean;
  /** A B-1 replacement ("Gold not released — any 1,200 BP"). */
  replaced: boolean;
}

export interface GuildStorageRowDto {
  id: number;
  def: string;
  name: string;
  qty: number;
  /** A unique item's id (else a stack). */
  itemId: string | null;
  rarity: number;
  dur: number | null;
  by: string;
  at: number;
}

export interface GuildBaseLogDto {
  at: number;
  kind: "upgrade" | "ration" | "deposit" | "withdraw" | "donate" | "design" | "equip" | "print";
  nickname: string;
  /** One line ("Upgraded to Lv 2 · Camp", "Deposited Rifle", …). */
  text: string;
}

/** GET /api/guild/base. */
export interface GuildBaseDto {
  serverTime: number;
  tag: string;
  level: number;
  /** "Lv 3 · Outpost". */
  levelLabel: string;
  maxLevel: number;
  myRole: GuildRole;
  store: GuildBaseStoreDto[];
  totalLabel: string;
  /** The next step (null at the top level). */
  next: null | {
    to: number;
    /** "Upgrade to Lv 4 · Depot — 3,000 BP". */
    label: string;
    gates: GuildGateRowDto[];
    canUpgrade: boolean;
    /** Why not (upgradeDenyLabel), null when it can. */
    deny: string | null;
    /** The oil an upgrade keeps (7 days of rations). */
    keepOilLabel: string;
  };
  /** B-5: "Powered · 41 rations of oil" / "Asleep — donate oil" (+ the market hint when asleep). */
  power: { asleep: boolean; label: string; hint: string | null };
  /** B-4: the caller's ration today. */
  ration: { claimable: boolean; deny: string | null; kits: Array<{ ammo: string; label: string }> };
  /** B-6 storage. */
  storage: {
    label: string;
    rows: GuildStorageRowDto[];
    /** Members: "2/3 taken today"; null for officers (no limit). */
    takenLabel: string | null;
    canDeposit: boolean;
    depositDeny: string | null;
    /** Deposit candidates from the caller's stash (not bound, not rations). */
    mine: Array<{ itemId: string | null; def: string; name: string; qty: number; rarity: number }>;
  };
  /** B-7 designs in their slots and the workshop (GS §4.6; lib/guild/cosmetics.ts). */
  cosmetics: GuildCosmeticsDto;
  log: GuildBaseLogDto[];
  /**
   * WP-10 (GS B-2, P-4): the caller's stash resources for the Donate window — per resource the units that count for
   * points now and the base-only rest — and the line `Pending: N pts · donate by …` (null when nothing would score).
   */
  donate: import("./donate").DonateStateDto;
}

/**
 * GET /api/guild/base?poll=1 — the Base tab's 15 s poll: GuildBaseDto without the cosmetics and the caller's
 * deposit candidates (they change by the caller's own actions or rarely). The tab keeps its last full read of
 * those two and reads everything again on open, after its own actions and on every 4th poll.
 */
export type GuildBasePollDto = Omit<GuildBaseDto, "cosmetics" | "storage" | "donate"> & {
  cosmetics: null;
  storage: Omit<GuildBaseDto["storage"], "mine"> & { mine: null };
  /** WP-10: the Donate window's state comes with the full read only. */
  donate: null;
};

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
  /** The board's members line (GS §6.1, membersLabel): main seats of BASE.SEATS and the verified — "Members 18/20 · ✓ 9". */
  membersLabel: string;
  /** What the guild wears (B-7): its tag chip, emblem, flag and banner. */
  look: GuildLookDto;
  /**
   * WP-12 (M-1/M-2): the search caller has a seat there — a free main seat or, below level 10, a free
   * recruit seat. Absent where the viewer is unknown (the public page): `members ≥ maxMembers` then.
   */
  seat?: boolean;
  /**
   * M-2: the caller would sit on a recruit seat there (main seats full, a recruit seat free, caller below
   * level 10). After the caller's first extraction such guilds come first in the Join list.
   */
  asRecruit?: boolean;
}

/** GET /api/guild/by-tag/<TAG> and the /g/<TAG> page. */
export interface GuildPublicDto extends GuildListItemDto {
  createdAt: number;
  leader: string;
  /** GS §4.1: the base is the guild's status on its page — level and name ("Lv 3 · Outpost"). */
  baseLevel: number;
  baseLabel: string;
  /** Main and recruit seats (M-1, M-2): "Members 18/20 · Recruits 2/4"; `full` — no seat of either kind. */
  seats: { main: number; recruits: number; label: string; full: boolean; recruitOnly: boolean };
  /** Leader first, then officers, then by join date; `recruit` — on a recruit seat (M-2). */
  roster: Array<{ nickname: string; level: number; role: GuildRole; verified: boolean; recruit: boolean }>;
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
  | "already_reported"
  // --- WP-12
  | "officer_cap"
  | "last_member"
  | "no_pending"
  | "disband_locked"
  | "confirm_tag"
  | "max_level"
  | "level_changed"
  | "gate"
  | "not_enough_bp"
  | "oil_reserve"
  | "ration_asleep"
  | "ration_claimed"
  | "ration_tenure"
  | "ration_account_age"
  | "ration_level"
  | "ration_session"
  | "bad_kit"
  | "storage_tenure"
  | "storage_bound"
  | "storage_full"
  | "storage_take_limit"
  | "storage_gone"
  | "design_unknown"
  | "design_off_sale"
  | "design_owned"
  | "design_not_owned"
  | "slot_locked"
  | "cosmetic_pending"
  | "print_workshop"
  | "print_fee"
  | "print_owned"
  // --- WP-10 (GS B-2, P-4): donations.
  | "nothing_to_donate";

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
  /** kick / transfer / disband: scheduled for an officer's veto until this time (M-5, M-6). */
  runAt?: number;
}

/** POST /api/guild/create success body: pay this intent (components/spoils-pay/pay-client.ts payIntent). */
/** POST /api/guild/design/buy, /api/guild/workshop/print: the payment intent to pay (B-7, GS §4.6). */
export interface GuildPayOkBody {
  ok: true;
  message: string;
  intent: import("../spoils-pay/ledger").IntentDto;
}

export interface GuildCreateOkBody {
  ok: true;
  message: string;
  name: string;
  tag: string;
  intent: import("../spoils-pay/ledger").IntentDto;
}

/**
 * What a guild wears (B-7; lib/guild/cosmetics.ts guildLooks): the tag colour and frame, the emblem, the flag
 * and banner patterns (economy.ts BannerPattern), the names of the extract animation and the base look (drawn
 * by the raid client / with their art). null = the slot is empty.
 */
export interface GuildLookDto {
  tagColor: string | null;
  tagFrame: { hex: string; style: FrameStyle } | null;
  emblem: { hex: string; glyph: EmblemGlyph } | null;
  flag: { hex: string; hex2: string; pattern: BannerPattern } | null;
  banner: { hex: string; hex2: string; pattern: BannerPattern } | null;
  extractAnim: string | null;
  /** The base look's name and picture (null until its art is drawn). */
  baseLook: { name: string; icon: string | null } | null;
}

/** One design of a slot in the Base tab. */
export interface GuildDesignDto {
  id: string;
  name: string;
  hex: string;
  hex2: string | null;
  pattern: BannerPattern | null;
  style: FrameStyle | null;
  glyph: EmblemGlyph | null;
  owned: boolean;
  worn: boolean;
  /** Vlad's price in US cents (null = not priced: not sold). */
  usdCents: number | null;
  /** Why it is not for sale now ("Price not set yet", "Coming soon"); null when owned or on sale. */
  off: string | null;
}

/** The Base tab's slots, designs and workshop (GS §4.6). */
export interface GuildCosmeticsDto {
  /** The caller may buy, wear and print (leader, officers). */
  canManage: boolean;
  look: GuildLookDto;
  slots: Array<{
    slot: GuildSlot;
    label: string;
    open: boolean;
    /** "Opens at Lv 4 · Depot" while closed. */
    opensLabel: string | null;
    worn: string | null;
    designs: GuildDesignDto[];
  }>;
  workshop: {
    tier: 0 | 1 | 2;
    /** "Workshop I" / "Workshop II" / "Workshop opens at Lv 4 · Depot". */
    label: string;
    /** Vlad's print fee in US cents; null = not set (feeLabel says so). */
    feeUsdCents: number | null;
    feeLabel: string | null;
    skins: Array<{ id: string; name: string; hex: string; tier: 1 | 2; costLabel: string; deny: string | null }>;
    /** Members and the workshop skins each owns (the print's target picker). */
    members: Array<{ nickname: string; owns: string[] }>;
  };
  /** The caller's own orders still waiting for payment (resume with PayBox). */
  orders: Array<{ id: string; kind: "design" | "print"; itemId: string; name: string; nickname: string | null; intentId: string }>;
}
