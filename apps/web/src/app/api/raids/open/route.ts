import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { shardOpenRequestSchema } from "@/lib/inventory/report-schemas";
import { TileOpenRefused, openShard } from "@/lib/inventory/world";

export const dynamic = "force-dynamic";

/**
 * Game server (WorldDirectory.openShard) → web, HMAC-signed: registers a world shard (one raids row
 * per shard-cycle, kind 'world'). Idempotent on matchId: a retry answers `exists`. Until this lands,
 * /api/world/join finds no running row and nobody enters the shard. Hex world (WP-7): a body with
 * `tile` registers a tile room (kind 'tile', lib/inventory/world.ts openTileRoom).
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = shardOpenRequestSchema.safeParse(signed.json);
  if (!parsed.success) {
    return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  }
  try {
    return Response.json(await openShard(db, parsed.data));
  } catch (e) {
    // Hex world (WP-7): a refused tile room (layout_mismatch, reopen_taken, …): 409, the host stops retrying it.
    if (e instanceof TileOpenRefused) return Response.json({ error: e.code }, { status: 409 });
    console.error("[raids/open] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
