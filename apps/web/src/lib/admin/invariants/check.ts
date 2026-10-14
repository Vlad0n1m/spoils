import { sql, type SQL } from "drizzle-orm";
import type { Tx } from "../../inventory/db";

/**
 * The shape of one nightly invariant check (lib/admin/invariants.ts runs the registry). Each check of
 * the hex-world plan lives in its own file here (`lib/admin/invariants/<name>.ts`) and is registered by
 * one line in invariants.ts (HEX_WORLD_PLAN §0.3).
 */
export const SAMPLE = 10;

export interface CheckOut {
  count: number;
  sample: string[];
  detail?: string;
}

export interface CheckDef {
  key: string;
  title: string;
  run: (tx: Tx) => Promise<CheckOut>;
}

/**
 * `bad` must select one text column `id` per offending row. Materialized once: the count and the
 * sample come from the same rows.
 */
export async function countAndSample(tx: Tx, bad: SQL): Promise<CheckOut> {
  const r = await tx.execute<{ n: number; sample: string[] | null }>(sql`
    with bad as materialized (${bad})
    select (select count(*)::int from bad) as n,
           array(select id::text from bad order by id limit ${SAMPLE}) as sample`);
  const row = r.rows[0];
  return { count: Number(row?.n ?? 0), sample: row?.sample ?? [] };
}
