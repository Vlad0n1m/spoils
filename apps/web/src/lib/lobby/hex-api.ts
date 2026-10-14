/**
 * The world API adapter (HW §12.1, §12.5): the only place the client fetches the world map, the server
 * list and the "where are mine" data. Live routes are WP-7's (`/api/world/hex`, `/api/world/hex/me`,
 * `/api/world/servers`, `/api/world/servers/me`, `POST /api/world/server`, `/api/party/where`); until
 * they are merged, a 404 from a route switches this page to the mock (hex-mock.ts) and every answer says
 * `source: "mock"` so the map can show a "Preview data" mark. `?world=mock` / `?world=live` in the page URL
 * or NEXT_PUBLIC_WORLD_API force a mode. Swapping to the real API needs no change outside this file.
 */
import { mockHexMe, mockServers, mockServersMe, mockWorldHex } from "./hex-mock";
import type { PartyWhereDto, ServerPickErrorCode, WorldHexDto, WorldHexMeDto, WorldServerDto, WorldServersMeDto } from "./hex-dto";

export type WorldApiMode = "live" | "mock";
export type WorldApiSource = WorldApiMode;

/** A fetched answer, where it came from and its CDN age header (for the lobby clock). */
export interface WorldApiResult<T> {
  data: T;
  source: WorldApiSource;
  age: string | null;
}

/** Mode forced by the page URL (`?world=mock|live`) or the build env; null = auto (live, mock on 404). */
export function forcedWorldApiMode(search: string, env: string | undefined): WorldApiMode | null {
  const q = new URLSearchParams(search).get("world");
  if (q === "mock" || q === "live") return q;
  return env === "mock" || env === "live" ? env : null;
}

let mode: WorldApiMode | null = null;
/** Mock server selection (POST /api/world/server is WP-7's). */
let mockSelected: string | null = null;

function currentMode(): WorldApiMode | null {
  if (mode) return mode;
  if (typeof window === "undefined") return null;
  return forcedWorldApiMode(window.location.search, process.env.NEXT_PUBLIC_WORLD_API);
}

/** Tests: forget the auto-detected mode. */
export function resetWorldApiMode(next: WorldApiMode | null = null): void {
  mode = next;
  mockSelected = null;
}

/** The mode the adapter settled on so far (null before the first answer in auto mode). */
export function worldApiMode(): WorldApiMode | null {
  return currentMode();
}

class HttpError extends Error {
  constructor(readonly status: number, readonly body: unknown) {
    super(`http ${status}`);
  }
}

async function getJson(url: string, init: RequestInit): Promise<{ body: unknown; age: string | null }> {
  const res = await fetch(url, init);
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new HttpError(res.status, body);
  return { body, age: res.headers.get("age") };
}

/**
 * Live first unless the mode is mock; a 404 (the route is not in this build) turns the page to mock for
 * good. Other failures throw (the caller keeps its last answer).
 */
async function liveOrMock<T>(live: () => Promise<{ body: unknown; age: string | null }>, valid: (v: unknown) => v is T, mock: () => T): Promise<WorldApiResult<T>> {
  if (currentMode() !== "mock") {
    try {
      const r = await live();
      if (!valid(r.body)) throw new Error("bad body");
      if (!mode) mode = "live";
      return { data: r.body, source: "live", age: r.age };
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404) || currentMode() === "live") throw err;
      mode = "mock";
    }
  }
  return { data: mock(), source: "mock", age: null };
}

const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export function isWorldHexDto(v: unknown): v is WorldHexDto {
  return obj(v) && typeof v.serverId === "string" && typeof v.serverTime === "number" && Array.isArray(v.tiles);
}
function isServers(v: unknown): v is WorldServerDto[] {
  return Array.isArray(v) && v.every((s) => obj(s) && typeof s.id === "string" && typeof s.players === "number");
}
function isServersMe(v: unknown): v is WorldServersMeDto {
  return obj(v) && "selected" in v && obj(v.guildmates) && obj(v.friends);
}
function isHexMe(v: unknown): v is WorldHexMeDto {
  return obj(v) && Array.isArray(v.party) && obj(v.guild);
}
function isPartyWhere(v: unknown): v is PartyWhereDto {
  return obj(v) && Array.isArray(v.members);
}

/** GET /api/world/hex?server= — public: anyone may look at the world (Vlad 14.10). `now` feeds the mock. */
export function fetchWorldHex(serverId: string, now: number): Promise<WorldApiResult<WorldHexDto>> {
  return liveOrMock(
    () => getJson(`/api/world/hex?server=${encodeURIComponent(serverId)}`, { credentials: "omit" }),
    isWorldHexDto,
    () => {
      const d = mockWorldHex(serverId, now) ?? mockWorldHex(mockServers()[0]!.id, now);
      return d!;
    },
  );
}

/** GET /api/world/servers — public. */
export function fetchServers(): Promise<WorldApiResult<WorldServerDto[]>> {
  return liveOrMock(() => getJson("/api/world/servers", { credentials: "omit" }), isServers, mockServers);
}

/** GET /api/world/servers/me — the caller's selection, pins and people per server. Signed out: the public default. */
export function fetchServersMe(signedIn: boolean): Promise<WorldApiResult<WorldServersMeDto>> {
  if (!signedIn) return Promise.resolve({ data: mockServersMe(false), source: currentMode() ?? "live", age: null });
  return liveOrMock(
    () => getJson("/api/world/servers/me", { credentials: "include", cache: "no-store" }),
    isServersMe,
    () => {
      const d = mockServersMe(true);
      return mockSelected ? { ...d, selected: mockSelected } : d;
    },
  );
}

/** GET /api/world/hex/me — no-store, only while the map is open. Signed out: empty. */
export function fetchHexMe(signedIn: boolean, now: number): Promise<WorldApiResult<WorldHexMeDto>> {
  if (!signedIn) return Promise.resolve({ data: { party: [], guild: {} }, source: currentMode() ?? "live", age: null });
  return liveOrMock(() => getJson("/api/world/hex/me", { credentials: "include", cache: "no-store" }), isHexMe, () => mockHexMe(true, now));
}

/** GET /api/party/where — in the raid, every WORLD_MAP.PARTY_WHERE_POLL_MS while the World tab is open. */
export function fetchPartyWhere(now: number): Promise<WorldApiResult<PartyWhereDto>> {
  return liveOrMock(
    () => getJson("/api/party/where", { credentials: "include", cache: "no-store" }),
    isPartyWhere,
    () => ({ members: mockHexMe(true, now).party }),
  );
}

export type SelectServerResult = { ok: true } | { ok: false; error: ServerPickErrorCode | "unknown"; serverId?: string };

/** POST /api/world/server {serverId} — lobby only (HW §12.5). */
export async function selectServer(serverId: string): Promise<SelectServerResult> {
  if (currentMode() === "mock") {
    mockSelected = serverId;
    return { ok: true };
  }
  try {
    const res = await fetch("/api/world/server", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serverId }),
    });
    if (res.status === 404 && currentMode() !== "live") {
      mode = "mock";
      mockSelected = serverId;
      return { ok: true };
    }
    if (res.ok) return { ok: true };
    const b = (await res.json().catch(() => null)) as { error?: unknown; serverId?: unknown } | null;
    const e = b?.error;
    const code: ServerPickErrorCode | "unknown" = e === "in_raid" || e === "server_full" || e === "party_elsewhere" ? e : "unknown";
    return { ok: false, error: code, ...(typeof b?.serverId === "string" ? { serverId: b.serverId } : {}) };
  } catch {
    return { ok: false, error: "unknown" };
  }
}
