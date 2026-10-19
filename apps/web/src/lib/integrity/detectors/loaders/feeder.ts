import { sql } from "drizzle-orm";
import { SEASON_RULES } from "@extract/shared";
import type { EventLoaders } from "../loaders";
import { DAY_MS } from "../types";

/**
 * A-5 feeder loader (GS §8.3, WP-10): the trophies (P-5) carried out in the last week — one row per kill whose units a
 * guild took from the body (resource_units acq `corpse_kill`: tg the killer's guild, tv the victim, kid the victim's
 * session) with the victim's damage in that room (pvp_kills.victim_dmg of the killer and that session).
 */
export const feederLoader: EventLoaders["feeder"] = async (ctx) => {
  const from = new Date(ctx.now.getTime() - SEASON_RULES.WEEK_DAYS * DAY_MS);
  const r = await ctx.db.execute<{ tg: string; tv: string; dmg: number | null; at: Date | string }>(sql`
    select u.tg::text as tg, u.tv::text as tv, max(k.victim_dmg) as dmg, min(u.extracted_at) as at
    from resource_units u
    left join pvp_kills k on k.killer_id = u.tk and k.victim_entry_id::text = u.kid
    where 'corpse_kill' = any(u.acq) and u.tg is not null and u.tv is not null and u.extracted_at >= ${from} and u.extracted_at <= ${ctx.now}
      ${ctx.guilds ? (ctx.guilds.length ? sql`and u.tg in (${sql.join(ctx.guilds.map((g) => sql`${g}::uuid`), sql`, `)})` : sql`and false`) : sql``}
    group by u.tg, u.tv, u.kid`);
  return r.rows.map((x) => ({ killerGuild: x.tg.toLowerCase(), victimId: x.tv.toLowerCase(), victimDmgToSide: Number(x.dmg ?? 0), at: new Date(x.at).getTime() }));
};
