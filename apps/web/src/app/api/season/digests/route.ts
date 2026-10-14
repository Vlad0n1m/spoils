import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { digestsView } from "@/lib/season/views";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/digests → DigestDto (GS §8.7, WP-11): every closed week of the season — its sha256 over the
 * week's journal rows and the totals per guild (counted, voided, held, by source). Public.
 */
export async function GET() {
  return json(await digestsView(db, worldNow()), { cache: "public, s-maxage=60" });
}
