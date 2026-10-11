/**
 * Pure rules at the edges of a raid (FTUE 11.10): the wipe pill while "Dropping in…" runs, browser
 * Back on the raid screen, "Play again" from the result screen and the guest's register call there.
 * Used by components/battle-screen.tsx, match-outcome-overlay.tsx and menu/play-again.tsx.
 * Tests: raid-screen.test.ts.
 */
import { WORLD, type ExitType } from "@extract/shared";
import { playAction, type PlayState } from "./lobby/play-state";

// ---------------------------------------------------------------------------- the wipe pill

/**
 * The wipe on this device's clock: the join answer's `wipeAt`, shifted by the difference between its
 * `serverTime` and the device clock when the answer arrived. Without a usable serverTime, as is.
 */
export function localWipeAt(wipeAt: number, serverTime: number | undefined, localNow: number): number {
  if (typeof serverTime !== "number" || !Number.isFinite(serverTime) || serverTime <= 0) return wipeAt;
  return wipeAt - serverTime + localNow;
}

/**
 * The map clock the HUD holds until the renderer's first snapshot: WORLD.MAP_MS before the wipe, so
 * the "Wipe in m:ss" pill shows the time really left instead of a whole map's 55:00.
 */
export function dropInClockMs(wipeAtLocal: number, localNow: number): number {
  return Math.min(WORLD.MAP_MS, Math.max(0, WORLD.MAP_MS - (wipeAtLocal - localNow)));
}

// ---------------------------------------------------------------------------- leaving

/**
 * What leaving mid-raid really does (the game server keeps the body: Match.detach), for the HUD's
 * leave button and the Back confirmation.
 */
export const LEAVE_RAID_NOTE =
  "Your raider stays on the map and can still be killed. Rejoin from the lobby to get them out — whatever they carry at the wipe is lost.";

export type BackPress = "ask" | "stay" | "leave";

/**
 * A browser Back on the raid screen: with the raider on the map (`atStake`) it asks first, and another
 * Back while asking closes the question (as Back closes a dialog on Android); with nothing at stake
 * (the result screen, a replay, spectating, a failed join) it goes straight to the lobby.
 */
export function backPressAction(atStake: boolean, asking: boolean): BackPress {
  if (!atStake) return "leave";
  return asking ? "stay" : "ask";
}

// ---------------------------------------------------------------------------- play again

export const PLAY_AGAIN = {
  /** Wait this long for the menu's after-raid /api/me/world answer before pressing on the old one. */
  FRESH_WAIT_MS: 5_000,
  /** The raid just left still holds the gear (or shows as rejoinable) while it settles: wait this long. */
  SETTLE_WAIT_MS: 15_000,
  /** Re-read /api/me/world and the stash this often while waiting for the settlement. */
  RELOAD_EVERY_MS: 2_500,
} as const;

/** "wait" a little longer, "reload" the lobby data and wait, "press" PLAY now, or "drop" the request. */
export type PlayAgainStep = "wait" | "reload" | "press" | "drop";

/**
 * "Play again" on the result screen goes through the lobby's PLAY gate (press() of play-controller):
 * once the menu is back with fresh data it presses PLAY in whatever state that is (join, arm for the
 * next map, sign in, retry the status). The raid just finished may still be settling: GEAR IN RAID, or
 * REJOIN for a raider the result screen already declared dead or out, is waited out (with reloads)
 * for PLAY_AGAIN.SETTLE_WAIT_MS; after that the lobby's own button takes over. `sinceReloadMs`: time
 * since the last reload this request asked for (Infinity = none yet).
 */
export function playAgainStep(state: PlayState, meFresh: boolean, waitedMs: number, sinceReloadMs: number): PlayAgainStep {
  const base = state.kind === "error" ? state.base : state;
  // A join already in flight (auto-rejoin, party follow): PLAY is taken care of.
  if (base.kind === "joining") return "drop";
  if (base.kind === "loading" || (!meFresh && waitedMs < PLAY_AGAIN.FRESH_WAIT_MS)) {
    return waitedMs < PLAY_AGAIN.SETTLE_WAIT_MS ? "wait" : "drop";
  }
  if (base.kind === "gear_in_raid" || base.kind === "rejoin") {
    if (waitedMs >= PLAY_AGAIN.SETTLE_WAIT_MS) return "drop";
    return sinceReloadMs >= PLAY_AGAIN.RELOAD_EVERY_MS ? "reload" : "wait";
  }
  // Armed: it drops in by itself when the next map opens (pressing again would cancel that).
  if (base.kind === "armed") return "drop";
  return playAction(state) === null ? "drop" : "press";
}

// ---------------------------------------------------------------------------- guests

/** Registration from the result screen, back to the lobby afterwards. */
export const REGISTER_HREF = "/auth/register?next=/play";

/**
 * The guest's register call on the result screen: after an extract with something brought out it
 * promises this raid's loot (the account takes over the guest's last extraction on registration);
 * otherwise XP and keeping loot from now on. `kept` counts what reaches the stash (no junk: it sells
 * at the exit), `credits` the junk's estimate (> 0: the credits come along; the receipt below shows
 * the amount, settled at registration).
 */
export function guestRegisterCta(exit: ExitType, kept: number, credits = 0): { label: string; sub: string } {
  if (exit === "extract" && kept > 0) {
    const n = `${kept} ${kept === 1 ? "item" : "items"}`;
    const cr = credits > 0 ? " The credits for your junk come along." : "";
    return { label: "Register — keep this raid's loot", sub: `You brought out ${n}. Register now and keep ${kept === 1 ? "it" : "them"} in your stash.${cr}` };
  }
  if (exit === "extract" && credits > 0) {
    return { label: "Register — keep this raid's credits", sub: "Register now and the credits for the junk you brought out go to your account." };
  }
  return { label: "Register to earn XP and keep your loot", sub: "Registered raiders keep what they extract, level up and climb the ranks." };
}
