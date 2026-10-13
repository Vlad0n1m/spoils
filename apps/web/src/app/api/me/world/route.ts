import { db } from "@/db/client";
import { trackActivity } from "@/lib/analytics/track";
import { apiError, caller, json } from "@/lib/lobby/route-helpers";
import { meWorld } from "@/lib/world/me";

export const dynamic = "force-dynamic";

/** The caller's world state (spec §4.9): active entry (rejoin) and last raid card. Private, no-store. */
export async function GET() {
  const c = await caller();
  if (c.kind === "anon") return apiError(401, "unauthenticated", "Sign in first.");
  // The lobby hydrates here on every client: an active day (lib/analytics, throttled, after the answer).
  await trackActivity({ userId: c.userId, guest: c.kind === "guest" });
  return json(await meWorld(db, c.userId));
}
