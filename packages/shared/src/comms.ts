/**
 * In-raid pings and emotes (docs/GUILDS.md "Слой 1b", GAME_DESIGN §18c). No free text in a raid:
 * only these preset marks and phrases.
 *
 * - Ping (C2S.MARK, PingReqMsg): a mark at a world point with a kind. The server checks the rate
 *   (COMMS.PING_MAX per COMMS.PING_WINDOW_MS per runtime), clamps the point to the map and relays it
 *   in the `ev` batch (EventsMsg.pings) to the pinger and their party mates on the shard ONLY — the
 *   same audience as S2C.PARTY. Nobody outside the party ever learns a ping.
 * - Emote (C2S.EMOTE, EmoteReqMsg): a bubble over the player's head. Relayed (EventsMsg.emotes) to
 *   the player, to everyone whose published vision row shows the player (fog of war: no bubble for a
 *   hidden player) and to the player's party mates (they see each other through fog anyway). At most
 *   one per COMMS.EMOTE_COOLDOWN_MS.
 * Both are transient messages, never BattleState.
 */

export const COMMS = {
  /** A ping stays on screen this long. */
  PING_TTL_MS: 8_000,
  /** At most PING_MAX pings per PING_WINDOW_MS per player (server-checked, sliding window). */
  PING_MAX: 3,
  PING_WINDOW_MS: 5_000,
  /** An emote bubble stays this long. */
  EMOTE_TTL_MS: 3_000,
  /** At most one emote per this long per player (server-checked). */
  EMOTE_COOLDOWN_MS: 3_000,
} as const;

/** Ping kinds (wheel order, clockwise from the top). */
export const PING_KINDS = ["enemy", "loot", "go", "help", "extract"] as const;
export type PingKind = (typeof PING_KINDS)[number];

export const PING_LABELS: Readonly<Record<PingKind, string>> = {
  enemy: "Enemy",
  loot: "Loot",
  go: "Going here",
  help: "Need help",
  extract: "Extract",
};

/** Emotes (wheel order). */
export const EMOTES = ["gg", "thanks", "sorry", "hi", "follow"] as const;
export type EmoteId = (typeof EMOTES)[number];

export const EMOTE_LABELS: Readonly<Record<EmoteId, string>> = {
  gg: "GG",
  thanks: "Thanks!",
  sorry: "Sorry",
  hi: "Hi!",
  follow: "Follow me",
};

export function isPingKind(v: unknown): v is PingKind {
  return typeof v === "string" && (PING_KINDS as readonly string[]).includes(v);
}

export function isEmoteId(v: unknown): v is EmoteId {
  return typeof v === "string" && (EMOTES as readonly string[]).includes(v);
}

/** C2S.MARK: a ping of kind `k` at world point x/y. */
export interface PingReqMsg {
  k: PingKind;
  x: number;
  y: number;
}

/** C2S.EMOTE */
export interface EmoteReqMsg {
  e: EmoteId;
}

/**
 * EventsMsg.pings entry: kind, world point (integer px), the pinger's BattleState self key (the
 * S2C.PARTY mate key; the recipient's own key for its own pings) and nickname.
 */
export interface PingEvMsg {
  k: PingKind;
  x: number;
  y: number;
  by: string;
  name: string;
}

/** EventsMsg.emotes entry: the player's current state.players key and the emote. */
export interface EmoteEvMsg {
  id: string;
  e: EmoteId;
}

/**
 * Sliding-window rate check (pure, shared by the server's authority and the client's own pre-check):
 * true and `times` updated when one more event at `now` fits `max` per `windowMs`.
 */
export function takeRate(times: number[], now: number, max: number, windowMs: number): boolean {
  while (times.length > 0 && now - times[0]! >= windowMs) times.shift();
  if (times.length >= max) return false;
  times.push(now);
  return true;
}
