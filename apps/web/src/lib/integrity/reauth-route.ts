import { apiError } from "../lobby/route-helpers";
import { currentSeason } from "../season/config";
import { getSession } from "../session";
import { REAUTH_MESSAGE, freshAuth, reauthRequired, type ReauthAction } from "./reauth";
import { seasonLocks } from "./season-clock";

/**
 * Route side of the re-auth (reauth.ts): null when the action may go on, else the 403 `reauth_required`
 * answer (the client asks the player to sign in again, sign with the wallet or reopen from iDos).
 */
export async function reauthGate(action: ReauthAction | null, now = Date.now()): Promise<Response | null> {
  if (!action || !reauthRequired(action, seasonLocks(currentSeason()), now)) return null;
  const s = await getSession();
  if (freshAuth(s, now)) return null;
  return apiError(403, "reauth_required", REAUTH_MESSAGE);
}

/** A proof of the player just now (a wallet signature): stamps the session's re-auth time. */
export async function markReauth(now = Date.now()): Promise<void> {
  const s = await getSession();
  if (!s.userId || s.guest) return;
  s.authAt = now;
  await s.save();
}
