import { sql } from "drizzle-orm";
import { BUDGET } from "@extract/shared";
import type { CheckDef } from "./check";

/** How far back the check reads settled rooms (bounded: the nightly run has 20 s per check). */
export const MINT_CHECK_DAYS = 8;

/**
 * mint_conservation (docs/HEX_WORLD.md §10.16; loot v2, WP-3): every room's budget account holds. For
 * each room that ended in the last MINT_CHECK_DAYS days and created rows from budget finds (item_events
 * reason mint_found, match_id = the room):
 * - its end report carries the account (match_results.payload.mint) — a room that minted without one
 *   is a bug;
 * - rows created ≤ the room's reported minted ≤ BUDGET.HARD_CAP_PER_ROOM (a find becomes a row only at
 *   an extract, so rows never exceed what the room minted);
 * - the room spent no more slots than its whole budget (spent ≤ ⌊B⌋), and minted no more legendaries
 *   than BUDGET.LEGENDARY_PER_T4_ROOM.
 * Field finds (field_found) are outside the budget and not counted. Sample ids: `match:<id>`.
 */
export const mintConservation: CheckDef = {
  key: "mint_conservation",
  title: "Бюджет торгуемого: создано по комнате не больше отчитанного бюджета и аварийного предела",
  run: async (tx) => {
    const since = new Date(Date.now() - MINT_CHECK_DAYS * 86_400_000);
    const r = await tx.execute<{ match_id: string; rows: number; mint: { budget?: number; spent?: number; minted?: number; legendary?: number } | null }>(sql`
      select e.match_id::text as match_id, count(distinct e.item_id)::int as rows, m.payload->'mint' as mint
      from item_events e
        left join match_results m on m.match_id = e.match_id
      where e.reason = 'mint_found' and e.match_id is not null and e.at > ${since}
      group by e.match_id, m.payload`);
    const bad: string[] = [];
    let rows = 0;
    for (const x of r.rows) {
      rows += Number(x.rows);
      const m = x.mint;
      const minted = Number(m?.minted ?? -1);
      const ok =
        m !== null &&
        m !== undefined &&
        Number(x.rows) <= minted &&
        minted <= BUDGET.HARD_CAP_PER_ROOM &&
        Number(m.spent ?? 0) <= Math.floor(Number(m.budget ?? 0) + 1e-9) &&
        Number(m.legendary ?? 0) <= BUDGET.LEGENDARY_PER_T4_ROOM;
      // A room whose end report is still to come (running now) is not judged yet.
      if (!ok && m !== null && m !== undefined) bad.push(`match:${x.match_id}`);
      if (m === null || m === undefined) {
        const ended = await tx.execute<{ n: number }>(sql`select count(*)::int as n from raids where match_id = ${x.match_id} and status = 'settled'`);
        if (Number(ended.rows[0]?.n ?? 0) > 0) bad.push(`match:${x.match_id}`);
      }
    }
    bad.sort();
    return { count: bad.length, sample: bad.slice(0, 10), detail: `комнат ${r.rows.length}, строк находок ${rows}` };
  },
};
