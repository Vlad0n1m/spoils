import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { hopCommitRequestSchema } from "@/lib/inventory/report-schemas";
import { commitHop } from "@/lib/inventory/hop";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * Host → web, HMAC-signed (WP-8, HW §7.6 step 5): room A froze the raider and sends the TransitSnapshot. The only
 * step that moves items and the session. 200 `{status: "committed", ticket, …route}` (a repeat answers the same,
 * with a fresh one-time ticket); 200 `{status: "settled", reason}` — W committed it and then closed it with room B
 * before the arrival (plan §5 п. 570): A lets the raider go without a ticket; 409 `{status: "refused", reason}` — A
 * unfreezes the raider at the gate. A 5xx or no answer is retried (then abort, which answers the commit if it landed).
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = hopCommitRequestSchema.safeParse(signed.json);
  if (!parsed.success) return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  try {
    const r = await commitHop(db, parsed.data, worldNow());
    return Response.json(r.res, { status: r.status });
  } catch (e) {
    console.error("[raids/hop/commit] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
