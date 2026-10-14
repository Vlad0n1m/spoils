import { db } from "@/db/client";
import { apiError, json } from "@/lib/lobby/route-helpers";
import { seasonNow } from "@/lib/season/config";
import { seasonChangelog } from "@/lib/season/public-log";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/changelog → SeasonChangelogDto (GS §6.6, §8.7; HW §4, §9.2; WP-15): the public journal of the
 * world's open level per server (world_tile_open) and the season's resource events per server (planned, contested,
 * the share carried out). The rules changelog is GET /api/season/rules, the economy steps GET /api/economy/changes.
 * Public, `s-maxage=60`.
 */
export async function GET() {
  try {
    const now = worldNow();
    const season = await seasonNow(db, now);
    return json(await seasonChangelog(db, season, now), { cache: "public, s-maxage=60, stale-while-revalidate=60" });
  } catch (e) {
    console.error("[season/changelog] failed", e);
    return apiError(500, "internal");
  }
}
