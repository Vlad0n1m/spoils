import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { hopReserveRequestSchema } from "@/lib/inventory/report-schemas";
import { reserveHop } from "@/lib/inventory/hop";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * Host → web, HMAC-signed (WP-8, HW §7.6 step 2): room A asks for a seat in the tile behind a gate for one session.
 * 200 `{status: "reserved", toMatch, roomId, hostPath, tileKey, mapId, mapHash}` or `{status: "denied", deny, have?,
 * need?, waitMs?}` (the raider stays in A; the refusal goes to the client as `ev {t:"gate"}`). A repeat of the same
 * hopId answers the same route.
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = hopReserveRequestSchema.safeParse(signed.json);
  if (!parsed.success) return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  try {
    return Response.json((await reserveHop(db, parsed.data, worldNow())).res);
  } catch (e) {
    console.error("[raids/hop/reserve] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
