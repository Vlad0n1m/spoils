import { SEASON_RULES } from "@extract/shared";
import type { EventLoaders } from "../loaders";
import type { HolderRound } from "../events";
import { DAY_MS } from "../types";
import { doneLedgers } from "./event-ledgers";

/**
 * A-4 afk_hold loader (GS §8.3, WP-10): one row per pump / valve round and holder of the events done in the last week —
 * the holder's shots and movement in that round (EventLedger rounds).
 */
export const afkHoldLoader: EventLoaders["afk_hold"] = async (ctx) => {
  const to = ctx.now;
  const from = new Date(to.getTime() - SEASON_RULES.WEEK_DAYS * DAY_MS);
  const out: HolderRound[] = [];
  for (const e of await doneLedgers(ctx.db, from, to, ctx.guilds)) {
    for (const r of e.rounds) for (const h of r.holders) out.push({ eventId: e.eventId, userId: h.u.toLowerCase(), round: r.n, shots: h.shots, movedPx: h.movedPx });
  }
  return out;
};
