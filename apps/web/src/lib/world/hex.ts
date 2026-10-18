/**
 * The world map (HW §12.1): GET /api/world/hex?server= — public, no user data, memo WORLD_MAP.HEX_MEMO_MS
 * in the process, `s-maxage` WORLD_MAP.HEX_S_MAXAGE_S; GET /api/world/hex/me — where I am, my party, my
 * guildmates per tile (no-store); GET /api/party/where — the party mates' tiles in the raid. Statics of
 * the tiles (coordinates, tier, name, neighbours, extracts) come from the shared layout and world meta on
 * the client and are never sent.
 */
import { sql } from "drizzle-orm";
import {
  EVAC,
  PROTOCOL_V,
  RES_EVENTS,
  RES_PLAN,
  TILE,
  capLeftBucket,
  SEAT,
  SERVER,
  WORLD_MAP,
  hexLayout,
  loadBucket,
  openLevelAt,
  tileCycleNow,
  tileOpenState,
  tileSeatCap,
  type PartyWhereDto,
  type WorldHexDto,
  type WorldHexMeDto,
  type WorldHexTileDto,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { levelSource } from "./open-level";
import { heldSeats, tileLiveStates, worldServer } from "./world-state";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** T1 lobby entry on the map: open; `closing` within WORLD_MAP.WIPE_SOON_MS of its close; closed. */
export function entryState(lobbyCloseAt: number, open: boolean, now: number): WorldHexTileDto["entry"] {
  if (!open || now >= lobbyCloseAt) return "closed";
  return lobbyCloseAt - now <= WORLD_MAP.WIPE_SOON_MS ? "closing" : "open";
}

/** The world map DTO of a server at `now`, or null for an unknown server. */
export async function worldHex(db: Q, serverId: string, now: number): Promise<WorldHexDto | null> {
  const server = await worldServer(db, serverId);
  if (!server || server.status === "closed") return null;
  const layout = hexLayout(server.layoutId);
  const src = await levelSource(db, server.id);
  const live = await tileLiveStates(db, server.id, server.layoutId, now);
  const events = await tileEvents(db, server.id, now);
  let players = 0;
  const tiles: WorldHexTileDto[] = [];
  for (const t of layout.tiles) {
    const st = tileOpenState(src, t.key, now, layout)!;
    const l = live.get(t.key)!;
    const cyc = tileCycleNow(t.phase, now);
    const held = heldSeats(l);
    players += held;
    // A T1's map entry is its lobby entry: full (and its load bucket) by SEAT.CAP.T1_LOBBY, where "Drop here"
    // stops (seatRefusal via "lobby"); gate arrivals may still fill it to T1_GATE.
    const cap = t.tier === 1 ? SEAT.CAP.T1_LOBBY : tileSeatCap(t.tier);
    const room = l.room;
    const dto: WorldHexTileDto = {
      k: t.key,
      open: st.open,
      closesAfterWipe: st.closesAfterWipe,
      reopenEmpty: room?.reopenEmpty ?? false,
      cyc: cyc.cycle,
      wipeAt: cyc.wipeAt,
      entry: t.tier === 1 ? entryState(cyc.lobbyCloseAt, st.open && !!room, now) : null,
      load: loadBucket(held, cap),
      full: held >= cap,
      events: events.get(t.key) ?? [],
    };
    if (t.tier === 2 && st.open) {
      dto.evac = { left: room?.hb?.evacLeft ?? (room ? EVAC.PAID_PER_CYCLE : 0), max: EVAC.PAID_PER_CYCLE };
    }
    if (room?.bossKind) dto.boss = { kind: room.bossKind, state: room.bossKilled ? "dead" : "alive" };
    tiles.push(dto);
  }
  return {
    serverId: server.id,
    layoutId: server.layoutId,
    protocolV: PROTOCOL_V,
    serverTime: now,
    level: openLevelAt(src, now),
    players,
    capacity: SERVER.CAPACITY,
    tiles,
  };
}

/**
 * WP-10 (HW §9.2, §12.1): the resource events of the map — the running cycle's and the next one's plans (announced as
 * soon as they are written), each `planned` / `active` / `done` by W's clock and the book, `left` — the cap still to
 * give in fifths (5 = untouched, 0 = dry). Bosses show as the tile's `boss`, not here; void plans never show.
 */
/** A done event stays on the map for the rest of its cycle: the time from the latest event end to the wipe. */
const DONE_SHOW_MS = TILE.CYCLE_MS - RES_EVENTS.LATEST_END_MS;

async function tileEvents(db: Q, worldId: string, now: number): Promise<Map<string, WorldHexTileDto["events"]>> {
  const r = await db.execute<{ tile_key: string; kind: string; state: string; starts_at: Date | string; ends_at: Date | string; cap: number; minted: number }>(sql`
    select e.tile_key, e.kind, e.state, e.starts_at, e.ends_at, e.cap,
      (select count(*)::int from resource_units u where u.event_id = e.id) as minted
    from world_events e
    where e.world_id = ${worldId} and e.state <> 'VOID' and e.cap > 0
      and e.ends_at > ${new Date(now - DONE_SHOW_MS)} and e.starts_at < ${new Date(now + RES_PLAN.LEAD_MS + RES_EVENTS.LATEST_END_MS)}
    order by e.starts_at`);
  const out = new Map<string, WorldHexTileDto["events"]>();
  for (const e of r.rows) {
    const startsAt = new Date(e.starts_at).getTime();
    const endsAt = new Date(e.ends_at).getTime();
    const cap = Number(e.cap);
    const minted = Math.min(cap, Number(e.minted));
    const done = e.state === "DONE" || now >= endsAt || minted >= cap;
    const state = done ? "done" : now < startsAt ? "planned" : "active";
    const left = capLeftBucket(cap, minted);
    const list = out.get(e.tile_key) ?? [];
    list.push({ kind: e.kind, state, startsAt, endsAt, ...(state === "planned" ? {} : { left }) });
    out.set(e.tile_key, list);
  }
  return out;
}

const memo = new Map<string, { at: number; dto: WorldHexDto }>();
/** A handful of world servers exist; the memo never holds more than this many (stale entries go first). */
const HEX_MEMO_MAX = 32;

/**
 * worldHex memoised for WORLD_MAP.HEX_MEMO_MS per server (the public route). Only existing servers are kept:
 * an unknown id (any regex-valid string of the public GET) is answered from the database every time and
 * never stored, and the map is bounded (HEX_MEMO_MAX: expired entries are dropped first, then everything).
 */
export async function worldHexMemo(db: Q, serverId: string, now: number): Promise<WorldHexDto | null> {
  const m = memo.get(serverId);
  if (m && now - m.at < WORLD_MAP.HEX_MEMO_MS && now >= m.at) return m.dto;
  const dto = await worldHex(db, serverId, now);
  if (!dto) {
    memo.delete(serverId);
    return null;
  }
  if (!memo.has(serverId) && memo.size >= HEX_MEMO_MAX) {
    for (const [k, v] of memo) if (!(now - v.at < WORLD_MAP.HEX_MEMO_MS && now >= v.at)) memo.delete(k);
    if (memo.size >= HEX_MEMO_MAX) memo.clear();
  }
  memo.set(serverId, { at: now, dto });
  return dto;
}

/** Entries in the world map memo (tests). */
export function worldHexMemoSize(): number {
  return memo.size;
}

/** Tile of each party mate's active session (null when a mate is in the lobby); the caller is not listed. */
async function partyTiles(db: Q, userId: string, now: number): Promise<Array<{ nick: string; k: string | null }>> {
  const r = await db.execute<{ nickname: string; tile_key: string | null; tile_cycle: number | null; ends_at: Date | string | null }>(sql`
    select u.nickname, e.tile_key, r.tile_cycle, r.ends_at
    from party_members me
    join party_members m on m.party_id = me.party_id and m.user_id <> me.user_id
    join users u on u.id = m.user_id
    left join raid_entries e on e.user_id = m.user_id and e.status = 'active'
    left join raids r on r.match_id = e.match_id and r.kind = 'tile' and r.status = 'running'
    where me.user_id = ${userId}
    order by u.nickname`);
  return r.rows.map((x) => ({
    nick: x.nickname,
    k: x.tile_key && x.ends_at && new Date(x.ends_at).getTime() > now ? x.tile_key : null,
  }));
}

/** GET /api/world/hex/me: where I am, my party, my guildmates per tile (only my server's tiles). */
export async function worldHexMe(db: Q, userId: string, now: number): Promise<WorldHexMeDto> {
  const me = await db.execute<{ tile_key: string | null; world_id: string | null; ends_at: Date | string | null }>(sql`
    select e.tile_key, e.world_id, r.ends_at from raid_entries e join raids r on r.match_id = e.match_id
    where e.user_id = ${userId} and e.status = 'active' and r.kind = 'tile' and r.status = 'running'
    order by e.created_at desc limit 1`);
  const here = me.rows[0];
  const sel = await db.execute<{ world_server: string | null }>(sql`select world_server from users where id = ${userId}`);
  const world = here?.world_id ?? sel.rows[0]?.world_server ?? null;
  const guild: Record<string, number> = {};
  if (world) {
    const g = await db.execute<{ tile_key: string; n: number }>(sql`
      select e.tile_key, count(*)::int as n from guild_members me
      join guild_members m on m.guild_id = me.guild_id and m.user_id <> me.user_id
      join raid_entries e on e.user_id = m.user_id and e.status = 'active' and e.world_id = ${world}
      where me.user_id = ${userId} and e.tile_key is not null
      group by e.tile_key`);
    for (const x of g.rows) guild[x.tile_key] = Number(x.n);
  }
  const out: WorldHexMeDto = { party: await partyTiles(db, userId, now), guild };
  if (here?.tile_key && here.ends_at) out.here = { k: here.tile_key, wipeAt: new Date(here.ends_at).getTime(), state: "active" };
  return out;
}

/** GET /api/party/where: the party mates' tiles (never anyone outside the caller's party). */
export async function partyWhere(db: Q, userId: string, now: number): Promise<PartyWhereDto> {
  return { members: await partyTiles(db, userId, now) };
}
