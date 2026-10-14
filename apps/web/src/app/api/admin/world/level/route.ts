import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { isWorldLevelWriter, parseWorldLevelBody, setWorldLevel, worldLevels } from "@/lib/admin/world-level";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/world/level: each hex world server's open level now and its last changes, and whether the
 * caller may change it (`writer`). Admins only (else 404).
 */
export async function GET() {
  return adminRoute(async (admin) => adminJson({ servers: await worldLevels(db, worldNow()), writer: isWorldLevelWriter(admin.id) }));
}

const STATUS = { bad_body: 400, bad_level: 400, no_server: 404, season_end: 409, not_writer: 403 } as const;

/**
 * POST /api/admin/world/level `{ serverId, level, reason }` (HW §4.2 «Ручная правка»): a change row of the
 * public changelog (source 'override') and an admin_audit row; it takes each tile at its next wipe. Only the
 * accounts of WORLD_LEVEL_WRITERS (HW §4.2: Vlad's) write: any other admin gets 403 `not_writer`. 409
 * `season_end` in the last OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS of the season. Admins only (else 404); the CSRF
 * middleware already refuses cross-site and form-body requests.
 */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    if (!isWorldLevelWriter(admin.id)) return adminJson({ ok: false, error: "not_writer", message: "Уровень меняет только аккаунт из WORLD_LEVEL_WRITERS (HW §4.2: аккаунт Влада)." }, STATUS.not_writer);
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
