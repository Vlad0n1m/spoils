import { FLAG_STATUSES, type FlagStatus } from "@extract/shared";
import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { listFlags, resolveFlag } from "@/lib/integrity/flags";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";

export const dynamic = "force-dynamic";

/** GET /api/admin/integrity/flags?status=open|dismissed|confirmed|all&user=&guild=&rule= — flags, newest first. Admins only. */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const q = new URL(req.url).searchParams;
    const st = q.get("status");
    const status = st === "all" || FLAG_STATUSES.includes(st as FlagStatus) ? (st as FlagStatus | "all") : "open";
    return adminJson({ flags: await listFlags(db, { status, userId: q.get("user"), guildId: q.get("guild"), rule: q.get("rule") }) });
  });
}

/** POST /api/admin/integrity/flags `{ id, status, note? }`: close (dismissed / confirmed) or reopen a flag. INTEGRITY_WRITERS only, audited. */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    const id = Number(b?.id);
    const status = b?.status as FlagStatus;
    if (!Number.isSafeInteger(id) || !FLAG_STATUSES.includes(status)) return adminJson({ error: "bad_body", message: "Нужны id и status." }, 400);
    const r = await resolveFlag(db, admin, id, status, noteOf(b?.note));
    if (!r.ok) return adminJson({ error: r.error }, r.error === "not_found" ? 404 : r.error === "unchanged" ? 409 : 400);
    return adminJson(r);
  });
}
