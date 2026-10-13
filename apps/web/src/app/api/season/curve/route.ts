import { json } from "@/lib/lobby/route-helpers";
import { curveEstimate } from "@/lib/season/curve-estimate";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/curve → CurveEstimateDto: the What-if calculator's rough SPOILS curve price change
 * for 100 / 500 / 1,000 / 10,000 season passes bought with fresh SOL (lib/season/curve-estimate.ts,
 * Jupiter quotes refreshed at most every 10 minutes). Public.
 */
export async function GET() {
  return json(await curveEstimate());
}
