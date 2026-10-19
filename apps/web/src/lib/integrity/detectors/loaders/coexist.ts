import { SEASON_RULES } from "@extract/shared";
import type { EventLoaders } from "../loaders";
import type { SidePairSummary } from "../events";
import { DAY_MS } from "../types";
import { doneLedgers, isGuildSide } from "./event-ledgers";

/**
 * A-3 coexist loader (GS §8.3, WP-10): the guild side pairs of the events done in the last week, from the EventLedger —
 * time together in the yard + zone, damage between them, `followMs` (from one side leaving with its quota to the other
 * starting to carry: the first's last time in the zone after its quota → the second's first unit) and whether a party of
 * both held the zone together.
 */
export const coexistLoader: EventLoaders["coexist"] = async (ctx) => {
  const to = ctx.now;
  const from = new Date(to.getTime() - SEASON_RULES.WEEK_DAYS * DAY_MS);
  const out: SidePairSummary[] = [];
  for (const e of await doneLedgers(ctx.db, from, to, ctx.guilds)) {
    const side = new Map(e.sides.map((s) => [s.side, s]));
    for (const p of e.pairs) {
      if (!isGuildSide(p.a) || !isGuildSide(p.b)) continue;
      const a = side.get(p.a);
      const b = side.get(p.b);
      const follow = (x?: typeof a, y?: typeof b): number | null =>
        x && y && x.quotaAtMs !== null && x.lastInZoneAtMs !== null && y.firstUnitAtMs !== null && y.firstUnitAtMs >= x.lastInZoneAtMs
          ? y.firstUnitAtMs - x.lastInZoneAtMs
          : null;
      const f = [follow(a, b), follow(b, a)].filter((v): v is number => v !== null);
      out.push({
        eventId: e.eventId,
        at: e.doneAt,
        a: p.a.toLowerCase(),
        b: p.b.toLowerCase(),
        togetherMs: p.togetherMs,
        dmgBetween: p.dmgBetween,
        followMs: f.length ? Math.min(...f) : null,
        mixedSquadHeld: p.mixedSquadHeld,
      });
    }
  }
  return out;
};
