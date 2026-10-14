import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";
import { approvePayouts, recordSent, setPayoutHold } from "@/lib/season/payout";
import { PAYOUT_MESSAGE, confirmedOnChain, endSeason, payoutChainConfig, payoutRpc } from "@/lib/season/payout-route";

export const dynamic = "force-dynamic";

const ids = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 1000) : []);

/**
 * POST /api/admin/season/approve — Vlad's payout actions (GS §7.5–§7.6, WP-16), INTEGRITY_WRITERS only, each an
 * admin_audit row:
 *   { action: "approve", ids, screened: true, note? }  draft → approved (the wallets checked against the sanctions lists;
 *                                                      a cosmetic is granted at once);
 *   { action: "hold", id, note? } / { action: "release", id, note? }  a manual hold, or its release (a held row whose
 *                                                      automatic reasons are gone; `late_wallet` is the manual check);
 *   { action: "sent", ids, proof, note? }              the signature of the transaction Vlad signed and sent (checked on
 *                                                      the cluster first), or `idos:<ref>` of a transfer made in iDos.
 */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    const now = new Date();
    const season = await endSeason(db, now.getTime(), typeof b?.seasonId === "string" ? b.seasonId : null);
    if (!season) return adminJson({ error: "no_season" }, 404);
    const note = noteOf(b?.note);
    const fail = (r: { error: string; ids?: number[]; reason?: string }) => adminJson({ ...r, message: PAYOUT_MESSAGE[r.error] ?? r.error }, r.error === "not_found" ? 404 : 400);
    switch (b?.action) {
      case "approve": {
        const r = await approvePayouts(db, admin, season, { ids: ids(b.ids), screened: b.screened === true, note }, now);
        return r.ok ? adminJson(r) : fail(r);
      }
      case "hold":
      case "release": {
        const r = await setPayoutHold(db, admin, season, { id: Number(b.id), hold: b.action === "hold", note }, now);
        return r.ok ? adminJson(r) : fail(r);
      }
      case "sent": {
        const proof = typeof b.proof === "string" ? b.proof : "";
        const rpc = payoutRpc(payoutChainConfig());
        const r = await recordSent(db, admin, season, { ids: ids(b.ids), proof, note }, now, (sig) => confirmedOnChain(rpc, sig));
        return r.ok ? adminJson(r) : fail(r);
      }
      default:
        return adminJson({ error: "bad_body", message: "action: approve | hold | release | sent" }, 400);
    }
  });
}
