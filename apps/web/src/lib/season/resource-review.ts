/**
 * GS §7.4 item 6 «Ресурсы: 100 % засчитанных единиц проходят P-4» (WP-10; registered in review-hints.ts): every resource
 * unit behind a counted `donate` / `trophy` row of the guild this season is judged again from the book — extracted by
 * the donor (p. 1), minted to the guild and only passed inside it or a counted trophy (p. 2 / P-5), the donor in the
 * guild at the exit (p. 3), minted this season and donated by the deadline of its extract week (p. 4), the home server
 * (P-9), clean (§4.5). The review reads the answer as one Russian line.
 */
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../inventory/db";
import type { SeasonInfo } from "./config";
import { judgeDonationUnits } from "../guild/donate";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resourceUnitReview(q: Pick<Db, "execute"> | Pick<Tx, "execute">, season: SeasonInfo, guildId: string): Promise<string> {
  const rows = await q.execute<{ ref_id: string }>(sql`
    select ref_id from season_points
    where season_id = ${season.pointsId} and guild_id = ${guildId}::uuid and source in ('donate', 'trophy') and points > 0 and voids_id is null`);
  let counted = 0;
  let pass = 0;
  const fail = new Map<string, number>();
  // One (donation, event) once: its units extracted in two weeks have a row per week (`<donation>:<event>:2`,
  // lib/guild/donate.ts scoreDonationEvent), and judgeDonationUnits reads all of them.
  const seen = new Set<string>();
  for (const r of rows.rows) {
    const [donation, event] = r.ref_id.split(":");
    if (!donation || !event || !/^\d+$/.test(donation) || !UUID_RE.test(event)) continue;
    const pair = `${donation}:${event.toLowerCase()}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    for (const j of await judgeDonationUnits(q, Number(donation), event)) {
      counted++;
      if (j.reason === null || j.reason === "uncontested") pass++;
      else fail.set(j.reason, (fail.get(j.reason) ?? 0) + 1);
    }
  }
  const why = [...fail.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join(", ");
  return `единиц засчитано ${counted}, проходят P-4 ${pass}${why ? `; не проходят: ${why}` : ""}`;
}
