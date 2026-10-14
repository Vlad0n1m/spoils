import { db } from "@/db/client";
import { caller, json, registeredOnly } from "@/lib/lobby/route-helpers";
import { worldNow } from "@/lib/world/clock";
import { serversMe } from "@/lib/world/servers";

export const dynamic = "force-dynamic";

/** The caller's picker state (HW §12.5): selected, pinned (in_raid / party), home, recommended, guildmates and friends by server. */
export async function GET() {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  try {
    return json(await serversMe(db, c.userId, worldNow()));
  } catch (e) {
    console.error("[world/servers/me] failed", e);
    return json({ error: "internal" }, { status: 500 });
  }
}
