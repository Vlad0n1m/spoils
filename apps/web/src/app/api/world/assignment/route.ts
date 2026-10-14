import { db } from "@/db/client";
import { readSignedQuery } from "@/lib/game-server-hmac";
import { hostAssignment } from "@/lib/world/assignment";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

const HOST_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const WORLD_RE = /^[a-z0-9]{1,16}$/;

/**
 * Host (game server) → web, HMAC-signed over the query (HW §5.4): every SERVER.ASSIGNMENT_POLL_MS a host
 * asks `?host=<GAME_SERVER_ID>&world=<WORLD_SERVER_ID>&digest=<worldDigest>&feedAfter=<cursor>` and gets
 * its WorldAssignment (tiles and cycles, neighbours, hops, plans, feed). 409 `layout_mismatch`: the host's
 * world meta is not the web's — it opens nothing.
 */
export async function GET(req: Request) {
  const signed = readSignedQuery(req);
  if (!signed.ok) return signed.res;
  const p = signed.params;
  const host = p.get("host") ?? "";
  const world = p.get("world") ?? "";
  if (!HOST_RE.test(host) || !WORLD_RE.test(world)) return Response.json({ error: "bad_query" }, { status: 400 });
  const digest = p.get("digest") ?? undefined;
  const fa = p.get("feedAfter");
  const feedAfter = fa !== null && /^-?\d{1,15}$/.test(fa) ? Number(fa) : null;
  try {
    const r = await hostAssignment(db, { host, world, ...(digest ? { digest } : {}), feedAfter }, worldNow());
    if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
    return Response.json(r.body, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[world/assignment] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
