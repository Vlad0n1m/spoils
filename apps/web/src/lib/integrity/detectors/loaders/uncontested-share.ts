import { sql } from "drizzle-orm";
import type { EventLoaders } from "../loaders";

/**
 * A-6 uncontested_share loader (GS §8.3, WP-10): per guild and CLOSED season week (season_guild_weeks.closed) — its
 * counted points and the part of them from uncontested events (the `donate` rows with zero_reason `uncontested`, ×0.5).
 */
export const uncontestedShareLoader: EventLoaders["uncontested_share"] = async (ctx) => {
  const r = await ctx.db.execute<{ guild_id: string; week: string; points: number; unc: number }>(sql`
    select p.guild_id::text as guild_id, p.week::text as week, coalesce(sum(p.points), 0)::int as points,
      coalesce(sum(p.points) filter (where p.source = 'donate' and p.zero_reason = 'uncontested'), 0)::int as unc
    from season_points p
    join season_guild_weeks w on w.season_id = p.season_id and w.guild_id = p.guild_id and w.week = p.week and w.closed
    where p.season_id = ${ctx.seasonId} and p.guild_id is not null
    group by p.guild_id, p.week`);
  return r.rows.map((x) => ({ guildId: x.guild_id.toLowerCase(), week: x.week, points: Number(x.points), uncontested: Number(x.unc) }));
};
