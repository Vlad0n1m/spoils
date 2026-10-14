import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { findGuild, guildDossier } from "@/lib/integrity/admin";
import { auditSeasonRead } from "@/lib/integrity/audit";
import { seasonLocks } from "@/lib/integrity/season-clock";
import { seasonNow } from "@/lib/season/config";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/integrity/dossier?guild=<id or tag> — a guild's dossier (members, their direct links in and
 * out of the guild, flags, sanctions, Z-9 sister candidates on the season roster, the A-14 checklist for a
 * sanction against the guild, PvP of the last week, weak hints).
 * Admins only; every read while a season runs is an admin_audit row (GS §5.8).
 */
export async function GET(req: Request) {
  return adminRoute(async (admin) => {
    const key = new URL(req.url).searchParams.get("guild") ?? "";
    const g = key ? await findGuild(db, key) : null;
    if (!g) return adminJson({ error: "not_found", message: "Гильдия не найдена." }, 404);
    const d = await guildDossier(db, g.id, new Date(), seasonLocks(await seasonNow(db))?.rosterLockAt ?? null);
    if (!d) return adminJson({ error: "not_found" }, 404);
    await auditSeasonRead(db, admin, `guild:${g.id}`);
    return adminJson(d);
  });
}
