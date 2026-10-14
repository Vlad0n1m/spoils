import { sql } from "drizzle-orm";
import { countAndSample, type CheckDef } from "./check";

/**
 * Loot v2 (WP-3, migration 033) closed the lost pool, the treasury and the SOL escrow: no item may be in
 * lost_pool, treasury or onchain any more, and no CR lot may be open. The migration moved every one;
 * the new web never writes them. Sample ids: item ids, `lot:<id>` for an open CR lot.
 */
export const closedStates: CheckDef = {
  key: "closed_states",
  title: "Старая экономика закрыта: нет вещей в пуле, казне и onchain, нет открытых CR-лотов",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      select id::text as id from items where state in ('lost_pool', 'treasury', 'onchain')
      union all
      select 'lot:' || id::text from listings where status in ('pending', 'active')`,
    ),
};
