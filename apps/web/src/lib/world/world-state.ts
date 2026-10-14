/**
 * Live state of a hex world server on the web (WP-7; HW §4, §5.4, §7.4, §12.1): the rows every world
 * endpoint reads — the server, its tiles and their hosts, the running room of each tile with its last
 * heartbeat, and the seats W promised (seat_claims). One place, so the assignment a host polls, the
 * world map the lobby polls and the seat checks agree.
 *
 * Bootstrap (`ensureWorld`): the first host poll of a server creates its world_servers row (status
 * `starting` until a room heartbeat arrives), its initial open level (L0, source 'init' — S1 starts on
 * L0/L1 by the online count, HW §4.2) and one world_tiles row per layout tile, spread over the server's
 * blue hosts by `defaultTileHosts`.
 */
import { sql } from "drizzle-orm";
import {
  OPEN_LEVEL,
  SERVER,
  TILE,
  hexLayout,
  parseHostId,
  tileCycleNow,
  tileOpenState,
  tileSeatCap,
  tilesAtLevel,
  worldServerName,
  type HexLayout,
  type OpenLevel,
  type OpenLevelSource,
  type TileTier,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { levelHistory, recordLevelChange } from "./open-level";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

export interface WorldServerRow {
  id: string;
  name: string;
  region: string;
  layoutId: string;
  status: "starting" | "open" | "draining" | "closed";
  hosts: number;
  sort: number;
  createdAt: number;
  openedAt: number | null;
  drainingSince: number | null;
}

const ms = (v: Date | string | null | undefined): number | null => (v ? new Date(v).getTime() : null);

function serverRow(r: Record<string, unknown>): WorldServerRow {
  return {
    id: String(r.id),
    name: String(r.name),
    region: String(r.region),
    layoutId: String(r.layout_id),
    status: r.status as WorldServerRow["status"],
    hosts: Number(r.hosts),
    sort: Number(r.sort),
    createdAt: ms(r.created_at as string) ?? 0,
    openedAt: ms(r.opened_at as string | null),
    drainingSince: ms(r.draining_since as string | null),
  };
}

export async function worldServers(db: Q): Promise<WorldServerRow[]> {
  const r = await db.execute<Record<string, unknown>>(sql`select * from world_servers order by sort, id`);
  return r.rows.map(serverRow);
}

export async function worldServer(db: Q, id: string): Promise<WorldServerRow | null> {
  const r = await db.execute<Record<string, unknown>>(sql`select * from world_servers where id = ${id}`);
  return r.rows[0] ? serverRow(r.rows[0]) : null;
}

/** Blue hosts of a new server: env WORLD_HOSTS_PER_SERVER (a local one-host world: 1), else SERVER.HOSTS. */
export function hostsPerServer(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const n = Number(env.WORLD_HOSTS_PER_SERVER);
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : SERVER.HOSTS;
}

/**
 * Default host of every tile (HW §5.4 "по ожидаемой нагрузке открытых тайлов"): tiles in the order the
 * open levels open them (L0 first, then what L1, L2, L3 add; inside a level by seat capacity, heaviest
 * first), each to the host with the smallest seat capacity so far (ties: the lower index). So every open
 * level is spread over all hosts, not only the whole world. One host (or a host id outside the
 * "<world>-h<N>" contract, a dev host): every tile on it.
 */
export function defaultTileHosts(layout: HexLayout, worldId: string, hosts: number, devHost?: string): Map<string, string> {
  const out = new Map<string, string>();
  if (devHost !== undefined || hosts <= 1) {
    const id = devHost ?? `${worldId}-h1`;
    for (const t of layout.tiles) out.set(t.key, id);
    return out;
  }
  const levelOf = new Map<string, number>();
  for (let l = OPEN_LEVEL.LEVELS.length - 1; l >= 0; l--) for (const k of tilesAtLevel(l as OpenLevel, layout)) levelOf.set(k, l);
  const order = [...layout.tiles].sort((a, b) =>
    (levelOf.get(a.key) ?? 9) - (levelOf.get(b.key) ?? 9) || tileSeatCap(b.tier) - tileSeatCap(a.tier) || a.key.localeCompare(b.key));
  const load = Array.from({ length: hosts }, () => 0);
  for (const t of order) {
    let best = 0;
    for (let i = 1; i < hosts; i++) if (load[i]! < load[best]!) best = i;
    load[best]! += tileSeatCap(t.tier);
    out.set(t.key, `${worldId}-h${best + 1}`);
  }
  return out;
}

/**
 * The server row, its initial level and its tile rows, created on the first poll of one of its hosts
 * (idempotent). `hostId` that does not follow "<world>-h<N>" makes a one-host world on that id.
 * A server whose row already exists without tiles — the one W's world minute opened (`starting`, its hosts
 * started by the operator) — is bootstrapped the same way on its first host poll: without world_tiles rows
 * no tile would be assigned to its hosts and it would never leave `starting`. The bootstrap runs once per
 * server under an advisory lock, so the first polls of its four hosts write one `init` row between them.
 */
export async function ensureWorld(db: Db, worldId: string, hostId: string, now: number): Promise<WorldServerRow> {
  const have = await worldServer(db, worldId);
  if (have && (await hasTiles(db, worldId))) return have;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`world-bootstrap:${worldId}`}))`);
    const parsed = parseHostId(hostId);
    const dev = !parsed || parsed.worldId !== worldId;
    if (!(await worldServer(tx, worldId))) {
      const sort = await tx.execute<{ n: number }>(sql`select count(*)::int as n from world_servers`);
      await tx.execute(sql`
        insert into world_servers (id, name, region, layout_id, status, hosts, sort)
        values (${worldId}, ${worldServerName(worldId)}, ${"EU"}, ${TILE.LAYOUT_ID}, 'starting', ${dev ? 1 : hostsPerServer()}, ${Number(sort.rows[0]?.n ?? 0)})
        on conflict (id) do nothing`);
    }
    const server = (await worldServer(tx, worldId))!;
    if ((await levelHistory(tx, worldId)).length === 0) {
      await recordLevelChange(tx, { worldId, at: now, level: 0, source: "init", reason: "server created" });
    }
    if (!(await hasTiles(tx, worldId))) {
      const layout = hexLayout(server.layoutId);
      const split = defaultTileHosts(layout, worldId, server.hosts, dev ? hostId : undefined);
      for (const [key, host] of split) {
        await tx.execute(sql`insert into world_tiles (world_id, tile_key, host_id) values (${worldId}, ${key}, ${host}) on conflict do nothing`);
      }
    }
    return server;
  });
}

async function hasTiles(db: Q, worldId: string): Promise<boolean> {
  const r = await db.execute(sql`select 1 from world_tiles where world_id = ${worldId} limit 1`);
  return r.rows.length > 0;
}

/** The running room of a tile (newest cycle, newest reopen) and its last heartbeat. */
export interface TileRoom {
  matchId: string;
  roomId: string | null;
  cycle: number;
  reopen: number;
  reopenEmpty: boolean;
  protocolV: number;
  hostPath: string | null;
  serverId: string | null;
  mapHash: string | null;
  siteKind: string | null;
  bossKind: string | null;
  bossKilled: boolean;
  wipeAt: number;
  hb: {
    at: number;
    seatHolders: number;
    humans: number;
    bySide: Record<string, number>;
    active: number;
    asleep: boolean;
    evacLeft: number;
  } | null;
}

/** Live state of one tile of a server. */
export interface TileLive {
  key: string;
  tier: TileTier;
  phase: number;
  hostId: string | null;
  nextHostId: string | null;
  /** The running room of the cycle running at `now` (null: none registered, or sealed). */
  room: TileRoom | null;
  /** Live seat claims on that room (seats, and by side). */
  claims: { seats: number; bySide: Record<string, number> };
}

/** Seats held on a room: heartbeat seat holders + live claims (HW §7.4: only ever too many, for seconds). */
export function heldSeats(t: Pick<TileLive, "room" | "claims">): number {
  return (t.room?.hb?.seatHolders ?? 0) + t.claims.seats;
}

export function heartbeatFresh(room: TileRoom | null, now: number): boolean {
  return !!room?.hb && now - room.hb.at <= SERVER.OFFLINE_AFTER_MS;
}

/**
 * Every tile of a server at `now`: host rows, the room of the running cycle (status running, newest
 * reopen) with its heartbeat, the live claims on it. Tiles without a world_tiles row (server not
 * bootstrapped yet) come back with null hosts.
 */
export async function tileLiveStates(db: Q, worldId: string, layoutId: string, now: number): Promise<Map<string, TileLive>> {
  const layout = hexLayout(layoutId);
  const hostRows = await db.execute<{ tile_key: string; host_id: string | null; next_host_id: string | null }>(sql`
    select tile_key, host_id, next_host_id from world_tiles where world_id = ${worldId}`);
  const hosts = new Map(hostRows.rows.map((r) => [r.tile_key, r]));
  // Every running room of the server (at most two per tile: the running cycle's and, in its last
  // TILE.PREWARM_MS, the next one's), newest reopen first; each tile keeps its running cycle's room. A
  // `distinct on` the newest cycle would hand the prewarmed next room to the tile and hide the running one —
  // its seats, heartbeat, paid extracts and boss — for the whole prewarm.
  const rooms = await db.execute<Record<string, unknown>>(sql`
    select r.match_id, r.room_id, r.tile_key, r.tile_cycle, r.reopen, r.reopen_empty, r.protocol_v,
      r.host_path, r.server_id, r.map_hash, r.site_kind, r.boss_kind, r.boss_killed_at, r.ends_at,
      h.at as hb_at, h.seat_holders, h.humans, h.by_side, h.active, h.asleep, h.evac_left
    from raids r left join room_heartbeats h on h.match_id = r.match_id
    where r.kind = 'tile' and r.world_id = ${worldId} and r.status = 'running'
    order by r.tile_key, r.tile_cycle desc, r.reopen desc`);
  const byTile = new Map<string, Record<string, unknown>>();
  for (const r of rooms.rows) {
    const key = String(r.tile_key);
    const lt = layout.byKey.get(key);
    if (!lt || byTile.has(key) || Number(r.tile_cycle) !== tileCycleNow(lt.phase, now).cycle) continue;
    byTile.set(key, r);
  }
  const matchIds = [...byTile.values()].map((r) => String(r.match_id));
  const claims = new Map<string, { seats: number; bySide: Record<string, number> }>();
  if (matchIds.length) {
    const c = await db.execute<{ match_id: string; side: string; seats: number }>(sql`
      select match_id, side, sum(seats)::int as seats from seat_claims
      where expires_at > ${new Date(now)} and match_id in (${sql.join(matchIds.map((m) => sql`${m}::uuid`), sql`, `)})
      group by match_id, side`);
    for (const x of c.rows) {
      const e = claims.get(x.match_id) ?? { seats: 0, bySide: {} };
      e.seats += Number(x.seats);
      e.bySide[x.side] = (e.bySide[x.side] ?? 0) + Number(x.seats);
      claims.set(x.match_id, e);
    }
  }
  const out = new Map<string, TileLive>();
  for (const t of layout.tiles) {
    const h = hosts.get(t.key);
    const r = byTile.get(t.key);
    const cur = tileCycleNow(t.phase, now).cycle;
    // A room of a cycle that is not the running one (the old room in its HARD_STOP_MS, or a prewarmed
    // next room) is not this tile's room for seats and the map.
    const room: TileRoom | null = r && Number(r.tile_cycle) === cur
      ? {
          matchId: String(r.match_id),
          roomId: (r.room_id as string | null) ?? null,
          cycle: Number(r.tile_cycle),
          reopen: Number(r.reopen),
          reopenEmpty: r.reopen_empty === true,
          protocolV: Number(r.protocol_v ?? 0),
          hostPath: (r.host_path as string | null) ?? null,
          serverId: (r.server_id as string | null) ?? null,
          mapHash: (r.map_hash as string | null) ?? null,
          siteKind: (r.site_kind as string | null) ?? null,
          bossKind: (r.boss_kind as string | null) ?? null,
          bossKilled: !!r.boss_killed_at,
          wipeAt: new Date(r.ends_at as string).getTime(),
          hb: r.hb_at
            ? {
                at: new Date(r.hb_at as string).getTime(),
                seatHolders: Number(r.seat_holders ?? 0),
                humans: Number(r.humans ?? 0),
                bySide: (r.by_side as Record<string, number> | null) ?? {},
                active: Number(r.active ?? 0),
                asleep: r.asleep === true,
                evacLeft: Number(r.evac_left ?? 0),
              }
            : null,
        }
      : null;
    out.set(t.key, {
      key: t.key,
      tier: t.tier,
      phase: t.phase,
      hostId: h?.host_id ?? null,
      nextHostId: h?.next_host_id ?? null,
      room,
      claims: (room && claims.get(room.matchId)) ?? { seats: 0, bySide: {} },
    });
  }
  return out;
}

/** Open state of every tile at `now` by the server's level history (HW §4.2). */
export function openStates(src: OpenLevelSource, layout: HexLayout, now: number) {
  return new Map(layout.tiles.map((t) => [t.key, tileOpenState(src, t.key, now, layout)!]));
}
