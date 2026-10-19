import { INTEGRITY, qualifiedRival, sideQuotaUnits } from "@extract/shared";
import type { EventLoaders } from "../loaders";
import type { SparringSummary } from "../events";
import { DAY_MS } from "../types";
import { contestGuilds } from "../../../world/resource-events";
import { doneLedgers, isGuildSide } from "./event-ledgers";

/**
 * A-15 sparring loader (GS §8.3, WP-10): the guild side pairs of every event done in the last A15.WINDOW_DAYS —
 * qualified both ways (qualifiedRival at the run: age, members, no strong link), the span of their mutual damage, the
 * deaths between them, each side's share of its quota (units / sideQuotaUnits(cap)) and the damage exchanged.
 */
export const sparringLoader: EventLoaders["sparring"] = async (ctx) => {
  const to = ctx.now;
  const from = new Date(to.getTime() - INTEGRITY.A15.WINDOW_DAYS * DAY_MS);
  const ledgers = await doneLedgers(ctx.db, from, to, ctx.guilds);
  const guilds = [...new Set(ledgers.flatMap((e) => e.pairs.flatMap((p) => [p.a, p.b])).filter(isGuildSide).map((g) => g.toLowerCase()))];
  const info = new Map((await contestGuilds(ctx.db, guilds, to.getTime())).map((g) => [g.guildId, g]));
  const out: SparringSummary[] = [];
  for (const e of ledgers) {
    const quota = Math.max(1, sideQuotaUnits(e.cap));
    const units = new Map(e.sides.map((s) => [s.side.toLowerCase(), s.units]));
    for (const p of e.pairs) {
      if (!isGuildSide(p.a) || !isGuildSide(p.b)) continue;
      const a = p.a.toLowerCase();
      const b = p.b.toLowerCase();
      const ga = info.get(a);
      const gb = info.get(b);
      out.push({
        eventId: e.eventId,
        at: e.doneAt,
        a,
        b,
        qualified: !!ga && !!gb && qualifiedRival(gb, a) && qualifiedRival(ga, b),
        dmgSpanMs: p.firstHitAtMs !== null && p.lastHitAtMs !== null ? Math.max(0, p.lastHitAtMs - p.firstHitAtMs) : 0,
        deathsBetween: p.deathsBetween,
        quotaShareA: (units.get(a) ?? 0) / quota,
        quotaShareB: (units.get(b) ?? 0) / quota,
        exchanged: p.dmgBetween,
      });
    }
  }
  return out;
};
