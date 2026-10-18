/**
 * Hex world API contracts (WP-7; docs/HEX_WORLD.md §5.4, §7.4, §8.3, §12.1, §12.5, §14): what W (the web)
 * and a host (a game-server process holding some tiles of one world server) say to each other, and the
 * world map / server picker DTOs the client reads. Pure: types, the seat rule both sides apply and the
 * small parsers the host uses on W's answers. Numbers come from world-rules.ts (SEAT, SERVER, EVAC).
 *
 * Host ↔ W (HMAC, like every game server → web call):
 *   every SERVER.ASSIGNMENT_POLL_MS  GET  /api/world/assignment?host=&world=&digest=&feedAfter=  → WorldAssignment
 *   every SERVER.HEARTBEAT_MS        POST /api/world/heartbeat                                  ← HostHeartbeat
 *   a room opens                     POST /api/raids/open   (ShardOpenRequest with `tile`)
 *   a paid T2 extract starts         POST /api/world/evac   (EvacUseRequest → EvacUseResponse)
 * The assignment contract is complete here: `plans` (WP-10, WorldEventPlan), `feed` (WP-14) and `hops` (WP-8, hop.ts
 * AssignedHop) — the open hops into the host's rooms.
 */
import { SEAT, sideSeatCap, tileSeatCap, type OpenLevel, type SiteKind, type TileTier } from "./world-rules.js";
import type { AssignedHop } from "./hop.js";
import type { WorldEventPlan } from "./resource-events.js";

// ---------------------------------------------------------------- W → host: assignment

/** One cycle of one assigned tile, as W decided it. */
export interface AssignedCycle {
  cycle: number;
  /**
   * W's verdict for this cycle: the tile is open by the server's level at the cycle's prewarm (HW §4.2),
   * this host runs it (world_tiles.host_id, or next_host_id from the wipe on), and no maintenance
   * window is closing the world (HW §15). A cycle that is not `open` gets no room.
   */
  open: boolean;
  /** Rooms already registered for this (world, tile, cycle): the next open of the cycle is `reopen = rows`, empty when > 0. */
  rows: number;
  /** Yard set of the cycle (SITE_KINDS name; the plan's site, planSiteKind — "idle" without a resource event). */
  siteKind: SiteKind;
}

/** A tile this host runs (or takes over at its next wipe). */
export interface AssignedTile {
  key: string;
  mapId: string;
  tier: TileTier;
  /** The running cycle and the next one (prewarm happens PREWARM_MS before it). */
  cycles: AssignedCycle[];
}

/** Live state of a neighbour tile behind a gate (HW §7.2; WP-8 turns it into BattleState.gates). */
export interface NeighbourState {
  key: string;
  /** The room of the running cycle exists and its heartbeat is fresh (SERVER.OFFLINE_AFTER_MS). */
  alive: boolean;
  sealed: boolean;
  cycle: number;
  wipeAt: number;
  /** Seats held (heartbeat seat holders + live claims) and the tile's capacity (tileSeatCap). */
  held: number;
  cap: number;
  /**
   * Seats held per side (HW §9.4; heartbeat by_side + live claims) for the guild and party sides only (`u:` solo keys
   * omitted): room A refuses a channel locally once the raider's side is at sideSeatCap (`guild_limit`). W decides.
   */
  sides?: Record<string, number>;
  protocolV: number;
  matchId: string | null;
  hostPath: string | null;
}

/** A feed line for the raid ticker (WP-14 `feedSince`; the same shape as its FeedLineDto). */
export interface AssignmentFeedLine {
  rev: number;
  id: number;
  kind: string;
  text: string;
  at: number;
  guildId: string | null;
  tag: string | null;
}

/** Maintenance phase of the world (HW §15, plan §5 p. 115): `closing` — no tile opens after its wipe. */
export type WorldMaintenancePhase = "none" | "announced" | "closing" | "deploying";

/** GET /api/world/assignment answer. */
export interface WorldAssignment {
  worldId: string;
  layoutId: string;
  /** W's world meta digest; a host with another one refuses to open rooms (`layout_mismatch`). */
  worldDigest: string;
  protocolV: number;
  serverTime: number;
  level: OpenLevel;
  maintenance: WorldMaintenancePhase;
  tiles: AssignedTile[];
  neighbours: NeighbourState[];
  /** WP-8: open hops into this host's rooms (a reserve wakes B; a committed hop older than HOP.ARRIVE_GRACE_MS B claims itself). */
  hops: AssignedHop[];
  /**
   * WP-10 (HW §9.2): event plans of this host's tiles for the running and the next cycle — `planned` ones to run,
   * `void` ones to cancel (their ticker lines too).
   */
  plans: WorldEventPlan[];
  /** WP-14: new lines of the world feed above the host's cursor. */
  feed: { lines: AssignmentFeedLine[]; cursor: number };
  /**
   * WP-10 (HW §9.4 «Вышел из гильдии посреди сессии — до конца сессии одиночка»): entry ids of active sessions in this
   * host's rooms whose player left the session's guild — the room makes each a solo side (`u:<userId>`, no guild) for
   * the rest of the session. Absent from an older web.
   */
  guildLeft?: string[];
}

// ---------------------------------------------------------------- host → W: heartbeat

/** One room in a heartbeat (HW §5.4: upserted into the unlogged room_heartbeats). */
export interface RoomHeartbeat {
  matchId: string;
  tileKey: string;
  tileCycle: number;
  /** Humans holding a seat (connected and gave input within SEAT.INPUT_HOLD_MS, or a body without a client < SEAT.IDLE_SEAT_MS). */
  seatHolders: number;
  /** Living humans on the map (connected or not). */
  humans: number;
  /** Bodies without a client. */
  bodies: number;
  /** Runtime indices still free (NPC_TILE.RUNTIMES − headroom − used, free-list counted). */
  runtimesLeft: number;
  /** Tick time p99 of the last heartbeat period, ms. */
  stepP99: number;
  /** Seat holders by side (EntryResponse.side). */
  bySide: Record<string, number>;
  /** Active sessions (SERVER.ACTIVE): the active_fill metric. */
  active: number;
  asleep: boolean;
  /** Paid extracts left (T2). */
  evacLeft: number;
}

/** POST /api/world/heartbeat body. */
export interface HostHeartbeat {
  serverId: string;
  instanceId: string;
  worldId: string;
  at: number;
  rooms: RoomHeartbeat[];
}

// ---------------------------------------------------------------- host → W: paid T2 extract

/**
 * POST /api/world/evac: an evac flare is burnt at the start of the paid channel (HW §8.1, §10.11).
 * `useId` names this one channel start (a UUID the host draws once): the host retries a lost answer with
 * the same id, and W counts it once (tile_evac_uses.use_id is unique).
 */
export interface EvacUseRequest {
  matchId: string;
  entryId: string;
  userId: string;
  useId: string;
}
export interface EvacUseResponse {
  status: "ok" | "used_up" | "unknown";
  /** Paid extracts left on the tile this cycle after this use. */
  left: number;
}

// ---------------------------------------------------------------- W → client: world map, servers

/** One tile of the world map DTO (HW §12.1). */
export interface WorldHexTileDto {
  k: string;
  open: boolean;
  closesAfterWipe: boolean;
  reopenEmpty: boolean;
  cyc: number;
  wipeAt: number;
  /** T1 only: lobby entry state. */
  entry: "open" | "closing" | "closed" | null;
  load: 0 | 1 | 2 | 3 | 4;
  full: boolean;
  evac?: { left: number; max: number };
  events: Array<{ kind: string; state: "planned" | "active" | "done"; startsAt: number; endsAt: number; left?: 0 | 1 | 2 | 3 | 4 | 5 }>;
  boss?: { kind: string; state: "alive" | "dead" };
}

/** GET /api/world/hex?server= (public). */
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

export type WorldServerStatus = "open" | "full" | "starting" | "draining" | "maintenance";

/** GET /api/world/servers (public). */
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
  /** The server the picker highlights (HW §5.3): home with room, else < NEW_AT_FILL with the most guildmates, then friends. */
  recommended: string | null;
  guildmates: Record<string, number>;
  friends: Record<string, number>;
}

// ---------------------------------------------------------------- crash and level labels (HW §4.2, §5.5)

/** HW §5.5: a tile reopened empty after its host crashed (WorldHexTileDto.reopenEmpty), on the world map. */
export const TILE_RESTARTED_LABEL = "Restarted · looted";
/** HW §5.5: to a player whose session a host crash voided (gear back in the stash, finds lost). */
export const SERVER_RESTARTED_LABEL = "Server restarted — your gear is back in your stash";
/** HW §4.2: the plate of a tile sealed at its next wipe, and of a sealed tile (its gates say the same). */
export const TILE_CLOSES_LABEL = "Closes after this wipe";
export const TILE_SEALED_LABEL = "Sealed";

/** The plate of a world map tile (HW §4.2, §5.5): sealed, closing at the wipe, restarted empty; null = none. */
export function hexTilePlate(t: Pick<WorldHexTileDto, "open" | "closesAfterWipe" | "reopenEmpty">): string | null {
  if (!t.open) return TILE_SEALED_LABEL;
  if (t.reopenEmpty) return TILE_RESTARTED_LABEL;
  if (t.closesAfterWipe) return TILE_CLOSES_LABEL;
  return null;
}

/** GET /api/world/levels?server= cache (public, s). */
export const WORLD_LEVELS_S_MAXAGE_S = 60;

/**
 * GET /api/world/levels?server= (public; HW §4.2: «каждая правка — строка публичного changelog на /season (время,
 * было → стало, причина)»): the server's open level now and its changes, newest first — the daily recalculation,
 * the rush raise and Vlad's overrides. No account ids.
 */
export interface WorldLevelLogDto {
  serverId: string;
  name: string;
  serverTime: number;
  level: OpenLevel;
  changes: Array<{ at: number; from: OpenLevel | null; to: OpenLevel; source: "init" | "daily" | "rush" | "override"; reason: string | null }>;
}

/** GET /api/party/where (in the raid, while the world map is open). */
export interface PartyWhereDto {
  members: Array<{ nick: string; k: string | null }>;
}

/** GET /api/client-config (public, s-maxage WORLD_MAP.CLIENT_CONFIG_S_MAXAGE_S). */
export interface ClientConfigDto {
  features: { hex: boolean; chat: boolean; territory: boolean; events: string[] };
  rulesVersion: string;
  protocolV: number;
}

// ---------------------------------------------------------------- the seat rule (HW §7.4)

/** Why W refuses a seat; null = granted. */
export type SeatRefusal = "tile_full" | "side_full";

/**
 * One seat decision on a tile (HW §7.4; W's `tileSeats` and the tests share it): `held` — seats held
 * (heartbeat seat holders + live claims), `sideHeld` — of them, the asking side's, `need` — seats
 * asked (1, or a party drop's members). Lobby entry on T1 stops at SEAT.CAP.T1_LOBBY, gate arrivals
 * at SEAT.CAP.T1_GATE; T2–T4 at SEAT.CAP[tier] + SEAT.RIVAL_EXTRA on an event tile for a side with
 * fewer than SEAT.RIVAL_EXTRA_BELOW people there. One side holds at most sideSeatCap(tier) on T2–T4
 * (its party holds count against it).
 */
export function seatRefusal(a: {
  tier: TileTier;
  via: "lobby" | "gate";
  held: number;
  sideHeld: number;
  need?: number;
  eventTile?: boolean;
}): SeatRefusal | null {
  const need = Math.max(1, Math.floor(a.need ?? 1));
  const held = Math.max(0, a.held);
  const sideHeld = Math.max(0, a.sideHeld);
  if (a.tier === 1) {
    const cap = a.via === "lobby" ? SEAT.CAP.T1_LOBBY : SEAT.CAP.T1_GATE;
    return held + need > cap ? "tile_full" : null;
  }
  const rival = !!a.eventTile && sideHeld < SEAT.RIVAL_EXTRA_BELOW;
  const cap = tileSeatCap(a.tier, rival);
  if (held + need > cap) return "tile_full";
  if (sideHeld + need > sideSeatCap(a.tier)) return "side_full";
  return null;
}

/** Side key of a session (HW §9.4): the guild id, else a party mate's guild, else "u:<userId>". */
export function sideKey(guildId: string | null | undefined, partyGuildId: string | null | undefined, userId: string): string {
  return guildId || partyGuildId || `u:${userId}`;
}

// ---------------------------------------------------------------- host ids (HW §5.4, plan §5 p. 113)

/**
 * A host id "<world>-h<N>[b]" (GAME_SERVER_ID of a compose host) and its path segment "/h<N>[b]": the
 * id ends with the path segment (deploy/scripts/check-hosts.mjs checks the same). null when the id
 * does not follow the contract (a dev host may run under any id).
 */
export function parseHostId(id: string): { worldId: string; index: number; green: boolean; path: string } | null {
  const m = /^([a-z0-9]{1,16})-h([1-9]\d?)(b?)$/.exec(id);
  if (!m) return null;
  return { worldId: m[1]!, index: Number(m[2]), green: m[3] === "b", path: `/h${m[2]}${m[3]}` };
}

/** Display name of a world server id: "eu1" → "EU-1". */
export function worldServerName(id: string): string {
  const m = /^([a-z]+)(\d+)$/.exec(id);
  return m ? `${m[1]!.toUpperCase()}-${m[2]}` : id.toUpperCase();
}
