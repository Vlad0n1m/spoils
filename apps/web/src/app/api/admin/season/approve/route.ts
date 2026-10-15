import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";
import { approvePayouts, recordSent, returnPayout, setPayoutHold } from "@/lib/season/payout";
import { HOLD_MESSAGE, PAYOUT_MESSAGE, endSeason, payoutChain, payoutChainConfig, payoutRpc } from "@/lib/season/payout-route";

export const dynamic = "force-dynamic";

const ids = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 1000) : []);

/**
 * POST /api/admin/season/approve — Vlad's payout actions (GS §7.5–§7.6, WP-16), INTEGRITY_WRITERS only, each an
 * admin_audit row:
 *   { action: "approve", ids, screened: true, note? }  draft → approved (the wallets checked against the sanctions lists;
 *                                                      a cosmetic is granted at once);
 *   { action: "hold", id, note? } / { action: "release", id, note? }  a manual hold, or its release (a held row whose
 *                                                      automatic reasons are gone; releasing `late_wallet` is the manual
 *                                                      check of that wallet);
 *   { action: "return", id, note }                     a draft or held row back to the fund (a wallet that failed the
 *                                                      sanctions screening): `returned`, the next season's fund takes it;
 *   { action: "sent", ids, proof, note? }              the signature of the transaction Vlad signed and sent, read back
 *                                                      from the cluster and checked to be THAT batch transaction of these
 *                                                      rows (202 `pending` until it is confirmed — the page asks again;
 *                                                      400 `tx_failed` when it landed with an error, `tx_mismatch` when it
 *                                                      is another transaction), or `idos:<ref>` of a transfer made in iDos.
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
    const fail = (r: { error: string; ids?: number[]; reason?: string }) =>
      adminJson(
        { ...r, message: `${PAYOUT_MESSAGE[r.error] ?? r.error}${r.reason ? ` (${HOLD_MESSAGE[r.reason] ?? r.reason})` : ""}` },
        r.error === "not_found" ? 404 : r.error === "pending" ? 202 : r.error === "no_chain" ? 503 : 400,
      );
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
      case "return": {
        const r = await returnPayout(db, admin, season, { id: Number(b.id), note: note ?? "" }, now);
        return r.ok ? adminJson(r) : fail(r);
      }
      case "sent": {
        const proof = typeof b.proof === "string" ? b.proof : "";
        const cfg = payoutChainConfig();
        const r = await recordSent(db, admin, season, { ids: ids(b.ids), proof, note }, now, payoutChain(cfg, payoutRpc(cfg)));
        return r.ok ? adminJson(r) : fail(r);
      }
      default:
        return adminJson({ error: "bad_body", message: "action: approve | hold | release | return | sent" }, 400);
    }
  });
}
