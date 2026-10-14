import { transitMismatches } from "../../../admin/invariants/transit";
import type { EventLoaders } from "../loaders";
import { DAY_MS } from "../types";

/** Hops of the last day the nightly run judges (the invariant reads TRANSIT_CHECK_DAYS; the flag rule one run's worth). */
const WINDOW_DAYS = 1;

/**
 * A-13 transit_conservation loader (GS §8.3, WP-8): the hops whose items do not add up (the nightly `transit` check,
 * lib/admin/invariants/transit.ts) → `{ hopId, userId, missing, extra }` for the pure rule (events.ts transitDrafts).
 */
export const transitLoader: EventLoaders["transit_conservation"] = async (ctx) =>
  transitMismatches(ctx.db, new Date(ctx.now.getTime() - WINDOW_DAYS * DAY_MS));
