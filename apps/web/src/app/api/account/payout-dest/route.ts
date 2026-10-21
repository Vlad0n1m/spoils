import { db } from "@/db/client";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { payoutDestLocks, payoutDestOf, setPayoutDest } from "@/lib/integrity/payout-dest";
import { reauthGate } from "@/lib/integrity/reauth-route";

export const dynamic = "force-dynamic";

/**
 * The SPOILS payout destination (GS Z-6, §8.8; lib/integrity/payout-dest.ts).
 *   GET  → PayoutDestDto (the current destination, what can be chosen, whether a late change holds it)
 *   POST { kind: "sol" | "idos" } → the linked Solana wallet or the linked iDos account becomes the
 *        destination. Needs a fresh sign-in (403 reauth_required); after T−14 the payout is held for a
 *        manual check (`held`).
 * Registered users only. Pivot 21.10: no season payouts and no UI for it any more; the route stays only because the
 * wallet link (app/api/wallet/link, owned by the sign-in work) and the re-auth tests (lib/integrity/routes.test.ts)
 * still drive the same Z-6 records. Remove it together with lib/integrity/payout-dest.ts once those move on.
 */
export async function GET() {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const dto = await payoutDestOf(db, c.userId, await payoutDestLocks(db));
  return dto ? json(dto) : apiError(404, "not_found");
}

const ERRORS = {
  unknown_user: [404, "Account not found."],
  no_wallet: [409, "Link a Solana wallet first."],
  no_idos: [409, "Link an iDos account first."],
} as const;

export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const kind = (await readJson(req) as { kind?: unknown } | null)?.kind;
  if (kind !== "sol" && kind !== "idos") return apiError(400, "bad_body", "Send { kind: \"sol\" | \"idos\" }.");
  const reauth = await reauthGate("payout_dest");
  if (reauth) return reauth;
  // Every season whose payouts a change now can redirect (an ended one still paying, too), not only the running one.
  const r = await setPayoutDest(db, c.userId, kind, await payoutDestLocks(db));
  if (!r.ok) {
    const [status, message] = ERRORS[r.error];
    return apiError(status, r.error, message);
  }
  return json({ ...r.dto, changed: r.changed });
}
