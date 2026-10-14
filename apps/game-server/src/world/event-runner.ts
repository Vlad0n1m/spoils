/**
 * Event runner of a hex host (HW §9; plan §0.3): the assignment's `plans` (WP-10's event plans of this
 * host's rooms) are applied here — WP-10 fills it (the yard set switch, the event's timers, minted / cap).
 * WP-7 only fixes the call site: every assignment poll hands the plans to applyEventPlans.
 */
import type { TileDirectory } from "./tile-directory.js";

export function applyEventPlans(_dir: TileDirectory, _plans: readonly unknown[]): void {
  // WP-10.
}
