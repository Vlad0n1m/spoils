/**
 * Getting a raider back on the map after a page reload or a dropped socket. The game server keeps a
 * raider who drops out of combat hidden and safe for WORLD.DISCONNECT_SHELTER_MS (Match.detach), so
 * the client should be back well inside that window, without a button press:
 * - page load: the menu joins by itself once, on its first answer, when /api/me/world says the
 *   raider is rejoinable (autoRejoinStep); the REJOIN button stays as the fallback;
 * - mid-raid socket drop: the battle screen fetches a rejoin-only ticket and reconnects a few times
 *   with backoff (reconnectDelayMs) before it shows the exit screen.
 * Pure parts here (tests: reconnect.test.ts); fetchRejoinTicket is the one network call.
 */
import type { JoinTicket, WorldJoinResponse } from "@extract/shared";
import type { RoomExit } from "../room-exit";
import { CLIENT_PROTOCOL_V, joinHexOf, type JoinHexDto } from "./hex-dto";

export const RECONNECT = {
  /** Automatic reconnects after a mid-raid socket drop before the exit screen shows. */
  MAX_TRIES: 3,
  /** Backoff of try n (1-based): BASE_MS × 2^(n−1) → 1 s, 2 s, 4 s. */
  BASE_MS: 1_000,
  /**
   * HW §7.6 step 10: a rejoin while the last hop is `reserved` answers 409 `in_transit` with retryInMs 1 000 —
   * the hop commits or aborts within seconds. Asked again after retryInMs (clamped to IN_TRANSIT_MIN_MS …
   * IN_TRANSIT_MAX_MS, IN_TRANSIT_MS without it), at most MAX_IN_TRANSIT_WAITS times; these waits are not tries.
   */
  IN_TRANSIT_MS: 1_000,
  IN_TRANSIT_MIN_MS: 250,
  IN_TRANSIT_MAX_MS: 5_000,
  MAX_IN_TRANSIT_WAITS: 15,
} as const;

export function reconnectDelayMs(attempt: number): number {
  return RECONNECT.BASE_MS * 2 ** Math.max(0, Math.floor(attempt) - 1);
}

/**
 * Reconnect by itself after the room closed on us? Only an abnormal socket close ("connection_lost":
 * not a kick, a wipe, another tab or the room's own close) while the raider is still on the map as far
 * as this client knows (no death / extract outcome yet).
 */
export function shouldAutoReconnect(exit: RoomExit | null, hadOutcome: boolean): boolean {
  return !!exit && exit.code === "connection_lost" && !hadOutcome;
}

/**
 * A failed rejoin-only POST /api/world/join: stop trying (true) or try again after the backoff.
 * Final: the raider is not on the map any more (not_on_map, in_raid), or the session is gone.
 * Network errors (status 0), 5xx, world_starting and the like are worth another try.
 */
export function rejoinFailureIsFinal(status: number, error: string): boolean {
  if (status === 401 || status === 403) return true;
  if (status === 426) return true;
  return ["not_on_map", "in_raid", "unauthenticated", "no_user", "entry_limit", "entry_closed", "guest_play_disabled", "update_required"].includes(error);
}

/** What a failed rejoin-only POST leads to: ask again soon (mid-hop), the next backoff try, or the exit screen. */
export type RejoinStep = { kind: "wait_transit"; waitMs: number } | { kind: "backoff" } | { kind: "give_up" };

/**
 * After a failed rejoin (`transitWaits` = in_transit waits already spent this drop): 409 `in_transit` waits
 * retryInMs and asks again without spending a reconnect try (HW §7.6 step 10); past MAX_IN_TRANSIT_WAITS it
 * falls back to the normal backoff. A final failure (rejoinFailureIsFinal) gives up.
 */
export function rejoinStepAfter(fail: { final: boolean; error: string; retryInMs?: number }, transitWaits: number): RejoinStep {
  if (fail.error === "in_transit" && transitWaits < RECONNECT.MAX_IN_TRANSIT_WAITS) {
    const ms = typeof fail.retryInMs === "number" && Number.isFinite(fail.retryInMs) && fail.retryInMs > 0 ? fail.retryInMs : RECONNECT.IN_TRANSIT_MS;
    return { kind: "wait_transit", waitMs: Math.min(RECONNECT.IN_TRANSIT_MAX_MS, Math.max(RECONNECT.IN_TRANSIT_MIN_MS, ms)) };
  }
  return fail.final ? { kind: "give_up" } : { kind: "backoff" };
}

export type AutoRejoinStep = "wait" | "join" | "skip";

/**
 * Page-load auto-rejoin, decided once per page load on the menu's first settled PLAY state:
 * "join" when it is REJOIN and the tab is visible, "wait" while loading / joining / hidden, "skip"
 * (decided: never again this load) for any other state. A raider the player left on purpose later in
 * the same page load (Leave → menu → REJOIN) is never joined by itself.
 */
export function autoRejoinStep(baseKind: string, visible: boolean): AutoRejoinStep {
  if (baseKind === "loading" || baseKind === "joining") return "wait";
  if (baseKind !== "rejoin") return "skip";
  return visible ? "join" : "wait";
}

export type RejoinTicketResult =
  | { ok: true; ticket: JoinTicket; roomId: string; matchId: string; hex: JoinHexDto | null }
  | { ok: false; final: boolean; status: number; error: string; retryInMs?: number };

/**
 * POST /api/world/join { rejoinOnly: true, protocolV }: a fresh ticket for the caller's active entry, never a new
 * entry. The hex world (WP-7 hexJoin) checks `protocolV` before the rejoin (another one → 426) and answers
 * the room's map, hash and host path in `hex` (the ticket carries none of them); the Steppe ignores both.
 */
export async function fetchRejoinTicket(): Promise<RejoinTicketResult> {
  let status = 0;
  let body: unknown = null;
  try {
    const res = await fetch("/api/world/join", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rejoinOnly: true, protocolV: CLIENT_PROTOCOL_V }),
    });
    status = res.status;
    body = await res.json().catch(() => null);
  } catch {
    status = 0;
  }
  const r = body as Partial<WorldJoinResponse> | null;
  if (status >= 200 && status < 300 && r && r.rejoin === true && r.ticket && typeof r.roomId === "string" && r.roomId) {
    return { ok: true, ticket: r.ticket, roomId: r.roomId, matchId: typeof r.matchId === "string" ? r.matchId : "", hex: joinHexOf(r) };
  }
  const error = typeof (body as { error?: unknown } | null)?.error === "string" ? (body as { error: string }).error : "";
  const retryInMs = (body as { retryInMs?: unknown } | null)?.retryInMs;
  return { ok: false, final: rejoinFailureIsFinal(status, error), status, error, ...(typeof retryInMs === "number" ? { retryInMs } : {}) };
}
