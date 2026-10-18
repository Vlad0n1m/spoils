import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { endedSeasons, resultsSeason, seasonResultsView } from "@/lib/season/final";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/results[?season=s1] → SeasonResultsDto + `seasons` (GS §7.5, WP-16): the results of an ended season
 * — `season` given: that one (every ended season stays published: an S1 NFT links to S1's results after S2 ends);
 * else the latest ended season with published results. From the Provisional on: the prize places, the removals
 * (`Removed: rule N`), every recipient as tag, nick, % of the guild prize, amount and NFT (never a wallet), the lines
 * to the next season's pool, the manifest's sha256 and, after the payout, the sorted signatures of its transactions
 * (not tied to anyone) with their cluster. `seasons` — every ended season and whether its results are out. Public.
 */
export async function GET(req: Request) {
  const now = Date.now();
  const id = new URL(req.url).searchParams.get("season");
  const season = await resultsSeason(db, now, id);
  if (!season) return json({ error: "no_season" }, { status: 404, cache: "public, s-maxage=60" });
  const seasons = (await endedSeasons(db, now)).map((x) => ({ id: x.season.pointsId, name: x.season.name, state: x.state }));
  return json({ ...(await seasonResultsView(db, season)), seasons }, { cache: "public, s-maxage=60" });
}
