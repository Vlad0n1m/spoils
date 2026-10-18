/**
 * World map / server picker / hop contracts the client reads (docs/HEX_WORLD.md §7.2, §7.6, §12.1, §12.5).
 *
 * WP-9 built the client on mocks while WP-7 (world DTOs, servers, assignment) and WP-8 (the gate and hop protocol)
 * were not merged; this file held field-for-field copies of their shapes. Since both are merged the shapes are
 * re-exported from `@extract/shared` (world-api.ts, hop.ts, protocol.ts, types.ts) and only the client's loose
 * readers stay here: the join answer's `hex`, `PartyDto.tile`, `MeWorldDto.firstRaidDue`, the room state's hex
 * fields, WP-17's GET /api/maintenance. Pure types and constants, no React.
 */
import {
  C2S,
  CLOSE_CODES,
  S2C,
  SITE_KINDS,
  type GateEvMsg,
  type TransitMsg as SharedTransitMsg,
  type WorldHexTileDto as SharedWorldHexTileDto,
} from "@extract/shared";

export {
  PROTOCOL_V as CLIENT_PROTOCOL_V,
  TILE_RESTARTED_LABEL,
  TILE_CLOSES_LABEL,
  TILE_SEALED_LABEL,
  hexTilePlate,
  worldServerName,
} from "@extract/shared";
export type {
  WorldHexDto,
  WorldHexTileDto,
  WorldHexMeDto,
  WorldServerStatus,
  WorldServerDto,
  WorldServersMeDto,
  PartyWhereDto,
  ClientConfigDto,
} from "@extract/shared";

// ---------------------------------------------------------------- W → client: world map (HW §12.1)

export type HexLoad = SharedWorldHexTileDto["load"];
export type WorldHexEventDto = SharedWorldHexTileDto["events"][number];
export type HexEventState = WorldHexEventDto["state"];
export type HexEntryState = NonNullable<SharedWorldHexTileDto["entry"]>;

/**
 * The hex world is this lobby's world (HW §15: the hex world, gates and the world map ship under client-config
 * flags; WP-7 `features.hex` = economy_params `world_hex`). Off — or not answered yet — the lobby keeps the
 * Steppe card and PLAY: no World panel, no server / tile choice, no hex join fields.
 */
export function hexFeatureOn(cfg: Pick<import("@extract/shared").ClientConfigDto, "features"> | null | undefined): boolean {
  return cfg?.features?.hex === true;
}

/** POST /api/world/server error codes (HW §5.3; serverPickErrorLabel builds the text). */
export type ServerPickErrorCode = "in_raid" | "server_full" | "party_elsewhere";

/** The first world server (WP-7's `world_servers` row `eu1`): the raid's World tab falls back to it. */
export const DEFAULT_SERVER_ID = "eu1";

/** The world server of a hex join ticket (WP-7 appends `worldId` at its tail), null on a Steppe ticket. */
export function ticketWorldId(ticket: unknown): string | null {
  const w = (ticket as { worldId?: unknown } | null)?.worldId;
  return typeof w === "string" && /^[a-z0-9]{1,16}$/.test(w) ? w : null;
}

// ---------------------------------------------------------------- join answer (WP-7 WorldJoinResponse.hex)

/**
 * `WorldJoinResponse.hex` (shared types.ts `WorldJoinHex`): the room's server, tile, map, its hash, the protocol
 * and the host path ("/h1": lib/colyseus.ts hostUrl checks it against HOST_PATH_RE and refuses a bad one, never
 * the bare URL). The JoinTicket carries only worldId / tileKey / protoV (and a transit ticket its hopId), so the
 * battle session reads the map and the host from here (a join, a rejoin, the reconnect's rejoin).
 */
export type { WorldJoinHex as JoinHexDto } from "@extract/shared";
type JoinHexDto = import("@extract/shared").WorldJoinHex;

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


// ---------------------------------------------------------------- gate / hop protocol (WP-8, HW §7.2, §7.6)

/** The hop protocol's messages and close code (shared protocol.ts: C2S.GATE, C2S.READY, S2C.TRANSIT, CLOSE_CODES.TRANSIT). */
export const HOP_PROTOCOL = {
  /** C2S: start the gate channel `{slot, mapHash}` (mapHash of the destination, computed by the client). */
  GATE: C2S.GATE,
  /** C2S: the first frame in the new room is drawn (the arrival shield counts from here). */
  READY: C2S.READY,
  /** S2C: the hop is committed — `{ticket, toMatch, roomId, hostPath, tileKey, mapId, mapHash}`. */
  TRANSIT: S2C.TRANSIT,
  /** Close code of the old room after TRANSIT (not connection_lost, not an outcome). */
  CLOSE_TRANSIT: CLOSE_CODES.TRANSIT,
} as const;

/** S2C.TRANSIT body (HW §7.6 step 6; shared hop.ts). */
export type TransitMsg = SharedTransitMsg;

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
    typeof m.toMatch === "string" &&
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

/** Gate refusal event `ev {t:"gate", slot, deny, have?, need?, waitMs?}` (HW §7.2; shared protocol.ts GateEvMsg). */
export type GateDenyEvent = GateEvMsg;

/**
 * Hex fields of the room state the client reads (WP-7 `BattleState.tile`, `siteKind`, `evacLeft`; WP-8
 * `BattleState.gates`, `SelfState.gateFlags / gateReadyAt / shieldUntil / gateChannelAt / gateChannelSlot`). Read
 * loosely: a Steppe room has none of them and every reader falls back to "not a hex room".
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
   * Room clock the running gate channel started at, 0 = none (WP-8 took the proposal of plan §5 p. 411: the ring
   * "как у эвакуации" reads it like extractStartedAt; before the server's echo arrives it is predicted locally).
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
    // BattleState.siteKind is the SITE_KINDS index (uint8); a string from an older copy reads as is.
    siteKind: typeof s.siteKind === "number" ? (s.siteKind > 0 ? (SITE_KINDS[s.siteKind] ?? "") : "") : typeof s.siteKind === "string" ? s.siteKind : "",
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
