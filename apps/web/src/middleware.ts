import { NextResponse, type NextRequest } from "next/server";
import { frameAncestorSources, frameAncestorsDirective, idosApiEnabled, isIdosApiPath } from "./lib/edition";
import { checkApiMutation, shellCorsHeaders } from "./lib/request-guard";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Runtime env (IDOS_TITLE_IDS, IDOS_FRAME_ANCESTORS) is read per request: the same build serves
 * spoils.gg, the Android app and the iDos client (lib/edition.ts).
 *
 * Pages: CSP `frame-ancestors 'self' https://idosgames.com https://www.idosgames.com <shell origins>`
 * (the iDos Title page frames its shell; nobody else may frame us: clickjacking of market / wallet).
 *
 * /api:
 * 1. /api/idos/* (iDos sign-in, SPOILS shop) answers 404 while IDOS_TITLE_IDS is empty.
 * 2. CORS for the iDos client on the exact shell origins of IDOS_TITLE_IDS (request-guard.ts); none
 *    for anyone else. The client sends its session as a Bearer token, never a cookie.
 * 3. CSRF guard of every state-changing /api route (request-guard.ts checkApiMutation): a cross-site
 *    or foreign-Origin POST/PUT/PATCH/DELETE is 403, a form body type 415. Game server and cron routes
 *    are left to their own HMAC / Bearer checks.
 */
export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (!pathname.startsWith("/api/")) {
    const res = NextResponse.next();
    res.headers.set("Content-Security-Policy", frameAncestorsDirective(frameAncestorSources(process.env)));
    return res;
  }
  const cors = shellCorsHeaders(req.headers.get("origin"));
  if (isIdosApiPath(pathname) && !idosApiEnabled()) {
    return NextResponse.json({ error: "not_found" }, { status: 404, headers: { ...NO_STORE, ...cors } });
  }
  if (cors && req.method === "OPTIONS") return new NextResponse(null, { status: 204, headers: cors });
  const blocked = checkApiMutation(req, pathname);
  if (blocked) return NextResponse.json({ error: blocked.error }, { status: blocked.status, headers: { ...NO_STORE, ...cors } });
  return NextResponse.next(cors ? { headers: cors } : undefined);
}

export const config = {
  // Every page and API route; not Next's own static chunks or the public asset folders.
  matcher: ["/((?!_next/static|_next/image|sprites/|lobby/|sfx/|landing/|favicon\\.ico|spoils\\.apk).*)"],
};
