/**
 * Guild rules as pure functions (docs/GUILDS.md layer 1; the DB service in guild.ts feeds them rows
 * and counts, the tests cover every branch). Limits come from @extract/shared GUILD.
 */
import {
  BASE,
  GUILD,
  GUILD_JOIN_MODES,
  GUILD_TAG_RE,
  lastMemberLabel,
  leaveCooldownLabel,
  printDenyLabel,
  rationDenyLabel,
  seasonTagHoldLabel,
  storageDenyLabel,
  upgradeDenyLabel,
  type GuildJoinMode,
  type GuildRole,
} from "@extract/shared";
import { badTag, hasProfanity, maskProfanity } from "./name-filter";
import type { GuildErrCode } from "./types";

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------- names, tags, text

/** Letters (any script), digits, spaces and - _ ' . inside; spaces collapsed. */
const NAME_CHARS_RE = /^[\p{L}\p{N}][\p{L}\p{N} _'.-]*$/u;

/** A guild name as typed → the stored form, or the reason it is refused. */
export function parseGuildName(raw: unknown): { ok: true; name: string } | { ok: false; code: GuildErrCode } {
  if (typeof raw !== "string") return { ok: false, code: "bad_name" };
  const name = raw.trim().replace(/\s+/g, " ");
  if (name.length < GUILD.NAME_MIN || name.length > GUILD.NAME_MAX || !NAME_CHARS_RE.test(name)) return { ok: false, code: "bad_name" };
  if (hasProfanity(name)) return { ok: false, code: "bad_name" };
  return { ok: true, name };
}

/** A guild tag as typed (any case, optional brackets) → upper case, or the reason it is refused. */
export function parseNewTag(raw: unknown): { ok: true; tag: string } | { ok: false; code: GuildErrCode } {
  if (typeof raw !== "string") return { ok: false, code: "bad_tag" };
  const tag = raw.trim().replace(/^\[/, "").replace(/\]$/, "").toUpperCase();
  if (!GUILD_TAG_RE.test(tag) || badTag(tag)) return { ok: false, code: "bad_tag" };
  return { ok: true, tag };
}

/** A description: trimmed, ≤ GUILD.DESCRIPTION_MAX, clean (profanity refuses it). */
export function parseDescription(raw: unknown): { ok: true; text: string } | { ok: false; code: GuildErrCode } {
  if (typeof raw !== "string") return { ok: false, code: "bad_text" };
  const text = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().replace(/ {2,}/g, " ");
  if (text.length > GUILD.DESCRIPTION_MAX || hasProfanity(text)) return { ok: false, code: "bad_text" };
  return { ok: true, text };
}

/** One chat line: one line of text, 1..GUILD.CHAT_MAX_CHARS after trimming, profanity masked. null = refused. */
export function cleanChatText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().replace(/ {2,}/g, " ");
  if (text.length === 0 || text.length > GUILD.CHAT_MAX_CHARS) return null;
  return maskProfanity(text);
}

export function isJoinMode(v: unknown): v is GuildJoinMode {
  return typeof v === "string" && (GUILD_JOIN_MODES as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------- roles

const RANK: Record<GuildRole, number> = { leader: 2, officer: 1, member: 0 };

/** Officers and the leader invite, answer requests, delete chat lines. */
export function isOfficer(role: GuildRole | null | undefined): boolean {
  return role === "leader" || role === "officer";
}

/**
 * Kicking: the leader kicks anyone but themselves, an officer kicks plain members only.
 * null = allowed.
 */
export function kickDecision(actor: GuildRole, target: GuildRole, self: boolean): GuildErrCode | null {
  if (self) return "self";
  if (!isOfficer(actor)) return "not_officer";
  if (RANK[target] >= RANK[actor]) return "rank";
  return null;
}

/** Promote (member → officer) / demote (officer → member): the leader only. */
export function rankChangeDecision(actor: GuildRole, target: GuildRole, self: boolean, action: "promote" | "demote"): GuildErrCode | null {
  if (self) return "self";
  if (actor !== "leader") return "not_leader";
  if (action === "promote" && target !== "member") return "rank";
  if (action === "demote" && target !== "officer") return "rank";
  return null;
}

/**
 * A delayed action (M-5, M-6, the top-10 delay; guild_pending_actions) is re-checked against the guild as
 * it is now — when it falls due, and after every role change — exactly as if its actor asked again:
 * - kick: the actor is still in the guild and may kick the target's rank (kickDecision), and a kick of a
 *   big contributor (≥ BASE.BIG_KICK_SHARE of the guild's season points now) is still the leader's;
 * - transfer: the actor still leads, the target is still a member on a main seat;
 * - disband: the actor still leads (the M-6 lock is checked by the caller: it needs the board).
 * `actor` / `target` — their roles in this guild now (null = not a member any more).
 */
export function pendingAllowed(i: {
  kind: "kick" | "transfer" | "disband";
  actor: GuildRole | null;
  target: GuildRole | null;
  targetRecruit: boolean;
  bigKick: boolean;
}): boolean {
  switch (i.kind) {
    case "kick":
      return i.actor !== null && i.target !== null && kickDecision(i.actor, i.target, false) === null && (!i.bigKick || i.actor === "leader");
    case "transfer":
      return i.actor === "leader" && i.target !== null && i.target !== "leader" && !i.targetRecruit;
    case "disband":
      return i.actor === "leader";
  }
}

/**
 * Who leads after the leader leaves (docs/GUILDS.md): the longest-serving officer, else the
 * longest-serving member; null = nobody is left (the guild is disbanded). Ties: the smaller user id.
 */
export function successorOf<T extends { userId: string; role: GuildRole; joinedAt: number }>(rest: readonly T[]): T | null {
  const by = (a: T, b: T) => a.joinedAt - b.joinedAt || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0);
  const officers = rest.filter((m) => m.role === "officer").sort(by);
  if (officers[0]) return officers[0];
  return [...rest].sort(by)[0] ?? null;
}

// ---------------------------------------------------------------------------- joining

/** The pause after leaving / a kick still runs at `now`. */
export function inCooldown(until: number | null, now: number): boolean {
  return until !== null && now < until;
}

export function cooldownUntil(now: number): number {
  return now + GUILD.LEAVE_COOLDOWN_MS;
}

export function inviteExpiresAt(now: number): number {
  return now + GUILD.INVITE_TTL_MS;
}

/**
 * The caller joins a guild (create, open join, an accepted invite, an accepted request): not in a
 * guild, no pause running, and the guild has a free place. `full` (WP-12, M-1/M-2: no main seat and no
 * recruit seat for this player's level, seatFor) wins over the plain member count. null = allowed.
 */
export function joinDecision(i: { inGuild: boolean; cooldownUntil: number | null; now: number; members: number | null; full?: boolean }): GuildErrCode | null {
  if (i.inGuild) return "in_guild";
  if (inCooldown(i.cooldownUntil, i.now)) return "cooldown";
  if (i.full ?? (i.members !== null && i.members >= GUILD.MAX_MEMBERS)) return "guild_full";
  return null;
}

/** A join request to a guild in `mode`. null = allowed. */
export function requestDecision(i: {
  mode: GuildJoinMode;
  inGuild: boolean;
  cooldownUntil: number | null;
  now: number;
  openRequests: number;
  already: boolean;
  members: number;
  /** WP-12: no seat for this player (seatFor); wins over `members`. */
  full?: boolean;
}): GuildErrCode | null {
  if (i.inGuild) return "in_guild";
  if (inCooldown(i.cooldownUntil, i.now)) return "cooldown";
  if (i.mode === "invite") return "invite_only";
  if (i.mode === "open") return "is_open";
  if (i.already) return "already_requested";
  if (i.openRequests >= GUILD.MAX_OPEN_REQUESTS) return "request_limit";
  if (i.full ?? i.members >= GUILD.MAX_MEMBERS) return "guild_full";
  return null;
}

/** An invite from an officer to `target`. null = allowed. */
export function inviteDecision(i: {
  actor: GuildRole;
  self: boolean;
  targetInGuild: "mine" | "other" | null;
  alreadyInvited: boolean;
  members: number;
  /** WP-12: no seat for the invited player (seatFor); wins over `members`. */
  full?: boolean;
}): GuildErrCode | null {
  if (i.self) return "self";
  if (!isOfficer(i.actor)) return "not_officer";
  if (i.targetInGuild === "mine") return "already_member";
  if (i.targetInGuild === "other") return "target_in_guild";
  if (i.alreadyInvited) return "already_invited";
  if (i.full ?? i.members >= GUILD.MAX_MEMBERS) return "guild_full";
  return null;
}

// ---------------------------------------------------------------------------- chat throttle

/**
 * Guild chat throttle per player: one message per GUILD.CHAT_GAP_MS and GUILD.CHAT_PER_MIN in any
 * 60 s. Per process, bounded by `maxKeys` (least recently used dropped first).
 */
export class ChatLimiter {
  private readonly sent = new Map<string, number[]>();

  constructor(private readonly maxKeys = 10_000) {}

  /** Takes a slot for `key` at `now`; retryAfterSec when refused. */
  take(key: string, now = Date.now()): { ok: true } | { ok: false; retryAfterSec: number } {
    const times = (this.sent.get(key) ?? []).filter((t) => now - t < 60_000);
    const last = times[times.length - 1];
    if (last !== undefined && now - last < GUILD.CHAT_GAP_MS) {
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((GUILD.CHAT_GAP_MS - (now - last)) / 1000)) };
    }
    if (times.length >= GUILD.CHAT_PER_MIN) {
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((60_000 - (now - times[0]!)) / 1000)) };
    }
    times.push(now);
    this.sent.delete(key);
    this.sent.set(key, times);
    for (const k of this.sent.keys()) {
      if (this.sent.size <= this.maxKeys) break;
      this.sent.delete(k);
    }
    return { ok: true };
  }
}

// ---------------------------------------------------------------------------- error text and status

export const GUILD_ERR: Readonly<Record<GuildErrCode, { status: number; message: string }>> = {
  unauthenticated: { status: 401, message: "Sign in first." },
  guest: { status: 403, message: "Register to join a guild." },
  bad_body: { status: 400, message: "That request is malformed." },
  rate_limited: { status: 429, message: "Too many requests. Wait a moment and try again." },
  not_found: { status: 404, message: "No such raider or guild." },
  self: { status: 400, message: "That's you." },
  no_guild: { status: 409, message: "You're not in a guild." },
  in_guild: { status: 409, message: "Leave your guild first." },
  cooldown: { status: 409, message: `You left a guild recently. ${leaveCooldownLabel()}.` },
  bad_name: { status: 400, message: `Guild names are ${GUILD.NAME_MIN}–${GUILD.NAME_MAX} letters, digits or spaces, and must be clean.` },
  bad_tag: { status: 400, message: `Tags are ${GUILD.TAG_MIN}–${GUILD.TAG_MAX} letters A–Z or digits, and must be clean.` },
  bad_text: { status: 400, message: "That text can't be used." },
  name_taken: { status: 409, message: "A guild with that name already exists." },
  tag_taken: {
    status: 409,
    message: `That tag is taken (a disbanded guild's tag frees up ${GUILD.TAG_HOLD_MS / DAY_MS} days later; ${seasonTagHoldLabel().replace(/^A/, "a")}).`,
  },
  create_pending: { status: 409, message: "You are already paying for another guild. Finish or wait out that payment first." },
  not_officer: { status: 403, message: "Only officers and the leader can do that." },
  not_leader: { status: 403, message: "Only the guild leader can do that." },
  rank: { status: 403, message: "You can't do that to this member." },
  not_member: { status: 404, message: "They're not in your guild." },
  guild_full: {
    status: 409,
    message: `A guild holds ${GUILD.MAX_MEMBERS} raiders, plus ${BASE.RECRUIT_SLOTS} recruits below level ${BASE.RECRUIT_BELOW_LEVEL}.`,
  },
  target_in_guild: { status: 409, message: "They're already in a guild." },
  already_member: { status: 409, message: "Already in your guild." },
  already_invited: { status: 409, message: "Already invited." },
  no_invite: { status: 404, message: "That invite is gone." },
  invite_expired: { status: 410, message: "That invite expired." },
  request_limit: { status: 409, message: `You have ${GUILD.MAX_OPEN_REQUESTS} requests open. Cancel one first.` },
  already_requested: { status: 409, message: "Request already sent." },
  no_request: { status: 404, message: "That request is gone." },
  invite_only: { status: 403, message: "This guild is invite only." },
  request_only: { status: 409, message: "This guild takes requests: send one and an officer will let you in." },
  is_open: { status: 409, message: "This guild is open: just join it." },
  chat_slow: { status: 429, message: "Slow down a little." },
  no_message: { status: 404, message: "That message is gone." },
  already_reported: { status: 409, message: "Already reported." },
  // --- WP-12 (GS §4–§5): the texts with a rule number come from the rules book.
  officer_cap: { status: 409, message: "The base level allows no more officers. Upgrade the base first." },
  last_member: { status: 409, message: lastMemberLabel(false) },
  no_pending: { status: 404, message: "Nothing is pending there." },
  disband_locked: { status: 409, message: BASE.DISBAND_LOCKED_LABEL },
  confirm_tag: { status: 400, message: "Type the guild's tag to confirm." },
  max_level: { status: 409, message: upgradeDenyLabel("max_level") },
  level_changed: { status: 409, message: "The base level just changed. Look again." },
  gate: { status: 409, message: upgradeDenyLabel("gate") },
  not_enough_bp: { status: 409, message: upgradeDenyLabel("bp") },
  oil_reserve: { status: 409, message: upgradeDenyLabel("oil_reserve") },
  ration_asleep: { status: 409, message: `${rationDenyLabel("asleep")}. ${BASE.RATION.REFUEL_LABEL}.` },
  ration_claimed: { status: 409, message: rationDenyLabel("claimed") },
  ration_tenure: { status: 409, message: rationDenyLabel("tenure") },
  ration_account_age: { status: 409, message: rationDenyLabel("account_age") },
  ration_level: { status: 409, message: rationDenyLabel("level") },
  ration_session: { status: 409, message: rationDenyLabel("no_session") },
  bad_kit: { status: 400, message: "Pick the ammo of your gun." },
  storage_tenure: { status: 409, message: storageDenyLabel("tenure") },
  storage_bound: { status: 409, message: storageDenyLabel("bound") },
  storage_full: { status: 409, message: storageDenyLabel("full") },
  storage_take_limit: { status: 409, message: storageDenyLabel("take_limit") },
  storage_gone: { status: 404, message: "That is not in the storage (or your stash) any more." },
  // B-7 designs and the workshop (GS §4.6).
  design_unknown: { status: 404, message: "No such design." },
  design_off_sale: { status: 409, message: "That design is not on sale yet." },
  design_owned: { status: 409, message: "The guild already owns that design." },
  design_not_owned: { status: 409, message: "Buy that design for the guild first." },
  slot_locked: { status: 409, message: "The base level has not opened that slot yet." },
  cosmetic_pending: { status: 409, message: "Another officer is paying for that right now." },
  print_workshop: { status: 409, message: "The base's workshop can't print that skin yet." },
  print_fee: { status: 409, message: printDenyLabel("fee") },
  print_owned: { status: 409, message: printDenyLabel("owned") },
  // --- WP-10 (GS B-2): a donation of a resource the stash does not hold.
  nothing_to_donate: { status: 409, message: "You have none of that resource in your stash." },
};
