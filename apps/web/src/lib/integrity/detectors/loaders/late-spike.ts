import { sql } from "drizzle-orm";
import { SEASON_RULES } from "@extract/shared";
import type { EventLoaders } from "../loaders";
import { DAY_MS } from "../types";

/**
 * A-12 late_spike loader (GS §8.3): the season's donations in BP from guild_donations (WP-12, migration 038;
 * WP-10's POST /api/guild/base/donate writes the rows). WP-12 owns the table, so it registers the loader;
 * the window is the season (from its start to its end + the donate grace), nothing without an end date.
 */
export const lateSpikeLoader: EventLoaders["late_spike"] = async (ctx) => {
  if (ctx.seasonEndsAt === null) return [];
  const from = new Date(ctx.seasonEndsAt - SEASON_RULES.LENGTH_DAYS * DAY_MS);
  const to = new Date(Math.min(ctx.now.getTime(), ctx.seasonEndsAt + SEASON_RULES.DONATE_GRACE_MS));
  const r = await ctx.db.execute<{ guild_id: string; user_id: string; bp: string | number; at: Date | string }>(sql`
    select guild_id::text as guild_id, user_id::text as user_id, bp, at from guild_donations
    where at >= ${from} and at <= ${to} order by at, id`);
  return r.rows.map((x) => ({ guildId: x.guild_id, userId: x.user_id, bp: Number(x.bp), at: new Date(x.at).getTime() }));
};
