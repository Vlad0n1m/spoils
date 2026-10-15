import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { hopCorruptRequestSchema } from "@/lib/inventory/report-schemas";
import { corruptHop } from "@/lib/inventory/hop-corrupt";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * Host → web, HMAC-signed (WP-8, HW §7.6 step 8): room B got a snapshot that does not add up (its itemsHash or its ids)
 * and did not place it. W raises the A-13 flag of severity 3 and voids the session (lib/inventory/hop-corrupt.ts).
 * 200 `{status: "voided" | "ignored"}` (a repeat is `ignored`).
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = hopCorruptRequestSchema.safeParse(signed.json);
  if (!parsed.success) return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  try {
    return Response.json(await corruptHop(db, parsed.data, worldNow(), "B"));
  } catch (e) {
    console.error("[raids/hop/corrupt] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
