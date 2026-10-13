import { randomUUID } from "node:crypto";
import { NextResponse, after } from "next/server";
import { db } from "@/db/client";
import { cleanVisit } from "@/lib/analytics/platform";
import { requestSignals, writeVisit } from "@/lib/analytics/track";
import { VISITOR_COOKIE } from "@/lib/analytics/types";
import { KeyedBucket, clientIp } from "@/lib/auth-rate-limit";
import { readJson } from "@/lib/lobby/route-helpers";

export const dynamic = "force-dynamic";

const YEAR_SEC = 365 * 24 * 3600;
/** New visitor ids per client address (in memory only, the address is never stored). */
const newVisitors = new KeyedBucket({ burst: 20, refillMs: 30_000, maxKeys: 10_000 });

/**
 * The landing / play page beacon (components/analytics/visit-beacon.tsx; Vlad 13.10: a first-party
 * anonymous cookie is fine, no third-party analytics). Body `{ step?: "landing_view" | "play_click",
 * path, ref, utm_source, utm_medium, utm_campaign }`. Sets the `sv` cookie (random uuid, 1 year)
 * when missing, records the visitor's first touch (visitors) and the step once (funnel_events). Bots
 * get the same 204 and nothing is written. Always 204, never cached.
 */
export async function POST(req: Request) {
  const done = new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  if (process.env.PLAYER_ANALYTICS?.trim().toLowerCase() === "off") return done;
  const s = await requestSignals();
  if (s.bot) return done;
  let visitorId = s.visitorId;
  if (!visitorId) {
    if (!newVisitors.take(clientIp(req)).ok) return done;
    visitorId = randomUUID();
    done.cookies.set(VISITOR_COOKIE, visitorId, {
      httpOnly: true,
      sameSite: "lax",
      secure: new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https",
      maxAge: YEAR_SEC,
      path: "/",
    });
  }
  const own = [req.headers.get("host"), ...(req.headers.get("x-forwarded-host") ?? "").split(",")]
    .map((h) => h?.trim())
    .filter((h): h is string => !!h);
  const visit = cleanVisit(await readJson(req), own);
  const id = visitorId;
  after(async () => {
    try {
      await writeVisit(db, { visitorId: id, platform: s.platform, visit });
    } catch (e) {
      console.error("[analytics] visit failed", e);
    }
  });
  return done;
}
