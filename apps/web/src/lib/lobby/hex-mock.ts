/**
 * Mock answers of the world API (WP-7 is not merged yet; HW §12.1, §12.5). hex-api.ts serves these when
 * the live routes are absent (404) or `?world=mock` is in the page URL, so the lobby world map, the server
 * picker and PLAY · Auto run end to end today. Deterministic in (server, tile, cycle): a poll every few
 * seconds shows the same world, the timers run on the real tile schedule (shared schedule.ts) and the
 * open level is a real level of the layout (shared open-level.ts). Nothing here reaches a server.
 */
import {
  EVAC,
  RES_EVENTS,
  TILE,
  hexLayout,
  openTiles,
  tileCycleNow,
  tileCycleOf,
  type OpenLevel,
  type ResEventKind,
} from "@extract/shared";
import {
  CLIENT_PROTOCOL_V,
  worldServerName,
  type ClientConfigDto,
  type HexEntryState,
  type HexLoad,
  type WorldHexDto,
  type WorldHexEventDto,
  type WorldHexMeDto,
  type WorldHexTileDto,
  type WorldServerDto,
  type WorldServersMeDto,
} from "./hex-dto";

/** The mock servers: one busy, one quiet, one starting. */
const MOCK_SERVERS: ReadonlyArray<{ id: string; region: string; fill: number; status: WorldServerDto["status"]; level: OpenLevel }> = [
  { id: "eu1", region: "Europe", fill: 0.82, status: "open", level: 2 },
  { id: "eu2", region: "Europe", fill: 0.24, status: "open", level: 1 },
  { id: "us1", region: "North America", fill: 0, status: "starting", level: 0 },
];
const CAPACITY = 500;

/** FNV-1a of a string → [0, 1). */
function rand(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 0x1_0000_0000;
}

const MIN = 60_000;

/** T1 lobby entry: closing within 5 min of its close (WP-7 entryState). */
function entryOf(lobbyCloseAt: number, open: boolean, now: number): HexEntryState {
  if (!open || now >= lobbyCloseAt) return "closed";
  return lobbyCloseAt - now <= 5 * MIN ? "closing" : "open";
}

/** One event of a deep tile in its cycle, or none (≈ half the deep tiles carry one). */
function mockEvent(server: string, key: string, tier: number, startsAt: number, wipeAt: number, now: number): WorldHexEventDto | null {
  const kinds = (Object.keys(RES_EVENTS.KINDS) as ResEventKind[]).filter((k) => (RES_EVENTS.KINDS[k].tiers as readonly number[]).includes(tier));
  const roll = rand(`${server}|${key}|${startsAt}|ev`);
  if (kinds.length === 0 || roll < 0.45) return null;
  const kind = kinds[Math.floor(rand(`${server}|${key}|${startsAt}|kind`) * kinds.length)]!;
  const def = RES_EVENTS.KINDS[kind];
  const evStart = Math.min(startsAt + def.startMs, wipeAt - MIN);
  const evEnd = Math.min(startsAt + def.endMs, wipeAt);
  const state = now < evStart ? "planned" : now < evEnd ? "active" : "done";
  const out: WorldHexEventDto = { kind, state, startsAt: evStart, endsAt: evEnd };
  if (state === "active") out.left = Math.max(1, Math.min(5, Math.ceil(5 * (1 - (now - evStart) / Math.max(1, evEnd - evStart))))) as WorldHexEventDto["left"];
  return out;
}

/** GET /api/world/servers (mock). */
/** GET /api/client-config of the preview: the hex world on (the mock exists to show it). */
export function mockClientConfig(): ClientConfigDto {
  return { features: { hex: true, chat: false, territory: false, events: [] }, rulesVersion: "mock", protocolV: CLIENT_PROTOCOL_V };
}

export function mockServers(): WorldServerDto[] {
  return MOCK_SERVERS.map((s) => ({
    id: s.id,
    name: worldServerName(s.id),
    region: s.region,
    players: Math.round(s.fill * CAPACITY),
    capacity: CAPACITY,
    status: s.status,
  }));
}

/** GET /api/world/servers/me (mock): a guild on EU-1. Signed out: nothing selected. */
export function mockServersMe(signedIn: boolean): WorldServersMeDto {
  if (!signedIn) return { selected: null, recommended: "eu1", guildmates: {}, friends: {} };
  return { selected: "eu1", home: "eu1", recommended: "eu1", guildmates: { eu1: 7, eu2: 1 }, friends: { eu1: 2 } };
}

/** GET /api/world/hex?server= (mock) at server time `now`; null for an unknown server. */
export function mockWorldHex(serverId: string, now: number): WorldHexDto | null {
  const s = MOCK_SERVERS.find((x) => x.id === serverId);
  if (!s) return null;
  const layout = hexLayout(TILE.LAYOUT_ID);
  const open = new Set(openTiles(s.level, now, layout));
  let players = 0;
  const tiles: WorldHexTileDto[] = layout.tiles.map((t) => {
    const cyc = tileCycleNow(t.phase, now);
    const isOpen = open.has(t.key) && s.status !== "starting";
    const r = rand(`${s.id}|${t.key}|${cyc.cycle}`);
    // Busier near the lobby and on a fuller server; a sealed tile is empty.
    const load = (isOpen ? Math.max(0, Math.min(4, Math.floor(r * 3 + s.fill * 2.2 - (t.tier - 1) * 0.4))) : 0) as HexLoad;
    players += load * (t.tier === 1 ? 5 : 4);
    const dto: WorldHexTileDto = {
      k: t.key,
      open: isOpen,
      closesAfterWipe: false,
      reopenEmpty: isOpen && rand(`${t.key}|crash|${cyc.cycle}`) < 0.04,
      cyc: cyc.cycle,
      wipeAt: cyc.wipeAt,
      entry: t.tier === 1 ? entryOf(cyc.lobbyCloseAt, isOpen, now) : null,
      load,
      full: load === 4 && r > 0.9,
      events: [],
    };
    if (t.tier === 2 && isOpen) dto.evac = { left: Math.floor(rand(`${t.key}|evac|${cyc.cycle}`) * (EVAC.PAID_PER_CYCLE + 1)), max: EVAC.PAID_PER_CYCLE };
    if (t.tier >= 2 && isOpen) {
      const ev = mockEvent(s.id, t.key, t.tier, cyc.startsAt, cyc.wipeAt, now);
      if (ev) dto.events.push(ev);
      const boss = t.tier === 2 ? "warden" : t.tier === 3 ? "foreman" : "commander";
      if (rand(`${t.key}|boss|${cyc.cycle}`) < 0.6) dto.boss = { kind: boss, state: now - cyc.startsAt > 30 * MIN && r > 0.5 ? "dead" : "alive" };
    }
    return dto;
  });
  return {
    serverId: s.id,
    layoutId: layout.id,
    protocolV: CLIENT_PROTOCOL_V,
    serverTime: now,
    level: s.level,
    players: Math.max(players, Math.round(s.fill * CAPACITY)),
    capacity: CAPACITY,
    tiles,
  };
}

/**
 * GET /api/world/hex/me (mock): a party of three spread over two tiles and guildmates on a few tiles of
 * the selected server; `here` only when `inRaid` (the rejoin banner's case). Signed out: empty.
 */
export function mockHexMe(signedIn: boolean, now: number, opts: { inRaid?: string | null } = {}): WorldHexMeDto {
  if (!signedIn) return { party: [], guild: {} };
  const layout = hexLayout(TILE.LAYOUT_ID);
  const out: WorldHexMeDto = {
    party: [
      { nick: "Kestrel", k: "1,-1" },
      { nick: "Ozzy", k: "2,-1" },
    ],
    guild: { "1,0": 3, "1,-1": 2, "2,-1": 1, "3,-2": 1 },
  };
  if (opts.inRaid) {
    const t = layout.byKey.get(opts.inRaid);
    if (t) out.here = { k: t.key, wipeAt: tileCycleOf(t.phase, tileCycleNow(t.phase, now).cycle).wipeAt, state: "active" };
  }
  return out;
}
