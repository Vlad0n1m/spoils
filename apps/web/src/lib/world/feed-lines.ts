/**
 * The world feed lines a host relays to the raid ticker (HW §11.1 «Лента в рейде»; plan §0.3, WP-14).
 * The provider is WP-14's `feedSince(db, world, after, now)` (lib/chat/feed.ts): the published lines of
 * `sys:<world>` above the cursor, oldest first; a starting host (`after` missing or negative) gets no
 * backlog, just the cursor. It also flushes the world's waiting feed lines (at most every
 * CHAT.FEED_QUEUE.FLUSH_EVERY_MS per process). Its FeedLineDto is AssignmentFeedLine field for field.
 */
import type { AssignmentFeedLine } from "@extract/shared";
import { feedSince } from "../chat/feed";
import type { Db } from "../inventory/db";

export async function feedLinesSince(
  db: Db,
  world: string,
  after: number | null | undefined,
  now: number,
): Promise<{ lines: AssignmentFeedLine[]; cursor: number }> {
  return feedSince(db, world, after, now);
}
