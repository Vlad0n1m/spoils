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

/**
 * A signature of the linked wallet re-confirms the player only for a wallet linked no later than this
 * session last proved its owner (its sign-in or a re-auth, `authAt`). A session that linked the wallet
 * itself proves nothing by signing with it again: a stolen session (an iDos Bearer token) would link its
 * thief's wallet, sign once more and set the payout address to it. A session without `authAt` (stamped
 * before WP-13) has no such time: it re-confirms with a password or iDos.
 */
export function walletReauthCounts(walletLinkedAtMs: number, s: StampedSession | null | undefined): boolean {
  const at = s?.authAt;
  return typeof at === "number" && Number.isFinite(at) && Number.isFinite(walletLinkedAtMs) && walletLinkedAtMs <= at;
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

/**
 * Re-auth asked of an account (a 403 reauth_required): for REAUTH_WANTED_MS its next iDos launch checks
 * the iDos ticket again and counts as a re-auth (POST /api/idos/session, «reopen the game from iDos»),
 * so the shell already in players' hands needs no new build. Without such a request the launch stays a
 * cheap «same» answer with no iDos call. In-process (one web instance, docker-compose.yml); a restart
 * forgets it and the player re-confirms from the prompt instead (POST /api/idos/session { reauth: true }).
 */
export const REAUTH_WANTED_MS = 30 * 60_000;
const REAUTH_WANTED_MAX = 10_000;
const wanted = new Map<string, number>();

export function noteReauthWanted(userId: string, now = Date.now()): void {
  if (wanted.size >= REAUTH_WANTED_MAX) {
    for (const [k, at] of wanted) if (now - at >= REAUTH_WANTED_MS) wanted.delete(k);
    if (wanted.size >= REAUTH_WANTED_MAX) wanted.delete(wanted.keys().next().value!);
  }
  wanted.delete(userId.toLowerCase());
  wanted.set(userId.toLowerCase(), now);
}

export function reauthWanted(userId: string, now = Date.now()): boolean {
  const at = wanted.get(userId.toLowerCase());
  if (at === undefined) return false;
  if (now - at < REAUTH_WANTED_MS) return true;
  wanted.delete(userId.toLowerCase());
  return false;
}

export function clearReauthWanted(userId: string): void {
  wanted.delete(userId.toLowerCase());
}
