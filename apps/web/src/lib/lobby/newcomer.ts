import type { MeWorldDto } from "@extract/shared";

/**
 * Has the player finished a raid (any exit: extracted, died or MIA)? The lobby keeps a newcomer's
 * screen to PLAY (FTUE 11.10: the cross-play card, a zero SPOILS pill and the Gear / Shop tips wait
 * until then). /api/me/world's lastRaid, or any XP on the stash. null while /api/me/world is still
 * loading and nothing else tells: the lobby shows neither variant yet.
 */
export function hasRaided(me: MeWorldDto | null | undefined, xp: number | null | undefined): boolean | null {
  if (me?.lastRaid) return true;
  if (typeof xp === "number" && xp > 0) return true;
  if (me === undefined) return null;
  return false;
}

/**
 * The lobby tips due on this device (components/menu/coach-marks.tsx). `done` = its localStorage
 * value: null = nothing seen, "play" = the PLAY tip seen, "1" = every tip seen or skipped (the old
 * three-tip tour wrote "1" too). A first visit gets only PLAY; Gear and Shop wait for a `veteran`
 * (an account with a raid behind it — never a guest: Gear is a sign-in wall for guests).
 */
export function coachStageDue(done: string | null, veteran: boolean): "play" | "gear" | null {
  if (done === "1") return null;
  if (veteran) return "gear";
  return done === "play" ? null : "play";
}
