/**
 * The notes of the season pass window (GS §1, Z-1; WP-15) — pure, so the tests read exactly what the window prints.
 * The Z-1 line is always there: the pass gives the NFT whenever it is bought before the season ends, but the prize
 * share counts only the points earned after it (`P_u`, GS §7.3). The preseason plate (GS §1) joins it while the
 * preseason runs. The T−28 cut-off of the old Z-4 is gone (lifted 14.10): no other condition is printed here.
 */
import { PRESEASON_NOTE, SEASON_RULES } from "@extract/shared";

export function passWindowNotes(i: { preseason: boolean }): string[] {
  return [SEASON_RULES.PASS_SHARE_NOTE, ...(i.preseason ? [PRESEASON_NOTE] : [])];
}
