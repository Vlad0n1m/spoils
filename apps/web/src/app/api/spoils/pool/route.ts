import { db } from "@/db/client";
import { SEASON_ID_RE } from "@/lib/spoils-pay/rules";
import { seasonPool } from "@/lib/spoils-pay/ledger";
import { reply } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/spoils/pool[?season=<id>] → { seasonId, onchain, owed, moved, total }: the season prize pool
 * in whole SPOILS (onchain = in the pool wallet, owed = the pool half of iDos spends, moved by hand;
 * total = onchain + owed). Public, cached 15 s. Default season = SPOILS_SEASON_ID.
 */
export async function GET(req: Request) {
  const s = new URL(req.url).searchParams.get("season");
  if (s !== null && !SEASON_ID_RE.test(s)) return reply(400, { error: "bad_season" });
  const pool = await seasonPool(db, s ?? undefined);
  return reply(200, { ...pool }, { "Cache-Control": "public, max-age=15" });
}
