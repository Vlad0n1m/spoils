import { getIronSession, type SessionOptions } from "iron-session";
import { cookies, headers } from "next/headers";
import { TokenCookieStore, bearerToken } from "./session-token";
import { SESSION_TTL_SEC, sessionPassword } from "./session-secret";

export interface AppSession {
  userId?: string;
  nickname?: string;
  /** No DB row; join match without debiting balance. */
  guest?: boolean;
  /**
   * WP-13 (GS §8.8, lib/integrity/session-gate.ts): users.session_epoch when the session was signed in —
   * a lower one than the account's is over (Log out everywhere). Absent on older sessions (= 0).
   */
  epoch?: number;
  /** WP-13: wall ms of the last sign-in or re-auth (password, wallet signature, iDos sign-in): lib/integrity/reauth.ts. */
  authAt?: number;
}

/**
 * Whether the session cookie should use the Secure attribute.
 * Behind Nginx/Traefik, set: proxy_set_header X-Forwarded-Proto $scheme;
 * Without that, NODE_ENV=production defaults to secure=true (correct for HTTPS sites).
 */
async function resolveCookieSecure(): Promise<boolean> {
  const explicit = process.env.SESSION_COOKIE_SECURE?.trim().toLowerCase();
  if (explicit === "false" || explicit === "0") return false;
  if (explicit === "true" || explicit === "1") return true;

  const h = await headers();
  const forwarded = h.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (forwarded === "https") return true;
  if (forwarded === "http") return false;

  return process.env.NODE_ENV === "production";
}

async function getSessionOptions(): Promise<SessionOptions> {
  const password = sessionPassword();
  return {
    password,
    cookieName: "extract_session",
    // The seal expires with the cookie (iron-session's default seal TTL is 14 days: a copied cookie
    // stayed valid a week past its maxAge, security audit).
    ttl: SESSION_TTL_SEC,
    cookieOptions: {
      httpOnly: true,
      sameSite: "lax",
      secure: await resolveCookieSecure(),
      maxAge: SESSION_TTL_SEC,
      path: "/",
    },
  };
}

/** Token stores of the sessions read from an Authorization header (sessionToken). */
const tokenStores = new WeakMap<object, TokenCookieStore>();

/**
 * The request's session. The iDos client (deploy/idos-shell, served from the iDos Title host) sends
 * the session as `Authorization: Bearer <seal>` (third-party cookies are blocked on that cross-site
 * origin, Safari first); the seal is the same iron-session one the cookie would carry, so expiry and
 * tampering checks are unchanged. A browser never attaches that header on its own, so it is no CSRF
 * vector; CORS (middleware.ts) lets only the exact shell origins read the answers. Without the
 * header, the SameSite=Lax cookie as before.
 */
export async function getSession() {
  const options = await getSessionOptions();
  const token = bearerToken((await headers()).get("authorization"));
  if (token !== null) {
    const store = new TokenCookieStore(options.cookieName, token);
    const session = await getIronSession<AppSession>(store, options);
    tokenStores.set(session, store);
    return session;
  }
  const c = await cookies();
  return getIronSession<AppSession>(c, options);
}

/**
 * The session's seal after save() / destroy() when it came from an Authorization header (the client
 * stores it and sends it back), null for a cookie session. "" after destroy().
 */
export function sessionToken(session: object): string | null {
  return tokenStores.get(session)?.value ?? null;
}
