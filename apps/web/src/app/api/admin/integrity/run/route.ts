import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { writerOnly } from "@/lib/integrity/admin-route";
import { writeAudit } from "@/lib/integrity/audit";
import { runIntegrity } from "@/lib/integrity/run";
import { spoilsPayConfig } from "@/lib/spoils-pay/config";
import { createRootRpc } from "@/lib/spoils-pay/rpc";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** POST /api/admin/integrity/run — the nightly integrity run now (flags only, never a sanction). INTEGRITY_WRITERS only, audited. */
export async function POST() {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const r = await runIntegrity(db, { rpc: createRootRpc(spoilsPayConfig().rpcUrl) });
    await writeAudit(db, admin, { action: "integrity_run", target: "integrity", newValue: { ok: r.ok, errors: r.errors.length } });
    return adminJson(r);
  });
}
