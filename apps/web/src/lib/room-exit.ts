import { CLOSE_CODES, WORLD_JOIN_ERR } from "@extract/shared";
import { playPageUrl } from "./play-url";

/** What the UI tells the player when a room kicks them or refuses the join. */
export interface RoomExit {
  title: string;
  message: string;
  /**
   * "retry" = run the join again (fresh /api/world/join + ticket); "back" = only go back to the lobby;
   * "reload" = this page is an older build than the server (map_mismatch): load the new one
   * (reloadForNewVersion).
   */
  action: "retry" | "back" | "reload";
  /**
   * Machine code of the reason when known: a WORLD_JOIN_ERR code ("exit_settling", "world_full", …)
   * or a close reason ("wiped", "not_in_world", "joined_elsewhere"). The menu uses it, e.g. it re-runs
   * the join after 2 s (≤ 5 times) on "exit_settling".
   */
  code?: string;
  /** The reason's detail when the UI needs it: map_mismatch's server map hash (reloadForNewVersion). */
  detail?: string;
}

/** Colyseus: the client (or the room's `disconnect()`) closed the connection on purpose. */
export const WS_CLOSE_CONSENTED = 4000;
/** Colyseus: the room was disposed while the client was in it (WS_CLOSE_WITH_ERROR). */
const WS_CLOSE_WITH_ERROR = 4002;

/**
 * Splits a game-server ServerError message "<code>" or "<code>:<detail>" (WORLD_JOIN_ERR, e.g.
 * "map_mismatch:<serverHash>", "loadout_rejected:expired") into its parts.
 */
export function splitJoinError(reason: string | undefined): { code: string; detail: string } {
  const r = (reason ?? "").trim();
  const i = r.indexOf(":");
  const code = (i < 0 ? r : r.slice(0, i)).toLowerCase();
  return { code, detail: i < 0 ? "" : r.slice(i + 1) };
}

/** Why the web refused a loadout at entry (EntryRejectReason) → a short sentence. */
const LOADOUT_DETAIL: Readonly<Record<string, string>> = {
  not_locked: "Your loadout was no longer locked (unlocked in another tab).",
  wrong_user: "That loadout belongs to another account.",
  expired: "The loadout lock expired before you got in.",
  already_active: "You already have a raider on the map.",
  entry_limit: "You've used every drop-in on this map.",
  shard_closed: "This map is closed for new entries.",
};

/** Join refusals of the battle room's onAuth (WORLD_JOIN_ERR), keyed by code. */
function worldJoinExit(code: string, detail: string): RoomExit | null {
  switch (code) {
    // Overlapping maps: when one map stops taking raiders the next one is already open, so a fresh
    // join lands there.
    case WORLD_JOIN_ERR.ENTRY_CLOSED:
      return { code, title: "Entry is closed", message: "That map just stopped taking new raiders. Try again to drop into the next one.", action: "retry" };
    case WORLD_JOIN_ERR.WORLD_FULL:
      // "world_full:party": the game server keeps room for a whole party drop (directory.ts).
      if (detail === "party") {
        return {
          code,
          title: "No room for your party",
          message: "This map can't fit your whole party right now. Try again in a moment, leave the party to drop in solo, or wait for the next map.",
          action: "retry",
        };
      }
      return { code, title: "The map is full", message: "The map is full right now. Try again in a moment.", action: "retry" };
    case WORLD_JOIN_ERR.MAP_GONE:
      return { code, title: "This map just wiped", message: "This map just wiped. Try again to drop into the next one.", action: "retry" };
    case WORLD_JOIN_ERR.EXIT_SETTLING:
      return { code, title: "Settling your last raid…", message: "Settling your last raid… You can drop in again in a moment.", action: "retry" };
    case WORLD_JOIN_ERR.IN_RAID:
      return {
        code,
        title: "Already on a map",
        message: "Your raider is still on another map. It settles shortly after that map wipes.",
        action: "back",
      };
    case WORLD_JOIN_ERR.ENTRY_LIMIT:
      return { code, title: "No drop-ins left", message: "You've dropped into this map 4 times. Wait for the next map.", action: "back" };
    case WORLD_JOIN_ERR.WEB_UNAVAILABLE:
      return { code, title: "Server busy", message: "The game server couldn't reach the account service. Try again.", action: "retry" };
    case WORLD_JOIN_ERR.LOADOUT_REJECTED:
      return {
        code,
        title: "Loadout not locked",
        message: `${LOADOUT_DETAIL[detail] ?? "Your loadout couldn't be locked for this map."} Your gear stayed in the stash. Try again to re-lock it.`,
        action: "retry",
      };
    case WORLD_JOIN_ERR.MAP_MISMATCH:
      return {
        code,
        title: "New version out",
        message: "SPOILS just got an update and this page is the old version. Reload to get the new one, then drop in again.",
        action: "reload",
        detail,
      };
    case WORLD_JOIN_ERR.INVALID_TICKET:
      return { code, title: "Join ticket expired", message: "Your ticket to this map is no longer valid. Try again.", action: "retry" };
    default:
      return null;
  }
}

/**
 * Maps a room close code / ServerError code (and the reason string the game server sends with
 * it, e.g. "entry_closed" or "loadout_rejected:expired") to a player-facing message. Returns null
 * for a normal close that needs no explanation (consented leave, normal WebSocket close, the
 * wipe close after the player already has an outcome — pass `hadOutcome`).
 */
export function describeRoomExit(code: number | undefined, reason?: string, opts: { hadOutcome?: boolean } = {}): RoomExit | null {
  const { code: r, detail } = splitJoinError(reason);
  if (code === CLOSE_CODES.WIPED || r === "wiped") {
    // The normal end of a map: with a result on screen there is nothing to explain.
    if (opts.hadOutcome) return null;
    return {
      code: "wiped",
      title: "The map wiped",
      message: "The map wiped. Anyone still on it was caught in the wipe.",
      action: "back",
    };
  }
  if (code === CLOSE_CODES.JOINED_ELSEWHERE || r === "joined_elsewhere") {
    return {
      code: "joined_elsewhere",
      title: "You joined from another tab",
      message: "This raider connected again from another tab or device, so this tab was disconnected.",
      action: "back",
    };
  }
  if (code === CLOSE_CODES.NOT_IN_WORLD || r === "not_in_world") {
    // Hex hop (WP-8, plan §5 п. 570): the map the raider was crossing into closed before the arrival; the raid settled there.
    if (detail === "crossing_closed") {
      return {
        code: "crossing_closed",
        title: "The crossing closed",
        message: "The map you were crossing into closed before you got there. Your raid has been settled.",
        action: "back",
      };
    }
    return {
      code: "not_in_world",
      title: "You're not on this map",
      message: "Your raider is no longer on this map. Drop in again from the menu.",
      action: "back",
    };
  }
  const world = worldJoinExit(r, detail);
  if (world) return world;
  // Legacy close code (a pre-v6 server): the loadout lock was released.
  if (code === CLOSE_CODES.LOADOUT_REJECTED) return worldJoinExit(WORLD_JOIN_ERR.LOADOUT_REJECTED, detail);
  if (code === undefined || code === WS_CLOSE_CONSENTED || code === 1000) return null;
  if (code === WS_CLOSE_WITH_ERROR) {
    return {
      code: "room_closed",
      title: "The room closed",
      message: "The game server closed the map unexpectedly. Try again.",
      action: "retry",
    };
  }
  return {
    code: "connection_lost",
    title: "Connection lost",
    message: `Lost the connection to the game server (code ${code}). Check your network and try again.`,
    action: "retry",
  };
}

/**
 * The battle room join failed (battle-screen's joinById, its attach deadline, or the renderer boot):
 * describeRoomExit's answer for a known refusal, else a plain sentence with Try again — never the
 * bare "battle_join_failed" or any other raw code (the caller logs it), nor the mid-raid "connection
 * lost" wording.
 */
export function describeJoinFailure(code: number | undefined, reason?: string): RoomExit {
  const known = describeRoomExit(code, reason);
  if (known && known.code !== "connection_lost") return known;
  return {
    code: "join_failed",
    title: "Couldn't drop in",
    message: "The game server didn't let this raid start. Check your connection and try again; if it keeps happening, reload the page.",
    action: "retry",
  };
}

const NEW_VERSION_KEY = "spoils:new-version-reload";

/**
 * map_mismatch: the server runs a newer build than this page, so load the new one. By itself only
 * once per server build (`force` = the player's Reload button): the iDos client's bundle lags the
 * server until it is uploaded again, and a second mismatch for the same build must stay on the
 * message instead of reloading in a loop. No session storage, no automatic reload. True when it
 * reloads.
 */
export function reloadForNewVersion(serverHash: string, force = false): boolean {
  if (typeof window === "undefined") return false;
  if (!force) {
    try {
      if (window.sessionStorage.getItem(NEW_VERSION_KEY) === serverHash) return false;
      window.sessionStorage.setItem(NEW_VERSION_KEY, serverHash);
    } catch {
      return false;
    }
  }
  window.location.assign(playPageUrl());
  return true;
}

/** Code + message of an error thrown by colyseus.js (ServerError on join, network errors, …). */
export function errorCodeAndReason(e: unknown): { code: number | undefined; reason: string } {
  if (e && typeof e === "object") {
    const code = (e as { code?: unknown }).code;
    const message = (e as { message?: unknown }).message;
    return {
      code: typeof code === "number" ? code : undefined,
      reason: typeof message === "string" ? message : "",
    };
  }
  return { code: undefined, reason: typeof e === "string" ? e : "" };
}
