import { after } from "next/server";
import { db } from "@/db/client";
import { clientIp } from "@/lib/auth-rate-limit";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { SOLANA_CLUSTER } from "@/lib/wallet/cluster";
import { LINK_ERRORS } from "@/lib/wallet/errors";
import { getLinkedWallet, linkWallet, unlinkWallet } from "@/lib/wallet/link";
import { walletIsOnlyLogin } from "@/lib/wallet/login";
import { linkBodySchema, proofFromBody, walletLinkLimiter } from "@/lib/wallet/request";
import { markWalletReauth, reauthGate } from "@/lib/integrity/reauth-route";
import { isPayoutWallet, linkGone, payoutDestLocks } from "@/lib/integrity/payout-dest";
import { resolveWalletRoot } from "@/lib/integrity/roots";
import { spoilsPayConfig } from "@/lib/spoils-pay/config";
import { createRootRpc } from "@/lib/spoils-pay/rpc";

export const dynamic = "force-dynamic";

/**
 * The account's self-custody Solana wallet (identity only: no transfers, no transaction signing).
 *   GET    → { wallet: { address, linkedAt } | null, cluster }
 *   POST   { address, message, signature } (base64) → verifies the Sign-In with Solana proof against
 *          the nonce from POST /api/wallet/link/nonce and links the address
 *   DELETE → unlinks
 * Registered users only; guests get 403.
 */
export async function GET() {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  return json({ wallet: await getLinkedWallet(db, c.userId), cluster: SOLANA_CLUSTER });
}

/** Failures that say nothing about a guessing attempt (the proof itself was fine). */
const NOT_COUNTED = new Set(["address_taken", "already_linked"]);

export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;

  const ip = clientIp(req);
  const gate = walletLinkLimiter.begin(ip, c.userId);
  if (!gate.ok) {
    const res = apiError(429, "rate_limited", "Too many attempts. Wait a minute and try again.");
    res.headers.set("Retry-After", String(gate.retryAfterSec));
    return res;
  }

  const parsed = linkBodySchema.safeParse(await readJson(req));
  if (!parsed.success) {
    walletLinkLimiter.fail(c.userId, ip);
    return apiError(400, "bad_body", "The wallet answer was incomplete. Try again.");
  }
  const before = await getLinkedWallet(db, c.userId);
  const r = await linkWallet(db, c.userId, proofFromBody(parsed.data));
  if (!r.ok) {
    if (!NOT_COUNTED.has(r.error)) walletLinkLimiter.fail(c.userId, ip);
    const e = LINK_ERRORS[r.error];
    return apiError(e.status, r.error, e.message);
  }
  walletLinkLimiter.succeed(c.userId, ip);
  // WP-13 (GS §8.8): a signature of the wallet ALREADY linked — linked no later than this session's sign-in
  // or last re-auth — is a re-auth (payout address, guild actions from T−30). Linking a new wallet proves
  // nothing about the account's owner, and neither does signing again with a wallet this session linked
  // itself (a stolen session would link its thief's wallet, sign twice and take the payout): `reauth: false`.
  // A Bearer client gets its seal.
  const same = before?.address === r.wallet.address;
  const re = same ? await markWalletReauth(Date.parse(before!.linkedAt)) : null;
  // A new wallet's funding root (GS §8.2) is read now, after the answer, not at the next cron.
  if (!same) {
    const address = r.wallet.address;
    try {
      after(async () => {
        try {
          await resolveWalletRoot(db, createRootRpc(spoilsPayConfig().rpcUrl), address);
        } catch (e) {
          console.error("[wallet/link] funding root", e instanceof Error ? e.message : e);
        }
      });
    } catch {
      // No request scope that can wait (a test harness): the hourly integrity-roots cron reads it.
    }
  }
  return json({ wallet: r.wallet, ...(re ? { reauth: re.ok } : {}), ...(re?.token ? { token: re.token } : {}) });
}

export async function DELETE(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: false });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  // WP-13 (GS §8.8, Z-6): unlinking the payout wallet changes the payout address — a fresh sign-in first,
  // and the address goes with the link (lib/integrity/payout-dest.ts linkGone).
  const linked = await getLinkedWallet(db, c.userId);
  // An account made by the wallet sign-in has no other login: unlinking would lock its owner out for good.
  if (linked && (await walletIsOnlyLogin(db, c.userId))) {
    return apiError(409, "only_login", "This wallet is how you sign in. Add an email login first, then you can unlink it.");
  }
  if (linked && (await isPayoutWallet(db, c.userId, linked.address))) {
    const reauth = await reauthGate("payout_dest");
    if (reauth) return reauth;
  }
  const r = await unlinkWallet(db, c.userId);
  if (r.unlinked) await linkGone(db, c.userId, await payoutDestLocks(db));
  return json({ wallet: null, unlinked: r.unlinked });
}
