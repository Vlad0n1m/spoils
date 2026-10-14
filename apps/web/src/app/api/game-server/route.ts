import { NextRequest, NextResponse } from "next/server";
import { COUNTRY_KEY_RE, WORLD_KEY_RE, parseUrlMap, pickGameServerUrl } from "@/lib/game-server-pick";

function defaultGameServerUrl() {
  return process.env.NEXT_PUBLIC_GAME_SERVER_URL ?? "ws://localhost:2567";
}

function countryFromRequest(req: NextRequest) {
  return req.headers.get("x-vercel-ip-country")?.toUpperCase() || req.headers.get("cf-ipcountry")?.toUpperCase() || undefined;
}

/**
 * Picks the Colyseus WebSocket URL (lib/game-server-pick.ts): `?world=eu1` — the hex world server's own address
 * from GAME_SERVER_URL_BY_WORLD (HW §5.4, §12.5), then `?cc=KZ` (GAME_SERVER_URL_BY_COUNTRY), the edge's geo
 * country, the default.
 */
export function GET(req: NextRequest) {
  const url = pickGameServerUrl({
    world: req.nextUrl.searchParams.get("world"),
    cc: req.nextUrl.searchParams.get("cc"),
    geo: countryFromRequest(req),
    byWorld: parseUrlMap(process.env.GAME_SERVER_URL_BY_WORLD, WORLD_KEY_RE),
    byCountry: parseUrlMap(process.env.GAME_SERVER_URL_BY_COUNTRY, COUNTRY_KEY_RE),
    fallback: defaultGameServerUrl(),
  });
  return NextResponse.json({ url }, { headers: { "Cache-Control": "no-store" } });
}
