import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { parsePeriod } from "@/lib/admin/period";
import { adminRetention, parseKind, parseMode, parsePlatform } from "@/lib/admin/player-metrics";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/retention?mode=day|week&days=7|30|90&platform=web|idos|apk|seeker&kind=account|guest&internal=1:
 * /admin/retention as JSON (AdminRetention). 404 unless admin.
 */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const q = new URL(req.url).searchParams;
    const p = parsePeriod(q);
    return adminJson(
      await adminRetention(db, {
        mode: parseMode(q.get("mode")),
        days: p.days,
        platform: parsePlatform(q.get("platform")),
        kind: parseKind(q.get("kind")),
        includeInternal: p.internal,
      }),
    );
  });
}
