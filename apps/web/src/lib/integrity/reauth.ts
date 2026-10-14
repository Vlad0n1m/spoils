import { SEASON_RULES } from "@extract/shared";
import type { SeasonLocks } from "./season-clock";
import type { StampedSession } from "./session-gate";

/**
 * Re-auth (GS §8.8): some actions need a sign-in less than SEASON_RULES.REAUTH_FRESH_MS ago — a password
 * sign-in or POST /api/account/reauth, a wallet signature (POST /api/wallet/link with the linked wallet),
 * or a fresh iDos sign-in (POST /api/idos/session). All of them stamp session.authAt.
 *   always:     linking or changing the payout address, taking a payout (WP-16);
 *   from T−30:  leaving, kicking, disbanding and handing over the lead of a guild.
 * Kept free of next/* (the routes bind it to the session, reauth-route.ts).
 */

export type ReauthAction = "payout_dest" | "payout_claim" | "guild_leave" | "guild_kick" | "guild_disband" | "guild_transfer";

const ALWAYS: ReadonlySet<ReauthAction> = new Set(["payout_dest", "payout_claim"]);

/** The action needs a fresh sign-in now. */
export function reauthRequired(action: ReauthAction, locks: SeasonLocks | null, now: number): boolean {
  if (ALWAYS.has(action)) return true;
  return !!locks && now >= locks.reauthFromAt && now < locks.endsAt;
}

/** The session signed in (or re-confirmed) less than REAUTH_FRESH_MS ago. */
export function freshAuth(s: StampedSession | null | undefined, now: number): boolean {
  const at = s?.authAt;
  return typeof at === "number" && Number.isFinite(at) && at <= now + 60_000 && now - at < SEASON_RULES.REAUTH_FRESH_MS;
}

/** The guild action that asks for a re-auth from T−30 (the rest never do). */
export function guildReauthAction(action: string): ReauthAction | null {
  switch (action) {
    case "leave":
      return "guild_leave";
    case "kick":
      return "guild_kick";
    case "disband":
      return "guild_disband";
    case "transfer":
      return "guild_transfer";
    default:
      return null;
  }
}

export const REAUTH_MESSAGE = "Confirm it's you first: sign in again, sign with your wallet or reopen the game from iDos.";
