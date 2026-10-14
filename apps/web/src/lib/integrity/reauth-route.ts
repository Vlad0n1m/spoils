import { apiError } from "../lobby/route-helpers";
import { currentSeason } from "../season/config";
import { getSession, sessionToken } from "../session";
import { REAUTH_MESSAGE, freshAuth, noteReauthWanted, reauthRequired, type ReauthAction } from "./reauth";
import { seasonLocks } from "./season-clock";

/**
 * Route side of the re-auth (reauth.ts): null when the action may go on, else the 403 `reauth_required`
 * answer (the client asks the player to sign in again, sign with the wallet or reopen from iDos).
 */
export async function reauthGate(action: ReauthAction | null, now = Date.now()): Promise<Response | null> {
  if (!action || !reauthRequired(action, seasonLocks(currentSeason()), now)) return null;
  const s = await getSession();
  if (freshAuth(s, now)) return null;
  // The next iDos launch of this account re-checks its ticket and counts as the re-auth (reauth.ts).
  if (s.userId && !s.guest) noteReauthWanted(s.userId, now);
  return apiError(403, "reauth_required", REAUTH_MESSAGE);
}

/**
 * A proof of the player just now (a signature of the already linked wallet): stamps the session's re-auth
 * time. Returns the new seal for a Bearer (iDos) session — the route hands it back as `token`.
 */
export async function markReauth(now = Date.now()): Promise<string | null> {
  const s = await getSession();
  if (!s.userId || s.guest) return null;
  s.authAt = now;
  await s.save();
  return sessionToken(s);
}
