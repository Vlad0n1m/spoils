import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { hopAbortRequestSchema } from "@/lib/inventory/report-schemas";
import { abortHop } from "@/lib/inventory/hop";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * Host → web, HMAC-signed (WP-8, HW §7.6 step 6): room A gives up on a hop (no reserve answer, the channel broke, no
 * commit answer for HOP.ABORT_AFTER_MS). 200 `{status: "aborted"}` (also for a hop already aborted / expired, or never
 * seen), or — the commit landed first — its answer `{status: "committed", ticket, …}`: A moves the raider to B; or
 * `{status: "settled", reason}` — committed, then closed with B before the arrival (plan §5 п. 570): A lets it go.
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = hopAbortRequestSchema.safeParse(signed.json);
  if (!parsed.success) return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  try {
    return Response.json(await abortHop(db, parsed.data, worldNow()));
  } catch (e) {
    console.error("[raids/hop/abort] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
