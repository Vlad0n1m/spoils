import { z } from "zod";
import { db } from "@/db/client";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";
import { worldNow } from "@/lib/world/clock";
import { selectServer } from "@/lib/world/servers";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ serverId: z.string().regex(/^[a-z0-9]{1,16}$/) });

/** Pick a server (HW §5.3): only in the lobby; errors in_raid / party_elsewhere / server_full / no_server. */
export async function POST(req: Request) {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return apiError(400, "bad_body", "Pick a server.");
  const r = await selectServer(db, c.userId, parsed.data.serverId, worldNow());
  if (!r.ok) return json({ error: r.error, message: r.message, ...(r.serverId ? { serverId: r.serverId } : {}) }, { status: r.status });
  return json(r);
}
