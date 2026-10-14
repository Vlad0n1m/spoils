import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { parseReleasedSetBody, setReleasedResources } from "@/lib/admin/params";
import { adminRoute } from "@/lib/admin/server";
import type { AdminReleasedSetResult } from "@/lib/admin/types";

export const dynamic = "force-dynamic";

const STATUS: Record<Exclude<AdminReleasedSetResult, { ok: true }>["error"], number> = {
  bad_body: 400,
  bad_value: 400,
  stale: 409,
};

/**
 * POST /api/admin/params/released `{ value, expected, note? }` (WP-12, GS B-1): sets
 * economy_params.released_resources — null (the phase schedule), a list of resources, or resource → ISO
 * time — with an admin_audit row and a public economy_param_log line per resource whose release changed.
 * 409 `stale` when the value changed since the admin loaded it. Admins only (else 404).
 */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    let raw: unknown = undefined;
    try {
      raw = await req.json();
    } catch {
      raw = undefined;
    }
    const body = parseReleasedSetBody(raw);
    if (!body) {
      const r: AdminReleasedSetResult = { ok: false, error: "bad_body", message: "Нужны value и expected." };
      return adminJson(r, STATUS.bad_body);
    }
    const r = await setReleasedResources(db, admin, body);
    if (r.ok) console.info(`[admin] ${admin.nickname} set released_resources: ${JSON.stringify(r.audit.oldValue)} -> ${JSON.stringify(r.audit.newValue)}`);
    return adminJson(r, r.ok ? 200 : STATUS[r.error]);
  });
}
