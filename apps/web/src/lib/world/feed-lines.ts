/**
 * The world feed lines a host relays to the raid ticker (HW §11.1 «Лента в рейде»; plan §0.3, WP-14).
 * The provider is WP-14's `feedSince(db, world, after, now)` in lib/chat/feed.ts (branch wp-14-chat-web,
 * not on hex-world yet). This stub keeps the assignment's call site and contract: no lines, the cursor
 * as given (a starting host — `after` missing or negative — gets cursor 0). When WP-14 lands, the body
 * becomes `return feedSince(db, world, after, now)` (same signature, same FeedLineDto shape as
 * AssignmentFeedLine in @extract/shared).
 */
import type { AssignmentFeedLine } from "@extract/shared";
import type { Db } from "../inventory/db";

export async function feedLinesSince(
  _db: Db,
  _world: string,
  after: number | null | undefined,
  _now: number,
): Promise<{ lines: AssignmentFeedLine[]; cursor: number }> {
  const cursor = typeof after === "number" && Number.isFinite(after) && after >= 0 ? Math.floor(after) : 0;
  return { lines: [], cursor };
}
