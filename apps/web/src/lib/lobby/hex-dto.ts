/**
 * World map / server picker / hop contracts the client reads (docs/HEX_WORLD.md §7.2, §7.6, §12.1, §12.5).
 *
 * WP-9 is built on mocks while WP-7 (world DTOs, servers, assignment) and WP-8 (gate / hop protocol) are
 * not merged. This file is the ONE place their shapes live on the client: a field-for-field copy of
 * `packages/shared/src/world-api.ts` of branch `wp-7-tile-rooms` and of the HW §7.2 / §7.6 protocol, plus the
 * loose readers of fields other branches add: the join answer's `hex` (WP-7 WorldJoinHex), `PartyDto.tile`
 * (WP-7), `MeWorldDto.firstRaidDue` (WP-9, lib/world/me.ts), the gate channel fields (proposal to WP-8) and
 * WP-17's GET /api/maintenance.
 * When WP-7 / WP-8 land, replace the bodies below with re-exports from `@extract/shared`
 * (`WorldHexDto`, `WorldServerDto`, `PROTOCOL_V`, `C2S.GATE`, `CLOSE_CODES.TRANSIT`, …) and nothing else
 * in the client changes. Pure types and constants, no React.
 */
import type { OpenLevel } from "@extract/shared";

// ---------------------------------------------------------------- versions

/**
 * Protocol of this client build (WP-7 `PROTOCOL_V` in shared protocol.ts). A world map DTO or a join
 * answer with another number means the shell is stale: PLAY reads `Update required` (HW §12.2, §15).
 * TODO(WP-7 merge): `export { PROTOCOL_V as CLIENT_PROTOCOL_V } from "@extract/shared"`.
 */
export const CLIENT_PROTOCOL_V = 2;

// ---------------------------------------------------------------- W → client: world map (HW §12.1)

export type HexLoad = 0 | 1 | 2 | 3 | 4;
export type HexEventState = "planned" | "active" | "done";
export type HexEntryState = "open" | "closing" | "closed";

export interface WorldHexEventDto {
  kind: string;
  state: HexEventState;
  startsAt: number;
  endsAt: number;
  /** Cap left in buckets: ceil(5 × (cap − minted) / cap). */
  left?: 0 | 1 | 2 | 3 | 4 | 5;
}

/** One tile of the world map DTO (HW §12.1). Times are server ms. */
export interface WorldHexTileDto {
  k: string;
  open: boolean;
  closesAfterWipe: boolean;
  reopenEmpty: boolean;
  cyc: number;
  wipeAt: number;
  /** T1 only: lobby entry state. */
  entry: HexEntryState | null;
  load: HexLoad;
  full: boolean;
  /** T2: paid extracts left this cycle. */
  evac?: { left: number; max: number };
  events: WorldHexEventDto[];
  boss?: { kind: string; state: "alive" | "dead" };
}

/** GET /api/world/hex?server= (public, s-maxage 5). */
export interface WorldHexDto {
  serverId: string;
  layoutId: string;
  protocolV: number;
  serverTime: number;
  level: OpenLevel;
  players: number;
  capacity: number;
  tiles: WorldHexTileDto[];
}

/** GET /api/world/hex/me (no-store, only while the map is open). */
export interface WorldHexMeDto {
  here?: { k: string; wipeAt: number; state: "active" };
  party: Array<{ nick: string; k: string | null }>;
  guild: Record<string, number>;
}

// ---------------------------------------------------------------- servers (HW §12.5)

export type WorldServerStatus = "open" | "full" | "starting" | "draining" | "maintenance";

/** GET /api/world/servers (public, s-maxage 10). */
export interface WorldServerDto {
  id: string;
  name: string;
  region: string;
  players: number;
  capacity: number;
  status: WorldServerStatus;
}

/** GET /api/world/servers/me. */
export interface WorldServersMeDto {
  selected: string | null;
  pinned?: { serverId: string; reason: "in_raid" | "party" };
  home?: string;
  /** The server the picker highlights (HW §5.3). */
  recommended: string | null;
  guildmates: Record<string, number>;
  friends: Record<string, number>;
}

/** GET /api/party/where (in the raid, while the world map is open). */
export interface PartyWhereDto {
  members: Array<{ nick: string; k: string | null }>;
}

/** GET /api/client-config (public, s-maxage 60; WP-7 app/api/client-config). */
export interface ClientConfigDto {
  features: { hex: boolean; chat: boolean; territory: boolean; events: string[] };
  rulesVersion: string;
  protocolV: number;
}

/**
 * The hex world is this lobby's world (HW §15: the hex world, gates and the world map ship under client-config
 * flags; WP-7 `features.hex` = economy_params `world_hex`). Off — or not answered yet — the lobby keeps the
 * Steppe card and PLAY: no World panel, no server / tile choice, no hex join fields.
 */
export function hexFeatureOn(cfg: Pick<ClientConfigDto, "features"> | null | undefined): boolean {
  return cfg?.features?.hex === true;
}

/** POST /api/world/server error codes (HW §5.3; serverPickErrorLabel builds the text). */
export type ServerPickErrorCode = "in_raid" | "server_full" | "party_elsewhere";

// ---------------------------------------------------------------- tile plates (WP-7 world-api.ts)

/** HW §5.5: a tile reopened empty after its host crashed. */
export const TILE_RESTARTED_LABEL = "Restarted · looted";
/** HW §4.2: a tile sealed at its next wipe, and a sealed tile. */
export const TILE_CLOSES_LABEL = "Closes after this wipe";
export const TILE_SEALED_LABEL = "Sealed";

/** The plate of a world map tile (HW §4.2, §5.5): sealed, closing at the wipe, restarted empty; null = none. */
export function hexTilePlate(t: Pick<WorldHexTileDto, "open" | "closesAfterWipe" | "reopenEmpty">): string | null {
  if (!t.open) return TILE_SEALED_LABEL;
  if (t.reopenEmpty) return TILE_RESTARTED_LABEL;
  if (t.closesAfterWipe) return TILE_CLOSES_LABEL;
  return null;
}

/** The first world server (WP-7's `world_servers` row `eu1`): the raid's World tab falls back to it. */
export const DEFAULT_SERVER_ID = "eu1";

/** The world server of a hex join ticket (WP-7 appends `worldId` at its tail), null on a Steppe ticket. */
export function ticketWorldId(ticket: unknown): string | null {
  const w = (ticket as { worldId?: unknown } | null)?.worldId;
  return typeof w === "string" && /^[a-z0-9]{1,16}$/.test(w) ? w : null;
}

// ---------------------------------------------------------------- join answer (WP-7 WorldJoinResponse.hex)

/**
 * `WorldJoinResponse.hex` of WP-7 (shared types.ts `WorldJoinHex`): the room's server, tile, map, its hash,
 * the protocol and the host path. The JoinTicket itself carries only worldId / tileKey / protoV, so the
 * battle session reads the map and the host from here (a join, a rejoin, the reconnect's rejoin).
 * TODO(WP-7 merge): `export type { WorldJoinHex as JoinHexDto } from "@extract/shared"`.
 */
export interface JoinHexDto {
  worldId: string;
  tileKey: string;
  mapId: string;
  mapHash: string;
  protocolV: number;
  /**
   * "/h1": the client connects to `${gameServerUrl}${hostPath}` ("" = the bare URL). Kept as the server sent
   * it: lib/colyseus.ts hostUrl checks it against HOST_PATH_RE and refuses a bad one (never the bare URL).
   */
  hostPath: string;
  tileCycle: number;
}

/**
 * A host path of a world server's host (HW §5.4): one plain segment, `/h1` … `/h4`, `/h2b` for a green host
 * (WP-7 report-schemas `^(\/h\d{1,2}b?)?$` is a subset). The one check: lib/colyseus.ts hostUrl.
 */
export const HOST_PATH_RE = /^\/[a-z0-9]{1,8}$/;

/** `body.hex` of a join / rejoin answer, validated; null on a Steppe answer or anything malformed. */
export function joinHexOf(body: unknown): JoinHexDto | null {
  const h = (body as { hex?: unknown } | null)?.hex as Partial<Record<keyof JoinHexDto, unknown>> | undefined;
  if (!h || typeof h !== "object") return null;
  const s = (v: unknown) => typeof v === "string";
  if (!s(h.worldId) || !s(h.tileKey) || !s(h.mapId) || !s(h.mapHash) || typeof h.protocolV !== "number") return null;
  // Not filtered here: a path hostUrl refuses fails the join instead of reaching the wrong host.
  const hostPath = typeof h.hostPath === "string" ? h.hostPath.slice(0, 64) : "";
  return {
    worldId: h.worldId as string,
    tileKey: h.tileKey as string,
    mapId: h.mapId as string,
    mapHash: h.mapHash as string,
    protocolV: h.protocolV,
    hostPath,
    tileCycle: typeof h.tileCycle === "number" ? h.tileCycle : 0,
  };
}

// ---------------------------------------------------------------- party (WP-7 PartyDto.tile)

/**
 * The leader's T1 pick for the party's drops (WP-7 `PartyDto.tile`: "q,r", null = Auto); undefined when the
 * party answer has no such field (before WP-7). Read loosely: lib/social/types.ts gets the field with WP-7.
 */
export function partyLeaderTile(party: unknown): string | null | undefined {
  if (!party || typeof party !== "object" || !("tile" in party)) return undefined;
  const t = (party as { tile?: unknown }).tile;
  if (t === null || t === "auto") return null;
  return typeof t === "string" && /^-?\d{1,2},-?\d{1,2}$/.test(t) ? t : undefined;
}

// ---------------------------------------------------------------- newcomer flag (GET /api/me/world)

/**
 * `MeWorldDto.firstRaidDue` (added by WP-9 in lib/world/me.ts, the server's own ftueDueSql: no extraction
 * on the first-raid chain yet). The server's Auto puts such a player on the first-raid tile whatever the
 * body says (WP-7 pickLobbyTile), so the lobby offers no tile choice until it is false (HW §8.5, §12.2).
 * undefined = an answer without the field (an older web).
 */
export function firstRaidDueOf(me: unknown): boolean | undefined {
  const v = (me as { firstRaidDue?: unknown } | null)?.firstRaidDue;
  return typeof v === "boolean" ? v : undefined;
}

// ---------------------------------------------------------------- maintenance (WP-17 GET /api/maintenance)

export type MaintenancePhase = "none" | "announced" | "closing" | "deploying";

/**
 * GET /api/maintenance (WP-17, branch wp-17-maintenance-web: `maintenanceDto`): the window of a breaking
 * release (HW §15). From `closing` on every raider reads `Maintenance in 45:00 — leave through T1`
 * (maintenanceLabel, counted to `at`).
 */
export interface MaintenanceDto {
  phase: MaintenancePhase;
  at?: number;
  bannerFrom?: number;
  lobbyCloseAt?: number;
  serverTime: number;
}

/** The in-raid maintenance countdown target: `at` while the phase is closing / deploying, else null. */
export function maintenanceRaidTarget(d: MaintenanceDto | null): number | null {
  if (!d || (d.phase !== "closing" && d.phase !== "deploying") || typeof d.at !== "number") return null;
  return d.at;
}

/** Display name of a world server id: "eu1" → "EU-1" (WP-7 worldServerName). */
export function worldServerName(id: string): string {
  const m = /^([a-z]+)(\d+)$/.exec(id);
  return m ? `${m[1]!.toUpperCase()}-${m[2]}` : id.toUpperCase();
}

// ---------------------------------------------------------------- gate / hop protocol (WP-8, HW §7.2, §7.6)

/**
 * Message types and the close code of the hop protocol (WP-8: `C2S.GATE`, `C2S.READY`, `S2C.TRANSIT`,
 * `CLOSE_CODES.TRANSIT`). TODO(WP-8 merge): take them from `@extract/shared` protocol.ts.
 */
export const HOP_PROTOCOL = {
  /** C2S: start the gate channel `{slot, mapHash}` (mapHash of the destination, computed by the client). */
  GATE: "gate",
  /** C2S: the first frame in the new room is drawn (the arrival shield counts from here). */
  READY: "ready",
  /** S2C: the hop is committed — `{ticket, roomId, hostPath, tileKey, mapId, mapHash}`. */
  TRANSIT: "transit",
  /** Close code of the old room after TRANSIT (not connection_lost, not an outcome). */
  CLOSE_TRANSIT: 4106,
} as const;

/** S2C.TRANSIT body (HW §7.6 step 6). */
export interface TransitMsg {
  ticket: unknown;
  roomId: string;
  hostPath: string;
  tileKey: string;
  mapId: string;
  mapHash: string;
}

/**
 * A well-formed S2C.TRANSIT. `hostPath` must be a string ("" = the bare URL of a one-host server): a message
 * without one is dropped (the room's CLOSE_TRANSIT then reads as a lost connection and the rejoin by hop state
 * lands in B) instead of quietly sending the hop to the bare game-server URL (lib/colyseus.ts hostUrl).
 */
export function isTransitMsg(v: unknown): v is TransitMsg {
  const m = v as Partial<TransitMsg> | null;
  return (
    !!m &&
    typeof m === "object" &&
    typeof m.roomId === "string" &&
    typeof m.mapId === "string" &&
    typeof m.tileKey === "string" &&
    typeof m.hostPath === "string" &&
    "ticket" in m
  );
}

/**
 * Room A closed (HW §7.6 steps 6–7): a committed TRANSIT followed by its close code CLOSE_TRANSIT is the hop;
 * any other close is a drop (the reconnect path, whose rejoin by hop state lands in B) — and a TRANSIT that never
 * got its close code is void: the caller clears it and the `Crossing…` card, which would otherwise cover the
 * game after the reconnect for good.
 */
export function leaveAfterTransit(code: number | undefined, transit: TransitMsg | null): "hop" | "drop" {
  return code === HOP_PROTOCOL.CLOSE_TRANSIT && transit !== null ? "hop" : "drop";
}

/** Gate refusal event `ev {t:"gate", slot, deny, have?, need?, waitMs?}` (HW §7.2). */
export interface GateDenyEvent {
  t: "gate";
  slot: number;
  deny: string;
  have?: number;
  need?: number;
  waitMs?: number;
}

/**
 * Hex fields of the room state the client reads (WP-7 `BattleState.tile`, `siteKind`, `evacLeft`; WP-8
 * `BattleState.gates`, `SelfState.gateFlags / gateReadyAt / shieldUntil`). Read loosely: until WP-7/WP-8
 * merge the schema does not have them and every reader falls back to "not a hex room".
 */
export interface HexStateFields {
  tile: string;
  gates: string;
  siteKind: string;
  /** T2: paid extracts left this tile cycle (WP-7 uint8); −1 while the schema has no such field. */
  evacLeft: number;
}
export interface HexSelfFields {
  gateFlags: number;
  gateReadyAt: number;
  /** Arrival shield (HW §7.1) on the room clock, like gateReadyAt: hidden and safe while clockMs < it; 0 = none. */
  shieldUntil: number;
  /**
   * Room clock the running gate channel started at, 0 = none (proposal to WP-8, plan §5 p. 211: the ring
   * "как у эвакуации" reads it like extractStartedAt). Until the field exists the ring is predicted locally.
   */
  gateChannelAt: number;
  /** The slot of that channel (−1 = none). */
  gateChannelSlot: number;
}

/** The hex fields of a BattleState (empty strings / zeros when absent). */
export function hexStateOf(state: unknown): HexStateFields {
  const s = (state ?? {}) as Partial<Record<keyof HexStateFields, unknown>>;
  return {
    tile: typeof s.tile === "string" ? s.tile : "",
    gates: typeof s.gates === "string" ? s.gates : "",
    siteKind: typeof s.siteKind === "string" ? s.siteKind : "",
    evacLeft: typeof s.evacLeft === "number" && Number.isFinite(s.evacLeft) ? s.evacLeft : -1,
  };
}

/** The personal gate fields of a SelfState (zeros when absent). */
export function hexSelfOf(self: unknown): HexSelfFields {
  const s = (self ?? {}) as Partial<Record<keyof HexSelfFields, unknown>>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const slot = typeof s.gateChannelSlot === "number" && Number.isInteger(s.gateChannelSlot) ? s.gateChannelSlot : -1;
  return { gateFlags: n(s.gateFlags), gateReadyAt: n(s.gateReadyAt), shieldUntil: n(s.shieldUntil), gateChannelAt: n(s.gateChannelAt), gateChannelSlot: slot };
}
