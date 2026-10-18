import { sql } from "drizzle-orm";
import { SEASON_RULES } from "@extract/shared";
import type { EventLoaders } from "../loaders";
import { DAY_MS } from "../types";

/**
 * A-8 ground_pickup loader (GS §8.3, WP-10): per player, the resource units carried out in the last week and those of
 * them some step picked up from the ground (resource_units.ground).
 */
export const groundPickupLoader: EventLoaders["ground_pickup"] = async (ctx) => {
  const from = new Date(ctx.now.getTime() - SEASON_RULES.WEEK_DAYS * DAY_MS);
  const r = await ctx.db.execute<{ user_id: string; n: number; g: number }>(sql`
    select extracted_by::text as user_id, count(*)::int as n, count(*) filter (where ground)::int as g
    from resource_units where extracted_by is not null and extracted_at >= ${from} and extracted_at <= ${ctx.now}
    group by extracted_by`);
  return r.rows.map((x) => ({ userId: x.user_id.toLowerCase(), units: Number(x.n), ground: Number(x.g) }));
};
