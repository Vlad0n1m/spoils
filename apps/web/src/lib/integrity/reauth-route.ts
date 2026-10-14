import { apiError } from "../lobby/route-helpers";
import { db as appDb } from "../../db/client";
import { seasonNow } from "../season/config";
import { getSession, sessionToken } from "../session";
import { REAUTH_MESSAGE, freshAuth, noteReauthWanted, reauthRequired, walletReauthCounts, type ReauthAction } from "./reauth";
import { seasonLocks } from "./season-clock";

/**
 * Route side of the re-auth (reauth.ts): null when the action may go on, else the 403 `reauth_required`
 * answer (the client asks the player to sign in again, sign with the wallet or reopen from iDos).
 */
export async function reauthGate(action: ReauthAction | null, now = Date.now()): Promise<Response | null> {
  if (!action || !reauthRequired(action, seasonLocks(await seasonNow(appDb)), now)) return null;
  const s = await getSession();
  // `now` may be the world clock (a dev offset, lib/world/clock.ts) for the season's deadlines; the sign-in
  // time is wall time.
  const wall = Date.now();
  if (freshAuth(s, wall)) return null;
  // The next iDos launch of this account re-checks its ticket and counts as the re-auth (reauth.ts).
  if (s.userId && !s.guest) noteReauthWanted(s.userId, wall);
  return apiError(403, "reauth_required", REAUTH_MESSAGE);
}

/**
 * A signature of the already linked wallet (POST /api/wallet/link): a proof of the player just now only when
 * the wallet was linked no later than the session's last sign-in or re-auth (walletReauthCounts — never a
 * wallet this session linked itself). Then the session's re-auth time is stamped; `token` is the new seal
 * for a Bearer (iDos) session — the route hands it back.
 */
export async function markWalletReauth(walletLinkedAtMs: number, now = Date.now()): Promise<{ ok: boolean; token: string | null }> {
  const s = await getSession();
  if (!s.userId || s.guest || !walletReauthCounts(walletLinkedAtMs, s)) return { ok: false, token: null };
  s.authAt = now;
  await s.save();
  return { ok: true, token: sessionToken(s) };
}
