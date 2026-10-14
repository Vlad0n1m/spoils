/**
 * Which Colyseus WebSocket URL /api/game-server answers (pure; the route reads env and headers). Order:
 *   1. `world` (the hex world server the client joined, HW §5.4, §12.5) listed in GAME_SERVER_URL_BY_WORLD —
 *      every host of that world server sits behind its one public address (`/h1` … host paths go after it);
 *   2. `cc` (a per-browser ISO2 override) listed in GAME_SERVER_URL_BY_COUNTRY;
 *   3. the edge's geo country listed there;
 *   4. NEXT_PUBLIC_GAME_SERVER_URL.
 * One world server on one VPS (today) needs no map: every step falls through to the default.
 */
const CC_RE = /^[A-Z]{2}$/;
const WORLD_RE = /^[a-z0-9]{1,16}$/;

/** A JSON object env `{ "<key>": "<url>" }` → its entries whose key passes `keyRe` and whose url is a non-empty string. */
export function parseUrlMap(raw: string | undefined, keyRe: RegExp): Record<string, string> {
  const s = raw?.trim();
  if (!s) return {};
  try {
    const o = JSON.parse(s) as unknown;
    if (!o || typeof o !== "object" || Array.isArray(o)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (keyRe.test(k) && typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function pickGameServerUrl(o: {
  world?: string | null;
  cc?: string | null;
  geo?: string | null;
  byWorld: Readonly<Record<string, string>>;
  byCountry: Readonly<Record<string, string>>;
  fallback: string;
}): string {
  const world = o.world && WORLD_RE.test(o.world) ? o.world : null;
  if (world && o.byWorld[world]) return o.byWorld[world]!;
  const cc = o.cc?.toUpperCase();
  if (cc && CC_RE.test(cc) && o.byCountry[cc]) return o.byCountry[cc]!;
  const geo = o.geo?.toUpperCase();
  if (geo && CC_RE.test(geo) && o.byCountry[geo]) return o.byCountry[geo]!;
  return o.fallback;
}

export const WORLD_KEY_RE = WORLD_RE;
export const COUNTRY_KEY_RE = CC_RE;
