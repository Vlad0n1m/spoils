import { NextResponse, after } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { users } from "@/db/schema";
import { getSession, sessionToken } from "@/lib/session";
import { stampSession } from "@/lib/integrity/session-gate";
import { trackSession } from "@/lib/analytics/track";
import { deriveDepositPubkey } from "@/lib/keypair";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { clientIp, registerLimiter } from "@/lib/auth-rate-limit";
import { readJson } from "@/lib/lobby/route-helpers";
import { LOGIN_ERRORS } from "@/lib/wallet/errors";
import { walletSignIn } from "@/lib/wallet/login";
import { linkBodySchema, proofFromBody, walletLoginLimiter } from "@/lib/wallet/request";
import { resolveWalletRoot } from "@/lib/integrity/roots";
import { spoilsPayConfig } from "@/lib/spoils-pay/config";
import { createRootRpc } from "@/lib/spoils-pay/rpc";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function reply(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

class DepositKeyError extends Error {}

/** Failures that say nothing about a guessing attempt (the proof itself was fine). */
const NOT_COUNTED = new Set(["nickname_unavailable", "rate_limited"]);

/**
 * Wallet sign-in / sign-up (Sign-In with Solana, lib/wallet/login.ts): the proof of POST
 * /api/auth/wallet/nonce's challenge, signed by Phantom & co. in the browser or the Seed Vault through the
 * Mobile Wallet Adapter on a Seeker.
 *   POST { address, message, signature } (base64) →
 *     { status: "signed_in", user }                                  the wallet's account (after merges);
 *     { status: "created", user, carried, nicknamePick: { until } }   a new account with the wallet linked
 *        (a guest session's newest extraction carried over, as the email sign-up does); the player then
 *        picks a nickname once (POST /api/auth/wallet/nickname).
 *   400 bad_body / proof errors (LOGIN_ERRORS) / already_logged_in, 409 nickname_unavailable,
 *   429 rate_limited (verify throttle per IP; new accounts share the email sign-up's per-IP budget),
 *   503 server_misconfigured.
 * A registered session must sign out first (linking a wallet to it is POST /api/wallet/link).
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return reply(blocked.status, { error: blocked.error });

  const session = await getSession();
  if (session.userId && !session.guest) return reply(400, { error: "already_logged_in", message: "You are already signed in." });

  const ip = clientIp(req);
  const failKey = `ip:${ip}`;
  const gate = walletLoginLimiter.begin(ip, failKey);
  if (!gate.ok) {
    return reply(429, { error: "rate_limited", message: "Too many attempts. Wait a minute and try again." }, { "Retry-After": String(gate.retryAfterSec) });
  }
  const parsed = linkBodySchema.safeParse(await readJson(req));
  if (!parsed.success) {
    walletLoginLimiter.fail(failKey, ip);
    return reply(400, { error: "bad_body", message: "The wallet answer was incomplete. Try again." });
  }

  const guest = session.guest && session.userId ? { id: session.userId, nickname: session.nickname ?? null } : null;
  let r: Awaited<ReturnType<typeof walletSignIn>>;
  try {
    r = await walletSignIn(db, proofFromBody(parsed.data), {
      guest,
      mayCreate: () => registerLimiter.take(`wallet:${ip}`).ok,
      depositOf: (id) => {
        try {
          return deriveDepositPubkey(id);
        } catch {
          throw new DepositKeyError("deposit key derivation failed");
        }
      },
    });
  } catch (e) {
    if (e instanceof DepositKeyError) return reply(503, { error: "server_misconfigured" });
    throw e;
  }
  if (!r.ok) {
    if (!NOT_COUNTED.has(r.error)) walletLoginLimiter.fail(failKey, ip);
    const e = LOGIN_ERRORS[r.error];
    return reply(e.status, { error: r.error, message: e.message });
  }
  walletLoginLimiter.succeed(failKey, ip);

  session.guest = false;
  session.userId = r.userId;
  session.nickname = r.nickname;
  // A wallet signature proves the player like a password does (re-auth clock, lib/integrity/reauth.ts).
  await stampSession(db, session, r.userId);
  await session.save();
  await trackSession({ userId: r.userId, guest: false }, r.status === "created");

  if (r.status === "created") {
    // A new wallet's funding root (GS §8.2) is read now, not at the next cron (as POST /api/wallet/link does).
    const address = r.address;
    try {
      after(async () => {
        try {
          await resolveWalletRoot(db, createRootRpc(spoilsPayConfig().rpcUrl), address);
        } catch (e) {
          console.error("[auth/wallet] funding root", e instanceof Error ? e.message : e);
        }
      });
    } catch {
      // No request scope that can wait (a test harness): the hourly integrity-roots cron reads it.
    }
  }

  const [u] = await db
    .select({ id: users.id, email: users.email, nickname: users.nickname, balanceCents: users.balanceCents, depositAddress: users.depositAddress })
    .from(users)
    .where(eq(users.id, r.userId))
    .limit(1);
  const user = u
    ? { id: u.id, email: u.email, nickname: u.nickname, balanceCents: u.balanceCents.toString(), depositAddress: u.depositAddress, isGuest: false }
    : null;
  // A Bearer-session client (only the iDos shell sends one; it never shows this sign-in) gets its new seal.
  const token = sessionToken(session);
  return reply(200, {
    status: r.status,
    user,
    wallet: r.address,
    ...(token ? { token } : {}),
    ...(r.status === "created" ? { carried: r.carried, nicknamePick: { until: r.pickUntil.toISOString() } } : {}),
  });
}
