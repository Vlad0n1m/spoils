import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { resourceMintRequestSchema } from "@/lib/inventory/report-schemas";
import { worldNow } from "@/lib/world/clock";
import { mintResources } from "@/lib/world/resource-events";

export const dynamic = "force-dynamic";

/**
 * Host → web, HMAC-signed (HW §9.9, WP-10): the units an event of the room granted, each by seq — upserted in_raid in
 * the room (resource_units). Idempotent: the host buffers and retries its posts (HW §9.12), a repeat writes nothing.
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = resourceMintRequestSchema.safeParse(signed.json);
  if (!parsed.success) return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  try {
    const r = await mintResources(db, parsed.data, worldNow());
    return Response.json(r, { status: r.status === "ok" ? 200 : 404 });
  } catch (e) {
    console.error("[world/resource-mint] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
