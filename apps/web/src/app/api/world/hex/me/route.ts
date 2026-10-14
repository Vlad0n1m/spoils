import { db } from "@/db/client";
import { apiError, caller, json } from "@/lib/lobby/route-helpers";
import { worldNow } from "@/lib/world/clock";
import { worldHexMe } from "@/lib/world/hex";

export const dynamic = "force-dynamic";

/** Where I am, my party and my guildmates per tile (HW §12.1); no-store, only while the map is open. */
export async function GET() {
  const c = await caller();
  if (c.kind === "anon") return apiError(401, "unauthenticated", "Sign in first.");
  try {
    return json(await worldHexMe(db, c.userId, worldNow()));
  } catch (e) {
    console.error("[world/hex/me] failed", e);
    return json({ error: "internal" }, { status: 500 });
  }
}
