/**
 * World map / server picker / hop contracts the client reads (docs/HEX_WORLD.md §7.2, §7.6, §12.1, §12.5).
 *
 * WP-9 is built on mocks while WP-7 (world DTOs, servers, assignment) and WP-8 (gate / hop protocol) are
 * not merged. This file is the ONE place their shapes live on the client: a field-for-field copy of
 * `packages/shared/src/world-api.ts` of branch `wp-7-tile-rooms` and of the HW §7.2 / §7.6 protocol.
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

/** GET /api/client-config (public). */
export interface ClientConfigDto {
  features: { hex: boolean; chat: boolean; territory: boolean; events: string[] };
  rulesVersion: string;
  protocolV: number;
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
  evacLeft: number;
}
export interface HexSelfFields {
  gateFlags: number;
  gateReadyAt: number;
  shieldUntil: number;
}

/** The hex fields of a BattleState (empty strings / zeros when absent). */
export function hexStateOf(state: unknown): HexStateFields {
  const s = (state ?? {}) as Partial<Record<keyof HexStateFields, unknown>>;
  return {
    tile: typeof s.tile === "string" ? s.tile : "",
    gates: typeof s.gates === "string" ? s.gates : "",
    siteKind: typeof s.siteKind === "string" ? s.siteKind : "",
    evacLeft: typeof s.evacLeft === "number" ? s.evacLeft : 0,
  };
}

/** The personal gate fields of a SelfState (zeros when absent). */
export function hexSelfOf(self: unknown): HexSelfFields {
  const s = (self ?? {}) as Partial<Record<keyof HexSelfFields, unknown>>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return { gateFlags: n(s.gateFlags), gateReadyAt: n(s.gateReadyAt), shieldUntil: n(s.shieldUntil) };
}
