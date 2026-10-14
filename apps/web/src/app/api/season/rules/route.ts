import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { rulesView } from "@/lib/season/views";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/rules → RulesDto (GS §0 p. 3, §6.6, §8.7; WP-11): the season's rules version and frozen
 * sha256, the running code's rules hash (canonical JSON of the rules book), the rules themselves and the
 * public changelog (season_rules_changelog). Public.
 */
export async function GET() {
  return json(await rulesView(db, worldNow()), { cache: "public, s-maxage=60" });
}
