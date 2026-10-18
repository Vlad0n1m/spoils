import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { nftMetadata } from "@/lib/season/final";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/nft/<season>/<tier> — the Metaplex metadata JSON of a season's prize NFT (GS §7.5, WP-16): one per
 * season and tier (gold / silver / bronze) — the season, the place, the tier and the art; never the guild or the
 * player (no «nick ↔ wallet», GS §7.5). Public, cached.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ season: string; tier: string }> }) {
  const { season, tier } = await ctx.params;
  const m = await nftMetadata(db, season, tier);
  if (!m) return json({ error: "not_found" }, { status: 404, cache: "public, s-maxage=300" });
  return json(m, { cache: "public, s-maxage=3600" });
}
