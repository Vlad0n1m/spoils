import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";
import { writeAudit } from "@/lib/integrity/audit";
import { bumpEpoch, noteEpoch } from "@/lib/integrity/session-gate";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** POST /api/admin/integrity/sessions `{ userId, note? }` — ends every session of an account (epoch + 1, GS §8.8). INTEGRITY_WRITERS only, audited. */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    if (typeof b?.userId !== "string" || !UUID_RE.test(b.userId)) return adminJson({ error: "bad_body" }, 400);
    const userId = b.userId;
    const epoch = await db.transaction(async (tx) => {
      const e = await bumpEpoch(tx, userId, { inTx: true });
      if (e > 0) await writeAudit(tx, admin, { action: "session_reset", target: `user:${userId}`, newValue: { epoch: e }, note: noteOf(b.note) });
      return e;
    });
    noteEpoch(userId, epoch);
    return epoch > 0 ? adminJson({ ok: true, epoch }) : adminJson({ error: "not_found" }, 404);
  });
}
