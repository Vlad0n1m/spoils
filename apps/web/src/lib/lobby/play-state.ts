/**
 * The big PLAY button's state (WORLD v6 spec §6.5). Pure: the menu feeds it the session, the stash,
 * the world status, /api/me/world, its local flags and the server-corrected clock; the tests cover
 * every row. The button only renders what this returns.
 */
import { freeKitLimitLabel, type LoadoutErrCode, type MeWorldDto, type WorldStatusDto } from "@extract/shared";
import type { WorldJoinErrorBody } from "./api-types";
import { fmtLocalHm, secsUntil, worldView } from "./world-clock";

export type PlayState =
  | { kind: "loading" }
  | { kind: "signed_out" }
  | { kind: "offline" }
  /**
   * amber: wipe < 15 min ("Short raid · 4 items at risk"); the countdown itself is on the world card.
   * `world`: the hex world line (HW §12.2) — `PLAY · Auto`, `PLAY · Mill Creek (T1)`, `Leader: Mill Creek`;
   * absent when the player has no choice (a newcomer sees plain PLAY).
   */
  | { kind: "ready"; sub: string; tone: "lime" | "amber"; world?: string }
  /** The world runs another protocol / layout than this shell (HW §12.2, §15): reload, no ticket spent. */
  | { kind: "update_required" }
  | { kind: "joining" }
  /** Entry is closed (closing) or the new map is starting (resetting), not armed. */
  | { kind: "closed"; label: "NEXT MAP" | "NEW MAP"; nextInS: number }
  /** "READY ✓ mm:ss" + Cancel: auto-enter when the map opens (tab visible). */
  | { kind: "armed"; nextInS: number }
  /** The caller's raider is still on this map (meWorld.activeEntry.rejoinable). */
  | { kind: "rejoin" }
  /** Gear is held by a raid that has not settled; `settlesAtLocal` "" = unknown. */
  | { kind: "gear_in_raid"; settlesAtLocal: string }
  | { kind: "error"; base: Exclude<PlayState, { kind: "error" }>; message: string; fix?: PlayFix };

/**
 * The bubble's next action: Fix loadout, Pick gear (the free-kit limit: bring your own), Try again, Sign in (the sign-in sheet: guest, sign in,
 * register), Reload (the page is out of date or the browser blocked the request) or Pick server (the World
 * panel's Servers tab: the hex join refused the server).
 */
export type PlayFix = "inventory" | "gear" | "retry" | "signin" | "reload" | "server";
export interface PlayError {
  message: string;
  fix?: PlayFix;
  /**
   * Free-kit limit (HW §8.6, WP-7 409 `entry_limit` with retryInMs): server-clock ms when the next free-kit
   * entry frees up. The bubble counts down freeKitLimitLabel to it and goes away at 0.
   */
  freeKitUntil?: number;
}

export type SessionKind = "anon" | "guest" | "user";

export interface PlayInput {
  session: { loading: boolean; kind: SessionKind };
  /**
   * Registered users only (null for guests and anon). `loaded` = /api/stash answered (or failed);
   * `inRaid` = the active loadout is in a raid; `atRisk` = uniques in the loadout PLAY would lock.
   */
  stash: { loaded: boolean; inRaid: boolean; atRisk: number; starterClaimed: boolean } | null;
  world: WorldStatusDto | null;
  /** /api/world/status keeps failing and nothing usable is cached. */
  worldError: boolean;
  /** /api/me/world: undefined while loading, null when unavailable (anon, or the call failed). */
  me: MeWorldDto | null | undefined;
  local: {
    /** POST /api/world/join (or the room join) is in flight. */
    joining: boolean;
    /** The cycle an armed PLAY waits for (sessionStorage `spoils.armed`), else null. */
    armedCycle: number | null;
    /** The last join failed with this (cleared by the next action). */
    error: PlayError | null;
    /** document.visibilityState !== "visible". */
    hidden: boolean;
    /** The last join answered in_raid: when the gear settles at the latest (wall ms). */
    inRaidUntil: number | null;
  };
  /** Server-corrected wall clock (ms). */
  now: number;
  /**
   * Hex world (WP-9, HW §12.2): `outdated` — the world map DTO speaks another protocol or layout than
   * this shell; `line` — playWorldLabel of the drop choice (null: no choice for this player).
   */
  hex?: { outdated: boolean; line: string | null };
  /** Local "HH:mm" formatter (injectable for tests). */
  fmtTime?: (ms: number) => string;
}

/** A wipe closer than this makes the raid "short" (amber PLAY). */
export const SHORT_RAID_MS = 15 * 60_000;
/**
 * A finished shard frees its entries' gear at the latest this long after the wipe (web
 * RAID_USER_VOID_GRACE_MS in lib/inventory/raids.ts; a server module, so the number is mirrored).
 */
export const SETTLE_GRACE_MS = 12 * 60_000;

const LOADING = { kind: "loading" } as const;

/** The risk half of the ready line: what the player stands to lose. */
export function riskLine(kind: SessionKind, atRisk: number): string {
  if (kind === "guest") return "Basic gear · loot isn't kept";
  if (atRisk <= 0) return "Basic gear · nothing at risk";
  return `${atRisk} ${atRisk === 1 ? "item" : "items"} at risk`;
}

function baseState(i: PlayInput): Exclude<PlayState, { kind: "error" }> {
  if (i.session.loading) return LOADING;
  // Before the session check: one-tap guest play starts the guest session inside the join.
  if (i.local.joining) return { kind: "joining" };
  if (i.session.kind === "anon") return { kind: "signed_out" };
  if (i.me === undefined) return LOADING;
  if (i.session.kind === "user" && !i.stash?.loaded) return LOADING;
  // A stale shell cannot join nor rejoin the hex world: ask for the update before anything spends a ticket.
  if (i.hex?.outdated) return { kind: "update_required" };

  const fmt = i.fmtTime ?? ((ms: number) => fmtLocalHm(ms));
  const active = i.me?.activeEntry ?? null;
  if (active?.rejoinable) return { kind: "rejoin" };
  if (active) return { kind: "gear_in_raid", settlesAtLocal: fmt(active.wipeAt + SETTLE_GRACE_MS) };
  if (i.local.inRaidUntil !== null && i.now < i.local.inRaidUntil) {
    return { kind: "gear_in_raid", settlesAtLocal: fmt(i.local.inRaidUntil) };
  }
  if (i.stash?.inRaid) return { kind: "gear_in_raid", settlesAtLocal: "" };

  const v = worldView(i.world, i.now);
  if (v.phase !== "open") {
    const nextInS = secsUntil(v.entryOpensAt, i.now);
    if (i.local.armedCycle === v.armCycle) return { kind: "armed", nextInS };
    return { kind: "closed", label: v.phase === "resetting" ? "NEW MAP" : "NEXT MAP", nextInS };
  }
  if ((i.worldError && !i.world) || v.online === false) return { kind: "offline" };
  // Armed for this cycle and the map just opened: the menu fires the auto-enter after its jitter.
  // A hidden tab never auto-enters (the menu turns it into a plain "ready" and pings the player).
  if (i.local.armedCycle === v.cycle && !i.local.hidden) return { kind: "armed", nextInS: 0 };
  // The wipe countdown lives on the world card right above: the sub-line only says what is at stake.
  const risk = riskLine(i.session.kind, i.stash?.atRisk ?? 0);
  const world = i.hex?.line ? { world: i.hex.line } : {};
  if (v.wipeAt - i.now < SHORT_RAID_MS) return { kind: "ready", sub: `Short raid · ${risk}`, tone: "amber", ...world };
  return { kind: "ready", sub: risk, tone: "lime", ...world };
}

/**
 * PLAY state at `i.now`. A join error wraps whatever the button would show otherwise, signed out
 * too (a failed one-tap guest start, an expired session).
 */
export function derivePlayState(i: PlayInput): PlayState {
  const base = baseState(i);
  const err = i.local.error;
  if (!err || base.kind === "loading" || base.kind === "joining") return base;
  if (err.freeKitUntil !== undefined) {
    const left = err.freeKitUntil - i.now;
    if (left <= 0) return base;
    return { kind: "error", base, message: freeKitLimitLabel(left), ...(err.fix ? { fix: err.fix } : {}) };
  }
  return { kind: "error", base, message: err.message, ...(err.fix ? { fix: err.fix } : {}) };
}

/** Pressing the button: what the menu does in this state (null = nothing, the button is inert). */
export type PlayAction = "join" | "arm" | "disarm" | "signin" | "retry_status" | "reload" | null;

export function playAction(s: PlayState): PlayAction {
  switch (s.kind) {
    case "ready":
    case "rejoin":
      return "join";
    case "closed":
      return "arm";
    case "armed":
      return "disarm";
    case "signed_out":
      return "signin";
    case "offline":
      return "retry_status";
    case "update_required":
      return "reload";
    case "error":
      return playAction(s.base);
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------- join failures

const LOADOUT_CODES: ReadonlySet<string> = new Set<LoadoutErrCode>([
  "bad_item",
  "dup_slot",
  "bad_slot",
  "no_backpack_room",
  "item_unavailable",
  "bad_qty",
  "not_enough",
]);

/** How the menu reacts to a failed POST /api/world/join (`status` 0 = network error). */
export type JoinFailure =
  /** entry_closed: adopt the server clock; the button shows NEXT MAP / NEW MAP by itself. */
  | { kind: "closed" }
  /** world_starting / world_full: try again after `afterMs` (the menu gives up after 3 tries). */
  | { kind: "retry"; afterMs: number; message: string }
  /** in_raid: gear held by an unsettled raid. */
  | { kind: "in_raid"; settlesAt: number | null }
  /** 426 update_required (HW §12.2, §15): this shell speaks another PROTOCOL_V / world digest — PLAY becomes UPDATE. */
  | { kind: "update_required" }
  /**
   * The hex join refused the drop choice (WP-7 hexJoin): the menu drops that part of the choice first, so the
   * next press is not the same refusal — `tile` (tile_closed / tile_full / side_full / bad_tile): the explicit
   * T1 pick goes back to Auto and Try again drops there; `server` (server_full / server_closed / no_server): the
   * page's server pick is cleared and Pick server opens the server list.
   */
  | { kind: "pick"; reset: "tile" | "server"; error: PlayError }
  | { kind: "error"; error: PlayError };

const NO_NETWORK = "Couldn't reach the server. Check your connection and try again.";
/** WP-7 hexJoin refusals of an explicit tile, in player words (the pick then goes back to Auto). */
const TILE_REFUSALS: Readonly<Record<string, string>> = {
  tile_closed: "That tile is not taking new raiders right now",
  tile_full: "That tile is full",
  side_full: "Your side holds every seat it may on that tile",
  bad_tile: "That tile can't be picked",
};
const RESTARTING = "The server is restarting. Try again in a few seconds.";
const BLOCKED = "Your browser blocked the request. Reload the page and try again.";

/**
 * Every refusal in player words with a next action (FTUE 11.10): the API's own sentence where it has
 * one, else ours; a raw code or HTTP status never reaches the bubble (play-controller logs it).
 */
export function classifyJoinFailure(status: number, body: Partial<WorldJoinErrorBody> | null, localNow: number = Date.now()): JoinFailure {
  const code: string = typeof body?.error === "string" ? body.error : "";
  const message = typeof body?.message === "string" && body.message ? body.message : "";
  if (status === 401 || code === "unauthenticated" || code === "no_user") {
    return { kind: "error", error: { message: "Your session expired. Sign in again or play as a guest.", fix: "signin" } };
  }
  if (code === "guest_play_disabled") {
    return { kind: "error", error: { message: "Guest play is off right now. Sign in or register to drop in.", fix: "signin" } };
  }
  if (code === "entry_closed") return { kind: "closed" };
  if (status === 426 || code === "update_required") return { kind: "update_required" };
  // HW §7.6 step 10: the raider is mid-hop (the last hop is `reserved`): the answer comes within a second.
  if (code === "in_transit") {
    const after = typeof body?.retryInMs === "number" && body.retryInMs > 0 ? Math.min(body.retryInMs, 5_000) : 1_000;
    return { kind: "retry", afterMs: after, message: message || "Your raider is crossing to another tile. Try again in a moment." };
  }
  const tileWhy = TILE_REFUSALS[code];
  if (tileWhy) return { kind: "pick", reset: "tile", error: { message: `${tileWhy} — switched to Auto.`, fix: "retry" } };
  if (code === "server_full" || code === "server_closed" || code === "no_server") {
    const fallback = code === "server_full" ? "That server is full. Pick another one." : code === "server_closed" ? "That server is not taking new raiders. Pick another one." : "That server is not open. Pick another one.";
    return { kind: "pick", reset: "server", error: { message: message || fallback, fix: "server" } };
  }
  if (code === "world_starting" || code === "world_full") {
    const after = typeof body?.retryInMs === "number" && body.retryInMs > 0 ? Math.min(body.retryInMs, 15_000) : 3_000;
    const fallback = code === "world_full" ? "The map is full right now. Try again in a moment." : "The map is starting up. Try again in a few seconds.";
    return { kind: "retry", afterMs: after, message: message || fallback };
  }
  if (code === "in_raid") {
    return { kind: "in_raid", settlesAt: typeof body?.settlesAt === "number" ? body.settlesAt : null };
  }
  if (code === "not_on_map") {
    return { kind: "error", error: { message: "Your raider is no longer on the map. Drop in again.", fix: "retry" } };
  }
  // The free-kit limit (WP-7, ENTRY.FREE_KIT_LIMIT) carries retryInMs: a live `next in 12:30`, and own gear
  // gets in now. Without it, entry_limit is the per-map drop-in cap.
  if (code === "entry_limit" && typeof body?.retryInMs === "number" && body.retryInMs > 0) {
    const at = typeof body.serverTime === "number" && body.serverTime > 0 ? body.serverTime : localNow;
    return { kind: "error", error: { message: freeKitLimitLabel(body.retryInMs), fix: "gear", freeKitUntil: at + body.retryInMs } };
  }
  if (code === "entry_limit") {
    return { kind: "error", error: { message: message || "You've dropped into this map too many times. The next map opens soon." } };
  }
  if (LOADOUT_CODES.has(code)) {
    return { kind: "error", error: { message: message || "Your loadout needs fixing.", fix: "inventory" } };
  }
  if (code === "conflict") {
    return { kind: "error", error: { message: message || "Your loadout is being locked in another tab.", fix: "retry" } };
  }
  if (code === "bad_body") {
    return { kind: "error", error: { message: "Your loadout didn't load right. Reload the page and try again.", fix: "reload" } };
  }
  if (code === "cross_site" || code === "unsupported_media_type") return { kind: "error", error: { message: BLOCKED, fix: "reload" } };
  if (status === 0) return { kind: "error", error: { message: NO_NETWORK, fix: "retry" } };
  if (status === 429) return { kind: "error", error: { message: "Too many tries in a row. Wait a few seconds and try again.", fix: "retry" } };
  if (status >= 500) return { kind: "error", error: { message: message || RESTARTING, fix: "retry" } };
  return { kind: "error", error: { message: message || "Couldn't drop in. Try again.", fix: "retry" } };
}

/**
 * POST /api/auth/guest refused (one-tap guest play: PLAY → Play as guest) → the PLAY bubble.
 * `retryAfterSec` = the 429's Retry-After.
 */
export function guestStartFailure(status: number, code: string | undefined, retryAfterSec?: number): PlayError {
  if (status === 429 || code === "rate_limited") {
    const wait = retryAfterSec && retryAfterSec > 0 ? `in ${retryAfterSec} s` : "in a minute";
    return { message: `Too many new guests from your network. Try again ${wait}, or sign in.`, fix: "retry" };
  }
  if (code === "guest_play_disabled") return { message: "Guest play is off right now. Sign in or register to drop in.", fix: "signin" };
  if (code === "cross_site" || code === "unsupported_media_type") return { message: BLOCKED, fix: "reload" };
  if (status === 0) return { message: NO_NETWORK, fix: "retry" };
  if (status >= 500) return { message: RESTARTING, fix: "retry" };
  return { message: "Couldn't start a guest raid. Try again.", fix: "retry" };
}
