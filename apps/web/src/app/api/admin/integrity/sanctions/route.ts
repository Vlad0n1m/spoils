import { SANCTION_KINDS, type SanctionKind } from "@extract/shared";
import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";
import { decideAppeal, issueSanction, listSanctions, revokeSanction } from "@/lib/integrity/sanctions";
import { seasonNow } from "@/lib/season/config";

export const dynamic = "force-dynamic";

/** GET /api/admin/integrity/sanctions?filter=live|all|appeals — sanctions with their appeals. Admins only. */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const f = new URL(req.url).searchParams.get("filter");
    const filter = f === "all" || f === "appeals" ? f : "live";
    return adminJson({ sanctions: await listSanctions(db, { filter }) });
  });
}

/**
 * POST /api/admin/integrity/sanctions — INTEGRITY_WRITERS only, each an admin_audit row:
 *   { action: "issue", userId, kind, reason, until?, flagId?, replayWatched? } (season sanctions need a flag
 *     and a watched replay, GS §8.4)
 *   { action: "revoke", id, note? }
 *   { action: "appeal", appealId, status: "upheld" | "granted", note? } (granted lifts the sanction)
 */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    switch (b?.action) {
      case "issue": {
        const kind = b.kind as SanctionKind;
        if (typeof b.userId !== "string" || !SANCTION_KINDS.includes(kind) || typeof b.reason !== "string") {
          return adminJson({ error: "bad_body", message: "Нужны userId, kind, reason." }, 400);
        }
        const until = typeof b.until === "string" && b.until ? new Date(b.until) : null;
        if (until && Number.isNaN(until.getTime())) return adminJson({ error: "bad_until" }, 400);
        const flagId = b.flagId === undefined || b.flagId === null || b.flagId === "" ? null : Number(b.flagId);
        const r = await issueSanction(db, admin, {
          userId: b.userId,
          kind,
          reason: b.reason,
          until,
          flagId: flagId !== null && Number.isSafeInteger(flagId) ? flagId : null,
          replayWatched: b.replayWatched === true,
          seasonId: (await seasonNow(db)).pointsId,
        });
        if (!r.ok && r.error === "flag_not_theirs") {
          return adminJson({ ...r, message: "Флаг не про этот аккаунт и не про его гильдию (GS §8.4)." }, 400);
        }
        return adminJson(r, r.ok ? 200 : r.error === "unknown_user" || r.error === "unknown_flag" ? 404 : 400);
      }
      case "revoke": {
        const id = Number(b.id);
        if (!Number.isSafeInteger(id)) return adminJson({ error: "bad_body" }, 400);
        const r = await revokeSanction(db, admin, id, noteOf(b.note));
        return adminJson(r, r.ok ? 200 : r.error === "not_found" ? 404 : 409);
      }
      case "appeal": {
        const id = Number(b.appealId);
        if (!Number.isSafeInteger(id) || (b.status !== "upheld" && b.status !== "granted")) return adminJson({ error: "bad_body" }, 400);
        const r = await decideAppeal(db, admin, id, b.status, noteOf(b.note));
        return adminJson(r, r.ok ? 200 : r.error === "not_found" ? 404 : 409);
      }
      default:
        return adminJson({ error: "bad_body", message: "action: issue | revoke | appeal" }, 400);
    }
  });
}
