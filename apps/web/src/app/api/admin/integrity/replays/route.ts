import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";
import { adminPin } from "@/lib/integrity/replay-pins";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** POST /api/admin/integrity/replays `{ matchId, pin: boolean, note? }` — pin a replay as evidence (no end) or drop the admin pin. INTEGRITY_WRITERS only, audited. */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    if (typeof b?.matchId !== "string" || !UUID_RE.test(b.matchId) || typeof b.pin !== "boolean") return adminJson({ error: "bad_body" }, 400);
    const ok = await adminPin(db, admin, b.matchId.toLowerCase(), b.pin, noteOf(b.note));
    return ok ? adminJson({ ok: true }) : adminJson({ error: "not_found" }, 404);
  });
}
