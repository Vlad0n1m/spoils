import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import { countAndSample, type CheckDef } from "./check";

/**
 * WP-13 (GS §8.2): account_links is a set of PAIRS whose `linked` follows only from their own evidence —
 * lower id first, the weight is the sum of the distinct signal kinds' weights (INTEGRITY.SIGNAL_WEIGHT),
 * linked exactly when it reaches INTEGRITY.LINK_MIN_WEIGHT, and a linked pair has evidence. A row that
 * breaks this was written around graph.ts (a hand edit, a transitive shortcut). Sample: `lo:hi`.
 */
export const linksCheck: CheckDef = {
  key: "account_links",
  title: "Связи аккаунтов: вес = сумма видов сигналов, связаны только при весе ≥ порога, без лишних пар",
  run: (tx) => {
    const weights = sql.join(
      Object.entries(INTEGRITY.SIGNAL_WEIGHT).map(([k, w]) => sql`when ${k} then ${w}`),
      sql` `,
    );
    return countAndSample(
      tx,
      sql`
      with w as (
        select l.user_lo, l.user_hi, l.weight, l.linked,
          coalesce((select sum(case s.signal ${weights} else 0 end)
                    from (select distinct e->>'signal' as signal from jsonb_array_elements(l.evidence) e) s), 0) as calc,
          jsonb_array_length(l.evidence) as n
        from account_links l
      )
      select user_lo::text || ':' || user_hi::text as id from w
      where user_lo >= user_hi or weight <> calc or linked <> (calc >= ${INTEGRITY.LINK_MIN_WEIGHT}) or (linked and n = 0)`,
    );
  },
};
