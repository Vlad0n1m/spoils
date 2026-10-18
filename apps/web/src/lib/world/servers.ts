/**
 * World servers on the web (HW §5.1–§5.3, §12.5; Vlad: a server is a whole hex world of ~SERVER.CAPACITY
 * players, chosen only in the lobby; a new one only when every server is ≥ SERVER.NEW_AT_FILL full).
 *
 *   load        seats held on the server (heartbeat seat holders + live claims over its running rooms):
 *               `players` in the picker, `server_full` at SERVER.CAPACITY;
 *   active_fill active sessions (SERVER.ACTIVE, the hosts count them) / SERVER.CAPACITY: open levels,
 *               new servers, draining. Idle alts on the free kit do not move it.
 *
 * The world minute (`worldMinute`, cron world-event-plan) writes one world_fill_samples row per server
 * (open tiles' seat fill for the rush raise, active, load), runs the rush raise, opens a new server
 * (status `starting`: its hosts are started by the operator, OPERATIONS.md) when every open server has
 * active_fill ≥ NEW_AT_FILL for NEW_HOLD_MS (Vlad; the open level plays no part — plan §5 p. 242), puts a
 * server (not the first) under DRAIN_FILL for DRAIN_HOLD_MS into `draining`, and expires claims and old
 * heartbeats.
 */
import { sql } from "drizzle-orm";
import {
  OPEN_LEVEL,
  SERVER,
  hexLayout,
  openSeatCap,
  openSeatFill,
  openTiles,
  serverPickErrorLabel,
  worldServerName,
  type ServerPickError,
  type WorldServerDto,
  type WorldServersMeDto,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { maintenancePhaseAt, readMaintenance } from "./flags";
import { pruneHeartbeats } from "./heartbeat";
import { levelSource, rushCheck } from "./open-level";
import { expireClaims } from "./seats";
import { expireStaleHops } from "../inventory/hop";
import { postMaintenanceFeedSafe } from "../maintenance/feed";
import { heldSeats, tileLiveStates, worldServers, type WorldServerRow } from "./world-state";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const MINUTE = 60_000;
/** world_fill_samples older than this are deleted (the p75 window is 7 days). */
export const SAMPLES_KEEP_DAYS = 8;

export interface ServerLoad {
  server: WorldServerRow;
  /** Seats held (the `load` metric). */
  load: number;
  /** Active sessions. */
  active: number;
  /** Seats held by tile key (openSeatFill). */
  heldByTile: Record<string, number>;
}

export async function serverLoad(db: Q, server: WorldServerRow, now: number): Promise<ServerLoad> {
  const live = await tileLiveStates(db, server.id, server.layoutId, now);
  let load = 0;
  let active = 0;
  const heldByTile: Record<string, number> = {};
  for (const t of live.values()) {
    const h = heldSeats(t);
    heldByTile[t.key] = h;
    load += h;
    active += t.room?.hb?.active ?? 0;
  }
  return { server, load, active, heldByTile };
}

/** GET /api/world/servers: every server that is not closed, in picker order (HW §12.5). */
export async function serverList(db: Q, now: number): Promise<WorldServerDto[]> {
  const phase = maintenancePhaseAt(await readMaintenance(db), now);
  const out: WorldServerDto[] = [];
  for (const s of await worldServers(db)) {
    if (s.status === "closed") continue;
    const { load } = await serverLoad(db, s, now);
    const status: WorldServerDto["status"] =
      phase === "closing" || phase === "deploying" ? "maintenance"
      : s.status === "starting" ? "starting"
      : s.status === "draining" ? "draining"
      : load >= SERVER.CAPACITY ? "full"
      : "open";
    out.push({ id: s.id, name: s.name, region: s.region, players: load, capacity: SERVER.CAPACITY, status });
  }
  return out;
}

/** Counts of the user's guildmates and friends by the server they picked (users.world_server). */
async function socialByServer(db: Q, userId: string): Promise<{ guildmates: Record<string, number>; friends: Record<string, number> }> {
  const g = await db.execute<{ world_server: string; n: number }>(sql`
    select u.world_server, count(*)::int as n from guild_members me
    join guild_members m on m.guild_id = me.guild_id and m.user_id <> me.user_id
    join users u on u.id = m.user_id
    where me.user_id = ${userId} and u.world_server is not null
    group by u.world_server`);
  const f = await db.execute<{ world_server: string; n: number }>(sql`
    select u.world_server, count(*)::int as n from friendships f
    join users u on u.id = case when f.user_lo = ${userId}::uuid then f.user_hi else f.user_lo end
    where f.status = 'accepted' and (f.user_lo = ${userId} or f.user_hi = ${userId}) and u.world_server is not null
    group by u.world_server`);
  return {
    guildmates: Object.fromEntries(g.rows.map((r) => [r.world_server, Number(r.n)])),
    friends: Object.fromEntries(f.rows.map((r) => [r.world_server, Number(r.n)])),
  };
}

/** The server the user's gear is on (an active entry of a running tile room), else null. */
export async function activeEntryServer(db: Q, userId: string): Promise<string | null> {
  const r = await db.execute<{ world_id: string | null }>(sql`
    select e.world_id from raid_entries e join raids r on r.match_id = e.match_id
    where e.user_id = ${userId} and e.status = 'active' and r.kind = 'tile' and r.status = 'running'
    order by e.created_at desc limit 1`);
  return r.rows[0]?.world_id ?? null;
}

/** The party of the user and its leader's picked server (null when solo). */
export async function partyServer(db: Q, userId: string): Promise<{ partyId: string; leaderId: string; leaderServer: string | null } | null> {
  const r = await db.execute<{ party_id: string; leader_id: string; world_server: string | null }>(sql`
    select p.id as party_id, p.leader_id, u.world_server from party_members m
    join parties p on p.id = m.party_id join users u on u.id = p.leader_id
    where m.user_id = ${userId}`);
  const x = r.rows[0];
  return x ? { partyId: x.party_id, leaderId: x.leader_id, leaderServer: x.world_server } : null;
}

/** The guild's home server (GS §5.6), else null. */
export async function guildHomeServer(db: Q, userId: string): Promise<string | null> {
  const r = await db.execute<{ home_server_id: string | null }>(sql`
    select g.home_server_id from guild_members m join guilds g on g.id = m.guild_id
    where m.user_id = ${userId} and g.disbanded_at is null`);
  return r.rows[0]?.home_server_id ?? null;
}

/**
 * The server the picker highlights (HW §5.3): the guild's home server while it has room; else the open
 * server under SERVER.NEW_AT_FILL with the most guildmates, then friends, then the first.
 */
export function recommendServer(
  servers: readonly WorldServerDto[],
  home: string | null,
  social: { guildmates: Record<string, number>; friends: Record<string, number> },
): string | null {
  const room = (s: WorldServerDto) => s.status === "open" && s.players < s.capacity;
  const h = home ? servers.find((s) => s.id === home) : undefined;
  if (h && room(h)) return h.id;
  const under = servers.filter((s) => room(s) && s.players < SERVER.NEW_AT_FILL * s.capacity);
  const pool = under.length ? under : servers.filter(room);
  let best: WorldServerDto | null = null;
  for (const s of pool) {
    if (!best) {
      best = s;
      continue;
    }
    const g = (social.guildmates[s.id] ?? 0) - (social.guildmates[best.id] ?? 0);
    const f = (social.friends[s.id] ?? 0) - (social.friends[best.id] ?? 0);
    if (g > 0 || (g === 0 && f > 0)) best = s;
  }
  return best?.id ?? null;
}

/** GET /api/world/servers/me. */
export async function serversMe(db: Q, userId: string, now: number): Promise<WorldServersMeDto> {
  const servers = await serverList(db, now);
  const sel = await db.execute<{ world_server: string | null }>(sql`select world_server from users where id = ${userId}`);
  const selected = sel.rows[0]?.world_server ?? null;
  const home = await guildHomeServer(db, userId);
  const social = await socialByServer(db, userId);
  const raid = await activeEntryServer(db, userId);
  const party = raid ? null : await partyServer(db, userId);
  const pinned: WorldServersMeDto["pinned"] = raid
    ? { serverId: raid, reason: "in_raid" }
    : party && party.leaderId !== userId && party.leaderServer
      ? { serverId: party.leaderServer, reason: "party" }
      : undefined;
  return {
    selected,
    ...(pinned ? { pinned } : {}),
    ...(home ? { home } : {}),
    recommended: recommendServer(servers, home, social),
    guildmates: social.guildmates,
    friends: social.friends,
  };
}

export type SelectServerResult =
  | { ok: true; serverId: string }
  | { ok: false; status: number; error: ServerPickError | "no_server"; message: string; serverId?: string };

/**
 * POST /api/world/server {serverId} (HW §5.3): only in the lobby, without an active session; a party
 * member follows the leader's server; a full server refuses (`Server is full — try EU-2`).
 */
export async function selectServer(db: Db, userId: string, serverId: string, now: number): Promise<SelectServerResult> {
  const servers = await serverList(db, now);
  const target = servers.find((s) => s.id === serverId);
  if (!target || target.status === "starting" || target.status === "draining" || target.status === "maintenance") {
    return { ok: false, status: 404, error: "no_server", message: "That server is not open." };
  }
  const raid = await activeEntryServer(db, userId);
  if (raid && raid !== serverId) {
    return { ok: false, status: 409, error: "in_raid", message: serverPickErrorLabel("in_raid", worldServerName(raid)), serverId: raid };
  }
  const party = await partyServer(db, userId);
  if (party && party.leaderId !== userId && party.leaderServer && party.leaderServer !== serverId) {
    return {
      ok: false, status: 409, error: "party_elsewhere",
      message: serverPickErrorLabel("party_elsewhere", worldServerName(party.leaderServer)), serverId: party.leaderServer,
    };
  }
  if (target.status === "full") {
    const other = servers.find((s) => s.status === "open" && s.id !== serverId);
    return {
      ok: false, status: 409, error: "server_full",
      message: serverPickErrorLabel("server_full", other ? other.name : target.name), ...(other ? { serverId: other.id } : {}),
    };
  }
  await db.execute(sql`update users set world_server = ${serverId} where id = ${userId}`);
  return { ok: true, serverId };
}

/** Next free server id after the existing ones ("eu1" → "eu2"). */
export function nextServerId(ids: readonly string[], region = "eu"): string {
  let max = 0;
  for (const id of ids) {
    const m = new RegExp(`^${region}(\\d+)$`).exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${region}${max + 1}`;
}

/**
 * Did `pred` hold on every sample of the server over the last `holdMs`, with samples covering the window
 * (no gap above OPEN_LEVEL.RUSH_SAMPLE_GAP_MS, an anchor at or before its start)?
 */
async function heldFor(db: Q, worldId: string, now: number, holdMs: number, pred: (s: { active: number; load: number }) => boolean): Promise<boolean> {
  const r = await db.execute<{ at: Date | string; active: number; load: number }>(sql`
    select at, active, load from world_fill_samples
    where world_id = ${worldId} and at > ${new Date(now - holdMs - 2 * OPEN_LEVEL.RUSH_SAMPLE_GAP_MS)} and at <= ${new Date(now)}
    order by at`);
  const rows = r.rows.map((x) => ({ at: new Date(x.at).getTime(), active: Number(x.active), load: Number(x.load) }));
  const from = now - holdMs;
  const anchorIdx = rows.findLastIndex((x) => x.at <= from);
  if (anchorIdx < 0) return false;
  let prev = rows[anchorIdx]!.at;
  for (const x of rows.slice(anchorIdx)) {
    if (!pred(x) || x.at - prev > OPEN_LEVEL.RUSH_SAMPLE_GAP_MS) return false;
    prev = x.at;
  }
  return now - prev <= OPEN_LEVEL.RUSH_SAMPLE_GAP_MS;
}

export interface WorldMinuteResult {
  samples: number;
  raised: string[];
  opened: string | null;
  draining: string[];
  claimsExpired: number;
  /** WP-8: reserved hops closed as expired by the sweep. */
  hopsExpired?: number;
  /** WP-17 (HW §15 step 1): the maintenance window's feed line went out this minute. */
  maintenanceFeed?: boolean;
}

/** W's world minute (cron world-event-plan, every OPEN_LEVEL.RUSH_SAMPLE_EVERY_MS). */
export async function worldMinute(db: Db, now: number): Promise<WorldMinuteResult> {
  const at = Math.floor(now / MINUTE) * MINUTE;
  const out: WorldMinuteResult = { samples: 0, raised: [], opened: null, draining: [], claimsExpired: 0 };
  const servers = (await worldServers(db)).filter((s) => s.status !== "closed");
  const fills: Array<{ s: WorldServerRow; active: number }> = [];
  for (const s of servers) {
    const l = await serverLoad(db, s, now);
    const src = await levelSource(db, s.id);
    const layout = hexLayout(s.layoutId);
    const held = openTiles(src, now, layout).reduce((n, k) => n + (l.heldByTile[k] ?? 0), 0);
    const ins = await db.execute(sql`
      insert into world_fill_samples (world_id, at, fill, held, cap, active, load)
      values (${s.id}, ${new Date(at)}, ${openSeatFill(src, now, l.heldByTile, layout)}, ${held}, ${openSeatCap(src, now, layout)}, ${l.active}, ${l.load})
      on conflict do nothing`);
    out.samples += ins.rowCount ?? 0;
    // One rush check per server at a time: two overlapping minutes (a slow run, a retried cron) would both read
    // the level before the raise and both write the same `rush` row into the public changelog.
    const r = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`world-rush:${s.id}`}))`);
      return rushCheck(tx, s.id, now);
    });
    if (r.to > r.from) out.raised.push(s.id);
    fills.push({ s, active: l.active });
  }
  // A new server: every open server with active_fill ≥ NEW_AT_FILL for NEW_HOLD_MS (Vlad: "a new server only when
  // all are ≥ 90 % full"; the picker footer says the same), one at a time. The open level is not a condition
  // (plan §5 p. 242): at 90 % active a server is past L2's seats and rushing to L3 anyway, and waiting for the
  // raise and its tiles' wipes would only hold `server_full` longer.
  const open = fills.filter((f) => f.s.status === "open");
  if (open.length > 0 && !servers.some((s) => s.status === "starting")) {
    let all = true;
    for (const f of open) {
      if (!(await heldFor(db, f.s.id, now, SERVER.NEW_HOLD_MS, (x) => x.active >= SERVER.NEW_AT_FILL * SERVER.CAPACITY))) {
        all = false;
        break;
      }
    }
    if (all) {
      const id = nextServerId(servers.map((s) => s.id));
      await db.execute(sql`
        insert into world_servers (id, name, region, layout_id, status, hosts, sort)
        values (${id}, ${worldServerName(id)}, ${open[0]!.s.region}, ${open[0]!.s.layoutId}, 'starting', ${open[0]!.s.hosts}, ${servers.length})
        on conflict (id) do nothing`);
      console.warn(`[world] every server is ${SERVER.NEW_AT_FILL * 100}% active for ${SERVER.NEW_HOLD_MS / MINUTE} min: new server ${id} (start its hosts)`);
      out.opened = id;
    }
  }
  // Draining: a server other than the first under DRAIN_FILL for DRAIN_HOLD_MS.
  const first = servers[0]?.id;
  for (const f of open) {
    if (f.s.id === first) continue;
    if (await heldFor(db, f.s.id, now, SERVER.DRAIN_HOLD_MS, (x) => x.active < SERVER.DRAIN_FILL * SERVER.CAPACITY)) {
      await db.execute(sql`update world_servers set status = 'draining', draining_since = ${new Date(now)} where id = ${f.s.id} and status = 'open'`);
      out.draining.push(f.s.id);
    }
  }
  // WP-8 (HW §7.6): reserved hops past HOP.RESERVE_TTL_MS close as expired (a commit checks it under the lock anyway;
  // this frees the session's one open hop and its claim for hops nobody asks about again).
  out.hopsExpired = await expireStaleHops(db, now);
  out.claimsExpired = await expireClaims(db, now);
  // WP-17 (HW §15 step 1, plan §5 p. 115): the maintenance window's line in every server's feed, once, from bannerFrom.
  out.maintenanceFeed = await postMaintenanceFeedSafe(db, { now, worlds: servers.map((s) => s.id) });
  await pruneHeartbeats(db, now);
  await db.execute(sql`delete from world_fill_samples where at < ${new Date(now - SAMPLES_KEEP_DAYS * 86_400_000)}`);
  return out;
}
