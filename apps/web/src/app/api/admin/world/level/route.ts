import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { parseWorldLevelBody, setWorldLevel, worldLevels } from "@/lib/admin/world-level";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/** GET /api/admin/world/level: each hex world server's open level now and its last changes. Admins only (else 404). */
export async function GET() {
  return adminRoute(async () => adminJson({ servers: await worldLevels(db, worldNow()) }));
}

const STATUS = { bad_body: 400, bad_level: 400, no_server: 404, season_end: 409 } as const;

/**
 * POST /api/admin/world/level `{ serverId, level, reason }` (HW §4.2 «Ручная правка»): a change row of the
 * public changelog (source 'override') and an admin_audit row; it takes each tile at its next wipe. 409
 * `season_end` in the last OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS of the season. Admins only (else 404); the CSRF
 * middleware already refuses cross-site and form-body requests.
 */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    let raw: unknown = null;
    try {
      raw = await req.json();
    } catch {
      raw = null;
    }
    const body = parseWorldLevelBody(raw);
    if (!body) return adminJson({ ok: false, error: "bad_body", message: "Нужны serverId, level (0–3) и reason." }, STATUS.bad_body);
    const r = await setWorldLevel(db, { ...body, by: admin.id, admin, now: worldNow() });
    if (r.ok) console.info(`[admin] ${admin.nickname} set the open level of ${r.serverId}: L${r.from} -> L${r.to} (${body.reason})`);
    return adminJson(r, r.ok ? 200 : STATUS[r.error]);
  });
}
