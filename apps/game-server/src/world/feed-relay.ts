/**
 * Feed relay of a hex host (HW §11.1 «Лента в рейде»; plan §0.3): the assignment's new world feed lines
 * (WP-14's feedSince) go to the people of this host's rooms as the raid ticker — WP-14 fills it (the
 * tileTickerText / ev lines). WP-7 only fixes the call site and keeps the cursor (TileDirectory.poll sends
 * it back as `feedAfter`).
 */
import type { AssignmentFeedLine } from "@extract/shared";
import type { TileDirectory } from "./tile-directory.js";

export function relayFeed(_dir: TileDirectory, _lines: readonly AssignmentFeedLine[]): void {
  // WP-14.
}
