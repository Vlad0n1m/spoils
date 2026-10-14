/**
 * The world API adapter (HW §12.1, §12.5, §15): the only place the client fetches the client flags, the world
 * map, the server list and the "where are mine" data. Live routes are WP-7's (`/api/client-config`,
 * `/api/world/hex`, `/api/world/hex/me`, `/api/world/servers`, `/api/world/servers/me`, `POST /api/world/server`,
 * `/api/party/where`); until they are merged, a MISSING route (a 404 that is not the API's own JSON
 * `{error}` — Next's not-found page) switches this page to the mock (hex-mock.ts; outside production builds
 * only, autoMockAllowed) and every answer says
 * `source: "mock"` so the map can show a "Preview data" mark. An API 404 (`{error:"no_server"}` of a stale or
 * unknown server id) is an ordinary error (WorldApiError) and never turns the page to the mock.
 * `?world=mock` / `?world=live` in the page URL or NEXT_PUBLIC_WORLD_API force a mode. Swapping to the real
 * API needs no change outside this file.
 * TODO(WP-7 merge, plan §5 p. 402): delete the mock branch (hex-mock.ts and liveOrMock's fallback).
 */
import { mockClientConfig, mockHexMe, mockServers, mockServersMe, mockWorldHex } from "./hex-mock";
import type { ClientConfigDto, MaintenanceDto, PartyWhereDto, ServerPickErrorCode, WorldHexDto, WorldHexMeDto, WorldServerDto, WorldServersMeDto } from "./hex-dto";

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

/** A failed world API call: the HTTP status and the API's own `{error}` code ("" when the body has none). */
export class WorldApiError extends Error {
  readonly code: string;
  constructor(readonly status: number, readonly body: unknown) {
    super(`http ${status}`);
    const e = (body as { error?: unknown } | null)?.error;
    this.code = typeof e === "string" ? e : "";
  }
}

/**
 * A missing route may turn the page to the mock only outside production builds (dev, the E2E, the bench). In
 * production it is an error like any other: the client-config flag then stays unanswered and the lobby keeps
 * the Steppe (HW §15, plan §5 p. 426) — the mock's `features.hex: true` must never switch a live lobby to fake
 * world data because a route is missing or a proxy answered a bare 404. `?world=mock` still forces it.
 */
function autoMockAllowed(): boolean {
  return process.env.NODE_ENV !== "production";
}

/**
 * The route is not in this build (before the WP-7 merge): a 404 without the API's JSON `{error}` — Next's
 * not-found page. A 404 the route itself answered (`{error:"no_server"}`) is not.
 */
export function routeMissing(err: unknown): boolean {
  return err instanceof WorldApiError && err.status === 404 && err.code === "";
}

async function getJson(url: string, init: RequestInit): Promise<{ body: unknown; age: string | null }> {
  const res = await fetch(url, init);
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new WorldApiError(res.status, body);
  return { body, age: res.headers.get("age") };
}

/**
 * Live first unless the mode is mock; a missing route (routeMissing: not in this build) turns the page to mock
 * for good. Other failures throw (the caller keeps its last answer), an API 404 included.
 */
async function liveOrMock<T>(live: () => Promise<{ body: unknown; age: string | null }>, valid: (v: unknown) => v is T, mock: () => T): Promise<WorldApiResult<T>> {
  if (currentMode() !== "mock") {
    try {
      const r = await live();
      if (!valid(r.body)) throw new Error("bad body");
      if (!mode) mode = "live";
      return { data: r.body, source: "live", age: r.age };
    } catch (err) {
      if (!routeMissing(err) || currentMode() === "live" || !autoMockAllowed()) throw err;
      mode = "mock";
    }
  }
  return { data: mock(), source: "mock", age: null };
}

const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function isClientConfig(v: unknown): v is ClientConfigDto {
  return obj(v) && obj(v.features) && typeof v.features.hex === "boolean" && typeof v.protocolV === "number";
}

/**
 * GET /api/client-config (WP-7, public, s-maxage 60): the client flags (HW §15). `features.hex` turns the lobby's
 * hex world on (hexFeatureOn). The mock (the route is not in this build, or `?world=mock`) has it on.
 */
export function fetchClientConfig(): Promise<WorldApiResult<ClientConfigDto>> {
  return liveOrMock(() => getJson("/api/client-config", { credentials: "omit" }), isClientConfig, mockClientConfig);
}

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

/**
 * GET /api/world/servers/me — the caller's selection, pins and people per server. Registered accounts only
 * (WP-7: `registeredOnly`, a guest gets 403): a guest's or a signed-out viewer's answer is built from the
 * server list instead (world-map.ts publicServersMe), so the mock never reaches live mode.
 */
export function fetchServersMe(): Promise<WorldApiResult<WorldServersMeDto>> {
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

/**
 * POST /api/world/server {serverId} — lobby only (HW §12.5), registered accounts only (WP-7 answers 403 to a
 * guest): a guest's or a signed-out viewer's server is a page-local choice (world-context), sent with the join.
 */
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
    const body = (await res.json().catch(() => null)) as { error?: unknown; serverId?: unknown } | null;
    if (routeMissing(new WorldApiError(res.status, body)) && currentMode() !== "live" && autoMockAllowed()) {
      mode = "mock";
      mockSelected = serverId;
      return { ok: true };
    }
    if (res.ok) return { ok: true };
    const b = body;
    const e = b?.error;
    const code: ServerPickErrorCode | "unknown" = e === "in_raid" || e === "server_full" || e === "party_elsewhere" ? e : "unknown";
    return { ok: false, error: code, ...(typeof b?.serverId === "string" ? { serverId: b.serverId } : {}) };
  } catch {
    return { ok: false, error: "unknown" };
  }
}

/**
 * POST /api/party/tile {tile: "q,r" | "auto"} — the party leader's pick for the party's drops (WP-7, HW §8.3,
 * §12.2): the members' PLAY reads `Leader: <tile>`. Best effort: before WP-7 the action does not exist (an
 * error answer, ignored); the leader's own join still sends its tile.
 */
export async function setPartyTile(tile: string | null): Promise<boolean> {
  if (currentMode() === "mock") return true;
  try {
    const res = await fetch("/api/party/tile", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tile: tile ?? "auto" }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function isMaintenance(v: unknown): v is MaintenanceDto {
  return obj(v) && (v.phase === "none" || v.phase === "announced" || v.phase === "closing" || v.phase === "deploying") && typeof v.serverTime === "number";
}

/** No window (the route is not in this build yet, or the mock). */
const NO_MAINTENANCE = (now: number): MaintenanceDto => ({ phase: "none", serverTime: now });

/**
 * GET /api/maintenance (WP-17, public, s-maxage 15): the release window (HW §15). The raid shows
 * `Maintenance in … — leave through T1` from `closing`. A 404 (WP-17's route not merged) or a failure reads
 * as no window; this route never switches the page to the mock.
 */
export async function fetchMaintenance(now: number): Promise<MaintenanceDto> {
  if (currentMode() === "mock") return NO_MAINTENANCE(now);
  try {
    const r = await getJson("/api/maintenance", { credentials: "omit" });
    return isMaintenance(r.body) ? r.body : NO_MAINTENANCE(now);
  } catch {
    return NO_MAINTENANCE(now);
  }
}
