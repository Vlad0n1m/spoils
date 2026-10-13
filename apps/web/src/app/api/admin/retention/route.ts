import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRetention, parseInternal, parseKind, parseMode, parsePeriod, parsePlatform } from "@/lib/admin/players";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/retention?mode=day|week&days=7|30|90&platform=web|idos|apk|seeker&kind=account|guest&internal=1:
 * /admin/retention as JSON (AdminRetention). 404 unless admin.
 */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const q = new URL(req.url).searchParams;
    return adminJson(
      await adminRetention(db, {
        mode: parseMode(q.get("mode")),
        days: parsePeriod(q.get("days"), 30),
        platform: parsePlatform(q.get("platform")),
        kind: parseKind(q.get("kind")),
        includeInternal: parseInternal(q.get("internal")),
      }),
    );
  });
}
