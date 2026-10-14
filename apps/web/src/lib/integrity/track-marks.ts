import { after } from "next/server";
import { cookies, headers } from "next/headers";
import { db as appDb } from "../../db/client";
import { parseVisitorId } from "../analytics/platform";
import { WriteThrottle } from "../analytics/throttle";
import { VISITOR_COOKIE } from "../analytics/types";
import { seasonNow } from "../season/config";
import { marksOf, marksSecret, writeMarks, type DeviceHint } from "./signals";

/**
 * Session marks bound to the request (signals.ts): the lobby load / PLAY (lib/analytics/track.ts
 * trackActivity) marks the network prefix and the visitor cookie, POST /api/integrity/device the device.
 * Registered accounts only, at most once per account, UTC day and kind every MARK_WINDOW_MS (in-memory
 * throttle; a restart costs one extra upsert). Writes run after the response and only log on failure.
 */

const MARK_WINDOW_MS = 30 * 60_000;
const throttle = new WriteThrottle(MARK_WINDOW_MS);

function requestIp(h: Headers): string | null {
  const real = h.get("x-real-ip")?.trim();
  if (real) return real;
  const hops = h.get("x-forwarded-for")?.split(",").map((x) => x.trim()).filter(Boolean) ?? [];
  return hops[hops.length - 1] ?? null;
}

export async function trackMarks(userId: string, device: DeviceHint | null = null): Promise<void> {
  const secret = marksSecret();
  if (!secret) return;
  const day = new Date().toISOString().slice(0, 10);
  if (!throttle.take(`${userId}|${day}|${device ? "dev" : "net"}`)) return;
  const h = await headers();
  const c = await cookies();
  const seasonId = (await seasonNow(appDb)).id;
  const marks = marksOf(secret, seasonId, {
    ip: device ? null : requestIp(h),
    userAgent: h.get("user-agent"),
    device,
    visitorId: device ? null : parseVisitorId(c.get(VISITOR_COOKIE)?.value),
  });
  if (marks.length === 0) return;
  after(async () => {
    try {
      await writeMarks(appDb, userId, seasonId, marks);
    } catch (e) {
      console.error("[integrity] marks failed", e);
    }
  });
}
