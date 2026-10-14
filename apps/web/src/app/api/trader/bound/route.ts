import { legacyGone } from "@/lib/lobby/legacy-gone";

export const dynamic = "force-dynamic";

/** Removed by loot v2 (WP-3); a 410 for the iDos shell built before it (lib/lobby/legacy-gone.ts). */
export function GET() {
  return legacyGone("traderBound");
}

export function POST() {
  return legacyGone("traderBound");
}
