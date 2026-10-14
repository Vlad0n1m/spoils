import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { resultsSeason, seasonResultsView } from "@/lib/season/final";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/results → SeasonResultsDto (GS §7.5, WP-16): the results of the season that ended last — from the
 * Provisional on: the prize places, the removals (`Removed: rule N`), every recipient as tag, nick, % of the guild
 * prize, amount and NFT (never a wallet), the lines to the next season's pool, the manifest's sha256 and, after the
 * payout, the sorted signatures of its transactions (not tied to anyone). Public.
 */
export async function GET() {
  const season = await resultsSeason(db, Date.now());
  if (!season) return json({ error: "no_season" }, { status: 404, cache: "public, s-maxage=60" });
  return json(await seasonResultsView(db, season), { cache: "public, s-maxage=60" });
}
