/**
 * Guilds, layer 1 (docs/GUILDS.md "Слой 1"): limits shared by the web (lib/guild), the lobby and the
 * battle client (the `[TAG]` before a nickname). Guilds give people and cosmetics, never power:
 * guildmates outside your party are NOT allies (friendly fire stays on, no positions through fog).
 */
export const GUILD = {
  /** Members of one guild, leader included. */
  MAX_MEMBERS: 20,
  /**
   * Price of founding a guild in CR, debited once through the CR ledger (reason `guild_create`). Vlad's pivot
   * of 21.10 brought back the 5 000 CR price of layer 1 (the $10-in-SPOILS founding of 14.10 is gone).
   */
  CREATE_CR: 5_000,
  NAME_MIN: 3,
  NAME_MAX: 24,
  TAG_MIN: 2,
  TAG_MAX: 4,
  DESCRIPTION_MAX: 200,
  /** A guild invite lives this long. */
  INVITE_TTL_MS: 24 * 60 * 60_000,
  /** Open join requests one player may have at a time. */
  MAX_OPEN_REQUESTS: 5,
  /** After leaving or being kicked: no other guild for this long. */
  LEAVE_COOLDOWN_MS: 12 * 60 * 60_000,
  /** A disbanded guild's tag stays reserved this long. */
  TAG_HOLD_MS: 7 * 24 * 60 * 60_000,
  /** Guild chat: message length (lib/guild/rules.ts cleanChatText). */
  CHAT_MAX_CHARS: 200,
  /**
   * Old shell only: the history the pre-WP-14 guild chat kept per guild (now the chat's retention, CHAT). No code
   * here reads it; the deployed old shell has its own copy. Goes with shell build #1 (HW §11.7).
   */
  CHAT_KEEP: 200,
  /** Guild chat throttle per player: one message per CHAT_GAP_MS, CHAT_PER_MIN a minute. */
  CHAT_GAP_MS: 2_000,
  CHAT_PER_MIN: 30,
  /**
   * Old shell only: its guild panel's chat tab polled /api/guild/chat this often. The WP-14 Guild panel reads the dock's
   * poll (lib/chat/client.ts); no code here reads it. Goes with shell build #1 (HW §11.7).
   */
  CHAT_POLL_MS: 4_000,
} as const;

export type GuildRole = "leader" | "officer" | "member";
export type GuildJoinMode = "open" | "request" | "invite";
export const GUILD_JOIN_MODES: readonly GuildJoinMode[] = ["open", "request", "invite"];

/** A guild tag as stored and shown: 2–4 of A–Z 0–9, upper case. */
export const GUILD_TAG_RE = /^[A-Z0-9]{2,4}$/;

/** A typed tag ("  [ab1] " → "AB1"), or null when it cannot be one. */
export function parseGuildTag(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().replace(/^\[/, "").replace(/\]$/, "").toUpperCase();
  return GUILD_TAG_RE.test(s) ? s : null;
}

/** "[TAG] Nick" (just the nickname without a tag). */
export function taggedName(nickname: string, tag?: string | null): string {
  return tag ? `[${tag}] ${nickname}` : nickname;
}
