/**
 * Hex world on the web (WP-7; docs/HEX_WORLD.md §4, §5, §7.4, §8, §12) against the package's own test
 * database: the host assignment, tile rooms (raids/open), heartbeats, seats and claims, tile entries
 * (raids/enter), the hex join, the paid T2 extract and the flare trade, the home server, party/where,
 * the void by heartbeat, open levels, the world minute and the world map / server DTOs.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_7_tile_rooms \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/world/hex-world.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "hex-world-test-secret-0123456789";
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.SESSION_SECRET ??= "hex-world-test-session-secret-0123456789";
process.env.WORLD_HOSTS_PER_SERVER = "1";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  BASE,
  BUDGET,
  ENTRY,
  EVAC,
  EVAC_FLARE_DEF,
  OPEN_LEVEL,
  PROTOCOL_V,
  SEAT,
  SERVER,
  SEASON_RULES,
  TILE,
  hexLayout,
  sideSeatCap,
  joinTicketPayload,
  lobbyEntryTiles,
  tileCycleNow,
  tileCycleOf,
  tilesAtLevel,
  worldMetaFile,
  SERVER_RESTARTED_LABEL,
  hexTilePlate,
  openLevelAt,
  worldServerName,
  feedText,
  maintenanceFeedFields,
  type OpenLevel,
  type WorldServerDto,
  type ShardOpenRequest,
} from "@extract/shared";
import { raidEntries, users } from "../../db/schema";
import { applyExit, voidOrphans, voidStale, voidStaleForUser } from "../inventory/raids";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { enterRaid, openShard, openTileRoom } from "../inventory/world";
import { hexJoin, pickLobbyTile } from "../lobby/join";
import { getPartyState, parsePartyTile, partyAction, partyDropTile } from "../social/party";
import type { Caller } from "../lobby/route-helpers";
import { isWorldLevelWriter, parseWorldLevelBody, setWorldLevel, worldLevelWriters, worldLevels } from "../admin/world-level";
import { hostAssignment } from "./assignment";
import { buyFlare, evacLeft, useEvac } from "./evac";
import { recordHeartbeat } from "./heartbeat";
import { partyWhere, worldHex, worldHexMemo, worldHexMemoSize } from "./hex";
import { setHomeServer } from "./home-server";
import { recentFeedPosts } from "./feed-post";
import { metricLabels, worldMetricCounts } from "./metrics";
import { announceLevelDrop, closingSectors, levelChangelog, levelSource, recalcServerLevel, recordLevelChange, rushCheck } from "./open-level";
import { hexWorldStatus } from "./status";
import { meWorld } from "./me";
import { serverRestartOf } from "./restart";
import { claimLobbySeat, seatVerdict, tileSeats } from "./seats";
import { nextServerId, recommendServer, selectServer, serverList, serversMe, worldMinute } from "./servers";
import { defaultTileHosts, heldSeats, tileLiveStates } from "./world-state";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  // WP-14's chat (migration 040): the feed lines WP-7 posts through postFeed, and the hosts' feed cursor.
  await db.execute(sql`truncate table chat_messages, chat_channel_settings restart identity`);
});

/** Published lines of a chat channel, oldest first (WP-14: queued lines wait invisible). */
async function chatLines(channel: string): Promise<string[]> {
  const r = await db.execute<{ body: string }>(sql`select body from chat_messages where channel = ${channel} and state = 'ok' order by id`);
  return r.rows.map((x) => x.body);
}

const L = hexLayout();
const META = worldMetaFile("s1a")!;
const W = "eu1";
const HOST = "eu1-h1";
const MIN = 60_000;
const HOUR_MS = 60 * MIN;
const DAY = 86_400_000;
/** The real clock: lockAndIssueTicket and the lazy void run on it. */
const NOW = Date.now();
const [T1A, T1B] = tilesAtLevel(0, L).filter((k) => L.byKey.get(k)!.tier === 1) as [string, string];
const T2 = tilesAtLevel(0, L).find((k) => L.byKey.get(k)!.tier === 2)!;

async function boot(now = NOW, host = HOST) {
  const r = await hostAssignment(db, { host, world: W, digest: META.worldDigest }, now);
  assert.ok(r.ok);
  return r.body;
}

/** A T1 of L0 whose lobby entry is open at `now` (tests that join must not depend on the time of day). */
function lobbyT1(now: number): string {
  const key = lobbyEntryTiles({ levels: [] }, now, L)[0];
  assert.ok(key, "a T1 of L0 takes lobby entries at any time (their lobbies never close together)");
  return key;
}

function openReq(key: string, now: number, over: { reopen?: number; serverId?: string; matchId?: string; cycle?: number; hash?: string } = {}): ShardOpenRequest {
  const t = L.byKey.get(key)!;
  const c = over.cycle !== undefined ? tileCycleOf(t.phase, over.cycle) : tileCycleNow(t.phase, now);
  const reopen = over.reopen ?? 0;
  return {
    matchId: over.matchId ?? randomUUID(),
    cycleId: c.cycle,
    shard: 0,
    roomId: `room-${key}-${c.cycle}-${reopen}`,
    mode: "live",
    mapId: t.mapId as ShardOpenRequest["mapId"],
    matchSeed: 7,
    startsAt: c.startsAt,
    entryClosesAt: c.lobbyCloseAt,
    endsAt: c.wipeAt,
    boss: null,
    nextBoss: null,
    serverId: over.serverId ?? HOST,
    instanceId: "inst-1",
    tile: {
      worldId: W,
      tileKey: key,
      tileCycle: c.cycle,
      layoutId: "s1a",
      mapHash: over.hash ?? META.tiles.find((m) => m.key === key)!.hash,
      siteKind: "idle",
      reopen,
      reopenEmpty: reopen > 0,
      protocolV: PROTOCOL_V,
      hostPath: "/h1",
    },
  };
}

async function openRoom(key: string, now = NOW, over: Parameters<typeof openReq>[2] = {}) {
  const req = openReq(key, now, over);
  const r = await openTileRoom(db, req, new Date(now));
  return { req, r };
}

async function beat(matchId: string, key: string, cycle: number, over: Partial<{ seatHolders: number; bySide: Record<string, number>; active: number; serverId: string; at: number }> = {}) {
  return recordHeartbeat(
    db,
    {
      serverId: over.serverId ?? HOST,
      instanceId: "inst-1",
      worldId: W,
      at: over.at ?? NOW,
      rooms: [{
        matchId, tileKey: key, tileCycle: cycle, seatHolders: over.seatHolders ?? 0, humans: over.seatHolders ?? 0, bodies: 0,
        runtimesLeft: 400, stepP99: 3, bySide: over.bySide ?? {}, active: over.active ?? 0, asleep: false, evacLeft: EVAC.PAID_PER_CYCLE,
      }],
    },
    over.at ?? NOW,
  );
}

async function user(nick?: string, level = 1): Promise<Caller & { kind: "user" }> {
  const n = nick ?? `u${randomUUID().slice(0, 8)}`;
  const id = await makeUser(db, n);
  if (level !== 1) await db.execute(sql`update users set level = ${level} where id = ${id}`);
  return { kind: "user", userId: id, nickname: n };
}

async function guild(leader: string, tag = "HX"): Promise<string> {
  const g = await db.execute<{ id: string }>(sql`insert into guilds (name, tag, created_by) values (${`Guild ${tag}`}, ${tag}, ${leader}) returning id`);
  const id = g.rows[0]!.id;
  await db.execute(sql`insert into guild_members (user_id, guild_id, role) values (${leader}, ${id}, 'leader')`);
  return id;
}

async function addEntry(v: { matchId: string; userId: string; tileKey: string; cycle: number; freeKit?: boolean; createdAt?: number; status?: string }) {
  const entryId = randomUUID();
  await db.insert(raidEntries).values({
    entryId,
    matchId: v.matchId,
    cycleId: v.cycle,
    userId: v.userId,
    freeKit: v.freeKit ?? true,
    status: (v.status ?? "active") as "active",
    worldId: W,
    tileKey: v.tileKey,
    createdAt: new Date(v.createdAt ?? NOW),
  });
  return entryId;
}

/** Past the first raid (ftueDueSql): an extract that reported `firstRaid`, so explicit tile picks count. */
async function veteran(userId: string) {
  await db.execute(sql`insert into raid_exits (match_id, user_id, exit, report) values (${randomUUID()}, ${userId}, 'extract', '{"firstRaid": true}'::jsonb)`);
}

function sigOk(t: { sig: string } & Parameters<typeof joinTicketPayload>[0]): boolean {
  const { sig, ...rest } = t;
  return createHmac("sha256", process.env.GAME_SERVER_HMAC_SECRET!).update(joinTicketPayload(rest)).digest("hex") === sig;
}

describe("assignment and tile hosts", () => {
  test("the first poll creates the server (starting), its L0 and every tile on the host; cycles open by the level", async () => {
    const a = await boot();
    assert.equal(a.worldId, W);
    assert.equal(a.worldDigest, META.worldDigest);
    assert.equal(a.protocolV, PROTOCOL_V);
    assert.equal(a.level, 0);
    assert.equal(a.tiles.length, L.tiles.length);
    const core = new Set(tilesAtLevel(0, L));
    for (const t of a.tiles) {
      assert.equal(t.cycles.length, 2);
      assert.equal(t.cycles[0]!.open, core.has(t.key), `${t.key} running cycle open = L0`);
      assert.equal(t.cycles[0]!.rows, 0);
      assert.equal(t.cycles[0]!.siteKind, "idle");
    }
    const s = await db.execute<{ status: string; hosts: number }>(sql`select status, hosts from world_servers where id = ${W}`);
    assert.deepEqual({ ...s.rows[0] }, { status: "starting", hosts: 1 });
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from world_tiles where world_id = ${W} and host_id = ${HOST}`);
    assert.equal(n.rows[0]!.n, L.tiles.length);
    // Neighbours of every assigned tile, with their cap.
    assert.ok(a.neighbours.length > 0);
    assert.ok(a.neighbours.every((x) => x.cap > 0 && x.alive === false));
    assert.deepEqual(a.feed, { lines: [], cursor: 0 });
  });

  test("a host with another world meta digest gets layout_mismatch and nothing", async () => {
    const r = await hostAssignment(db, { host: HOST, world: W, digest: "deadbeef" }, NOW);
    assert.deepEqual(r, { ok: false, status: 409, error: "layout_mismatch" });
  });

  test("defaultTileHosts spreads every open level over the four hosts", () => {
    const split = defaultTileHosts(L, W, SERVER.HOSTS);
    assert.equal(split.size, L.tiles.length);
    for (const level of [0, 1, 2, 3] as OpenLevel[]) {
      const used = new Set(tilesAtLevel(level, L).map((k) => split.get(k)));
      assert.equal(used.size, Math.min(SERVER.HOSTS, tilesAtLevel(level, L).length), `level ${level}`);
    }
    const ids = [...new Set(split.values())].sort();
    assert.deepEqual(ids, ["eu1-h1", "eu1-h2", "eu1-h3", "eu1-h4"]);
    // A dev host id outside the contract runs the whole world.
    assert.deepEqual(new Set(defaultTileHosts(L, W, 4, "default").values()), new Set(["default"]));
  });

  test("a scheduled move: the next host owns the next cycle, its raids/open flips the tile to it", async () => {
    await boot();
    await db.execute(sql`update world_tiles set next_host_id = 'eu1-h1b' where world_id = ${W} and tile_key = ${T1A}`);
    const green = await hostAssignment(db, { host: "eu1-h1b", world: W, digest: META.worldDigest }, NOW);
    assert.ok(green.ok);
    const t = green.body.tiles.find((x) => x.key === T1A)!;
    assert.equal(t.cycles[0]!.open, false, "the running cycle stays on the old host");
    assert.equal(t.cycles[1]!.open, true, "the next cycle is the new host's");
    const blue = await boot();
    assert.equal(blue.tiles.find((x) => x.key === T1A)!.cycles[1]!.open, false);
    const next = tileCycleNow(L.byKey.get(T1A)!.phase, NOW).cycle + 1;
    const { r } = await openRoom(T1A, NOW, { cycle: next, serverId: "eu1-h1b" });
    assert.ok(r.ok);
    const row = await db.execute<{ host_id: string; next_host_id: string | null }>(sql`select host_id, next_host_id from world_tiles where tile_key = ${T1A}`);
    assert.deepEqual({ ...row.rows[0] }, { host_id: "eu1-h1b", next_host_id: null });
  });
});

describe("tile rooms (raids/open)", () => {
  test("one room per (world, tile, cycle, reopen); a replay answers exists; a reopen is only empty and next in line", async () => {
    await boot();
    const { req, r } = await openRoom(T1A);
    assert.ok(r.ok && r.body.status === "opened");
    const again = await openTileRoom(db, req, new Date(NOW));
    assert.ok(again.ok && again.body.status === "exists");
    assert.deepEqual(await openTileRoom(db, openReq(T1A, NOW), new Date(NOW)), { ok: false, error: "reopen_taken" });
    const bad = openReq(T1A, NOW, { reopen: 1 });
    bad.tile!.reopenEmpty = false;
    assert.deepEqual(await openTileRoom(db, bad, new Date(NOW)), { ok: false, error: "bad_reopen" });
    assert.deepEqual(await openTileRoom(db, openReq(T1A, NOW, { reopen: 2 }), new Date(NOW)), { ok: false, error: "reopen_taken" });
    const re = await openTileRoom(db, openReq(T1A, NOW, { reopen: 1 }), new Date(NOW));
    assert.ok(re.ok && re.body.status === "opened");
    assert.equal(re.body.mintMult, 0, "an empty reopen mints nothing");
    const rows = await db.execute<{ kind: string; reopen: number; reopen_empty: boolean; ends_at: Date; tile_cycle: number; cycle_id: number }>(sql`
      select kind, reopen, reopen_empty, ends_at, tile_cycle, cycle_id from raids where tile_key = ${T1A} order by reopen`);
    assert.equal(rows.rows.length, 2);
    const c = tileCycleNow(L.byKey.get(T1A)!.phase, NOW);
    assert.deepEqual(rows.rows.map((x) => [x.kind, x.reopen, x.reopen_empty, new Date(x.ends_at).getTime(), x.tile_cycle, x.cycle_id]), [
      ["tile", 0, false, c.wipeAt, c.cycle, c.cycle],
      ["tile", 1, true, c.wipeAt, c.cycle, c.cycle],
    ]);
  });

  test("a map hash the world meta does not have is layout_mismatch; a T2 room answers its paid extracts", async () => {
    await boot();
    assert.deepEqual((await openRoom(T1A, NOW, { hash: "00000000" })).r, { ok: false, error: "layout_mismatch" });
    const { r } = await openRoom(T2);
    assert.ok(r.ok);
    assert.equal(r.body.evacLeft, EVAC.PAID_PER_CYCLE);
  });
});

describe("legendary tokens on the hexes (HW §10.5)", () => {
  const byTier = (n: number) => L.tiles.filter((t) => t.tier === n).map((t) => t.key);
  /** Live rooms of the T4 tiles, cycle after cycle (one row per tile cycle), from `hosts` in turn. */
  function t4Rooms(count: number, hosts: string[], from = 1) {
    const t4 = byTier(4);
    return Array.from({ length: count }, (_, i) => {
      const key = t4[i % t4.length]!;
      const cycle = tileCycleNow(L.byKey.get(key)!.phase, NOW).cycle + from + Math.floor(i / t4.length);
      return openReq(key, NOW, { cycle, serverId: hosts[i % hosts.length]! });
    });
  }

  test("only live T4 rooms get one; an empty reopen and a demo room take none", async () => {
    await boot();
    for (const key of [byTier(1)[0]!, byTier(2)[0]!, byTier(3)[0]!]) {
      const { r } = await openRoom(key);
      assert.ok(r.ok && r.body.legendaryToken === null, `${key}: no token below T4`);
    }
    const t4 = byTier(4)[0]!;
    const { r } = await openRoom(t4);
    assert.ok(r.ok);
    assert.match(r.body.legendaryToken ?? "", /^[0-9a-f-]{36}$/);
    const re = await openTileRoom(db, openReq(t4, NOW, { reopen: 1 }), new Date(NOW));
    assert.ok(re.ok && re.body.status === "opened" && re.body.legendaryToken === null, "an empty reopen mints nothing: no token");
    const demo = openReq(byTier(4)[1]!, NOW);
    demo.mode = "demo";
    const d = await openTileRoom(db, demo, new Date(NOW));
    assert.ok(d.ok && d.body.legendaryToken === null);
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from raids where legendary_token is not null`);
    assert.equal(Number(n.rows[0]!.n), 1);
  });

  test("BUDGET.LEGENDARY_PER_SERVER_DAY a UTC day per world_id across all its hosts, concurrent opens included; another world and the Steppe count apart", async () => {
    await boot();
    const hosts = ["eu1-h1", "eu1-h2", "eu1-h3", "eu1-h4"];
    const reqs = t4Rooms(BUDGET.LEGENDARY_PER_SERVER_DAY + 3, hosts);
    const res = await Promise.all(reqs.map((q) => openTileRoom(db, q, new Date(NOW))));
    assert.ok(res.every((r) => r.ok && r.body.status === "opened"));
    const tokens = res.map((r) => (r.ok ? r.body.legendaryToken : null)).filter((t): t is string => t !== null);
    assert.equal(tokens.length, BUDGET.LEGENDARY_PER_SERVER_DAY, "one count for eu1, not one per host");
    const perHost = await db.execute<{ server_id: string; n: number }>(sql`
      select server_id, count(*)::int as n from raids where legendary_token is not null group by server_id order by server_id`);
    assert.equal(perHost.rows.length, hosts.length, "the tokens went to rooms of every host");
    // The next T4 room of eu1 from any host gets none; a room of another world server has its own day.
    const late = await openTileRoom(db, t4Rooms(1, ["eu1-h3"], 9)[0]!, new Date(NOW));
    assert.ok(late.ok && late.body.legendaryToken === null);
    const eu2 = await hostAssignment(db, { host: "eu2-h1", world: "eu2", digest: META.worldDigest }, NOW);
    assert.ok(eu2.ok);
    const other = openReq(byTier(4)[0]!, NOW, { serverId: "eu1-h1" });
    other.tile!.worldId = "eu2";
    const o = await openTileRoom(db, other, new Date(NOW));
    assert.ok(o.ok && o.body.legendaryToken !== null, "eu2 counts its own (even when a host id is shared)");
    // The Steppe counts its own rooms by GAME_SERVER_ID, never the hex rooms that host opened.
    const startsAt = NOW;
    const steppe = await openShard(db, {
      matchId: randomUUID(), cycleId: 1, shard: 0, roomId: "steppe-1", mode: "live", mapId: "steppe", matchSeed: 1,
      startsAt, entryClosesAt: startsAt + 30 * MIN, endsAt: startsAt + 45 * MIN, boss: null, nextBoss: null,
      serverId: "eu1-h1", instanceId: "inst-1",
    }, new Date(NOW));
    assert.notEqual(steppe.legendaryToken, null);
    // The Steppe's tokens of eu1-h1 do not take the hex world's places either.
    const n = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from raids where legendary_token is not null and world_id = ${W}`);
    assert.equal(Number(n.rows[0]!.n), BUDGET.LEGENDARY_PER_SERVER_DAY);
  });
});

describe("heartbeats and seats", () => {
  test("a heartbeat lands only for the host's own running rooms; the server leaves starting", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    const ok = await beat(req.matchId, T1A, req.cycleId, { seatHolders: 3 });
    assert.deepEqual(ok, { accepted: 1, ignored: 0 });
    assert.deepEqual(await beat(randomUUID(), T1A, req.cycleId), { accepted: 0, ignored: 1 });
    assert.deepEqual(await beat(req.matchId, T1A, req.cycleId, { serverId: "eu1-h2" }), { accepted: 0, ignored: 1 });
    const s = await db.execute<{ status: string }>(sql`select status from world_servers where id = ${W}`);
    assert.equal(s.rows[0]!.status, "open");
  });

  test("concurrent lobby claims under the row lock never pass SEAT.CAP (T1 lobby)", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    await beat(req.matchId, T1A, req.cycleId, { seatHolders: SEAT.CAP.T1_LOBBY - 4 });
    const us = await Promise.all(Array.from({ length: 10 }, () => user()));
    const results = await Promise.all(
      us.map((u) =>
        db.transaction(async (tx) => {
          const s = (await tileSeats(tx, req.matchId, `u:${u.userId}`, 1, NOW))!;
          const no = seatVerdict(s, "lobby");
          if (no) return no;
          await claimLobbySeat(tx, s, { userId: u.userId, side: `u:${u.userId}`, entryId: randomUUID() }, NOW);
          return "ok";
        }),
      ),
    );
    assert.equal(results.filter((x) => x === "ok").length, 4);
    assert.equal(results.filter((x) => x === "tile_full").length, 6);
  });

  test("a room short of runtime indexes takes no new session (SEAT.RUNTIME_SPARE)", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    await recordHeartbeat(db, {
      serverId: HOST, instanceId: "inst-1", worldId: W, at: NOW,
      rooms: [{ matchId: req.matchId, tileKey: T1A, tileCycle: req.cycleId, seatHolders: 0, humans: 0, bodies: 0, runtimesLeft: SEAT.RUNTIME_SPARE, stepP99: 1, bySide: {}, active: 0, asleep: false, evacLeft: 0 }],
    }, NOW);
    const no = await db.transaction(async (tx) => seatVerdict((await tileSeats(tx, req.matchId, "x", 1, NOW))!, "lobby"));
    assert.equal(no, "tile_full");
  });

  test("one side holds at most half of a T2 tile; others fill it to SEAT.CAP", async () => {
    await boot();
    const { req } = await openRoom(T2);
    const half = Math.floor(SEAT.CAP[2] * SEAT.SIDE_SHARE);
    await beat(req.matchId, T2, req.cycleId, { seatHolders: half - 1, bySide: { g1: half - 1 } });
    const claim = (side: string) =>
      db.transaction(async (tx) => {
        const s = (await tileSeats(tx, req.matchId, side, 2, NOW))!;
        const no = seatVerdict(s, "gate");
        if (no) return no;
        const u = await makeUser(db);
        await claimLobbySeat(tx, s, { userId: u, side, entryId: randomUUID() }, NOW);
        return "ok";
      });
    assert.equal(await claim("g1"), "ok");
    assert.equal(await claim("g1"), "side_full");
    const others: string[] = [];
    for (let i = 0; i < SEAT.CAP[2]; i++) others.push(await claim(`g${2 + (i % 3)}`));
    assert.equal(others.filter((x) => x === "ok").length, SEAT.CAP[2] - half);
    assert.equal(others.at(-1), "tile_full");
  });
});

describe("tile entries (raids/enter)", () => {
  test("the claim lingers, the side is the guild, the guild's first session picks its home server", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    const u = await user();
    const g = await guild(u.userId);
    const entryId = randomUUID();
    await db.transaction(async (tx) => {
      const s = (await tileSeats(tx, req.matchId, g, 1, NOW))!;
      await claimLobbySeat(tx, s, { userId: u.userId, side: g, entryId }, NOW);
    });
    const res = await enterRaid(db, { matchId: req.matchId, entryId, userId: u.userId, loadoutId: "", atMs: 1000, targets: 0, bossAlive: false }, new Date(NOW));
    assert.equal(res.status, "accepted");
    assert.equal(res.side, g);
    const claim = await db.execute<{ expires_at: Date }>(sql`select expires_at from seat_claims where entry_id = ${entryId}`);
    assert.equal(new Date(claim.rows[0]!.expires_at).getTime(), NOW + SEAT.CLAIM_LINGER_MS);
    const e = await db.execute<{ world_id: string; tile_key: string; cycle_id: number }>(sql`select world_id, tile_key, cycle_id from raid_entries where entry_id = ${entryId}`);
    assert.deepEqual({ ...e.rows[0] }, { world_id: W, tile_key: T1A, cycle_id: req.cycleId });
    const home = await db.execute<{ home_server_id: string }>(sql`select home_server_id from guilds where id = ${g}`);
    assert.equal(home.rows[0]!.home_server_id, W);
  });

  test("the free kit from level 5: ENTRY.FREE_KIT_LIMIT entries per sliding window, then entry_limit with the wait", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    const vet = await user(undefined, ENTRY.FREE_KIT_LIMIT.MIN_LEVEL);
    const young = await user(undefined, ENTRY.FREE_KIT_LIMIT.MIN_LEVEL - 1);
    for (const u of [vet, young]) {
      for (let i = 0; i < ENTRY.FREE_KIT_LIMIT.MAX; i++) {
        await addEntry({ matchId: randomUUID(), userId: u.userId, tileKey: T1A, cycle: req.cycleId, status: "exited", createdAt: NOW - (40 - i) * MIN });
      }
    }
    const enter = (u: string) => enterRaid(db, { matchId: req.matchId, entryId: randomUUID(), userId: u, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW));
    const no = await enter(vet.userId);
    assert.equal(no.status, "rejected");
    assert.equal(no.reason, "entry_limit");
    assert.equal(no.waitMs, ENTRY.FREE_KIT_LIMIT.WINDOW_MS - 40 * MIN + 0 * MIN);
    assert.equal((await enter(young.userId)).status, "accepted");
  });

  test("without a live claim the seat is checked again: a full T1 refuses tile_full", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    await beat(req.matchId, T1A, req.cycleId, { seatHolders: SEAT.CAP.T1_LOBBY });
    const u = await user();
    const res = await enterRaid(db, { matchId: req.matchId, entryId: randomUUID(), userId: u.userId, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW));
    assert.equal(res.reason, "tile_full");
  });
});

describe("hex join", () => {
  test("an old client is told to update; Auto lands on an open T1 room with a signed hex ticket and a claim; a rejoin keeps the room", async () => {
    await boot();
    const rooms = new Map<string, ShardOpenRequest>();
    for (const k of [T1A, T1B]) rooms.set(k, (await openRoom(k)).req);
    // The server leaves `starting` with its first room heartbeat.
    await beat(rooms.get(T1A)!.matchId, T1A, rooms.get(T1A)!.cycleId);
    const u = await user();
    const old = await hexJoin(db, u, { protocolV: PROTOCOL_V - 1 }, NOW);
    assert.ok(!old.ok && old.status === 426 && old.body.error === "update_required");
    const r = await hexJoin(db, u, { server: W, protocolV: PROTOCOL_V }, NOW);
    assert.ok(r.ok, JSON.stringify(!r.ok && r.body));
    const open = lobbyEntryTiles(await levelSource(db, W), NOW, L);
    assert.ok(open.includes(r.body.hex!.tileKey));
    const room = rooms.get(r.body.hex!.tileKey)!;
    assert.equal(r.body.matchId, room.matchId);
    assert.equal(r.body.hex!.mapId, room.mapId);
    assert.equal(r.body.hex!.hostPath, "/h1");
    assert.equal(r.body.ticket.worldId, W);
    assert.equal(r.body.ticket.tileKey, r.body.hex!.tileKey);
    assert.equal(r.body.ticket.protoV, PROTOCOL_V);
    assert.ok(sigOk(r.body.ticket));
    const claims = await db.execute<{ n: number }>(sql`select count(*)::int as n from seat_claims where user_id = ${u.userId} and kind = 'lobby'`);
    assert.equal(claims.rows[0]!.n, 1);
    const picked = await db.execute<{ world_server: string }>(sql`select world_server from users where id = ${u.userId}`);
    assert.equal(picked.rows[0]!.world_server, W);
    // The admission makes it an entry; the next PLAY is a rejoin of that room.
    await enterRaid(db, { matchId: room.matchId, entryId: r.body.ticket.entryId!, userId: u.userId, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW));
    const again = await hexJoin(db, u, { protocolV: PROTOCOL_V }, NOW);
    assert.ok(again.ok && again.body.rejoin && again.body.matchId === room.matchId && again.body.hex!.tileKey === r.body.hex!.tileKey);
    // Not a T1 → bad_tile.
    const other = await user();
    const bad = await hexJoin(db, other, { server: W, tile: T2, protocolV: PROTOCOL_V }, NOW);
    assert.ok(!bad.ok && bad.body.error === "bad_tile");
  });

  test("a party lands together: the first PLAY holds the drop's seats, the mate follows to the same room and takes one", async () => {
    await boot();
    const rooms = new Map<string, ShardOpenRequest>();
    for (const k of [T1A, T1B]) rooms.set(k, (await openRoom(k)).req);
    await beat(rooms.get(T1A)!.matchId, T1A, rooms.get(T1A)!.cycleId);
    const [lead, mate] = [await user(), await user()];
    const p = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${lead.userId}) returning id`);
    await db.execute(sql`insert into party_members (user_id, party_id) values (${lead.userId}, ${p.rows[0]!.id}), (${mate.userId}, ${p.rows[0]!.id})`);
    const a = await hexJoin(db, lead, { server: W, protocolV: PROTOCOL_V }, NOW);
    assert.ok(a.ok, JSON.stringify(!a.ok && a.body));
    assert.ok(a.body.party?.dropId);
    const held = async () =>
      (await db.execute<{ kind: string; seats: number }>(sql`select kind, seats from seat_claims order by kind, created_at`)).rows.map((r) => [r.kind, r.seats]);
    assert.deepEqual(await held(), [["lobby", 1], ["party", 1]]);
    const b = await hexJoin(db, mate, { protocolV: PROTOCOL_V }, NOW);
    assert.ok(b.ok, JSON.stringify(!b.ok && b.body));
    assert.equal(b.body.matchId, a.body.matchId);
    assert.equal(b.body.ticket.dropId, a.body.ticket.dropId);
    assert.deepEqual(await held(), [["lobby", 1], ["lobby", 1], ["party", 0]]);
  });

  test("in a party the leader picks the tile (HW §8.3, §12.2): a member's PLAY starts the drop on the leader's pick, its own tile is ignored", async () => {
    // A minute from now with both T1 lobbies open (sector A: at most one closes at a time).
    let t = NOW;
    while (lobbyEntryTiles({ levels: [] }, t, L).length < 2) t += MIN;
    await boot(t);
    const rooms = new Map<string, ShardOpenRequest>();
    for (const k of [T1A, T1B]) rooms.set(k, (await openRoom(k, t)).req);
    // Auto would take T1B (more people); the leader picks T1A.
    await beat(rooms.get(T1B)!.matchId, T1B, rooms.get(T1B)!.cycleId, { seatHolders: 5, at: t });
    const [lead, mate, third] = [await user(), await user(), await user()];
    for (const u of [lead, mate, third]) await veteran(u.userId);
    const p = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${lead.userId}) returning id`);
    const pid = p.rows[0]!.id;
    await db.execute(sql`insert into party_members (user_id, party_id) values (${lead.userId}, ${pid}), (${mate.userId}, ${pid}), (${third.userId}, ${pid})`);
    // Only the leader sets the pick, and only a T1 of the layout.
    assert.deepEqual(await partyAction(db, mate.userId, "tile", { tile: T1A }, t), { ok: false, code: "not_leader" });
    assert.deepEqual(await partyAction(db, lead.userId, "tile", { tile: T2 }, t), { ok: false, code: "bad_body" });
    assert.equal(parsePartyTile("9,9"), null);
    assert.equal(parsePartyTile("auto"), "auto");
    assert.ok((await partyAction(db, lead.userId, "tile", { tile: T1A }, t)).ok);
    assert.equal(await partyDropTile(db, pid), T1A);
    assert.equal((await getPartyState(db, mate.userId, t)).party?.tile, T1A, "members see `Leader: <tile>`");
    // The mate presses PLAY first and asks for T1B: the drop starts on the leader's pick.
    const a = await hexJoin(db, mate, { server: W, tile: T1B, protocolV: PROTOCOL_V }, t);
    assert.ok(a.ok, JSON.stringify(!a.ok && a.body));
    assert.equal(a.body.hex!.tileKey, T1A);
    assert.ok(a.body.party?.dropId);
    const b = await hexJoin(db, lead, { protocolV: PROTOCOL_V }, t);
    assert.ok(b.ok && b.body.matchId === a.body.matchId, "the leader follows the drop");
    // A new leader starts from Auto; the old pick is gone.
    assert.ok((await partyAction(db, lead.userId, "lead", { nickname: third.nickname }, t)).ok);
    assert.equal(await partyDropTile(db, pid), null);
    assert.equal((await getPartyState(db, mate.userId, t)).party?.tile, null);
    // Solo (no party): the body's tile is the player's own choice.
    const solo = await user();
    await veteran(solo.userId);
    const s = await hexJoin(db, solo, { server: W, tile: T1A, protocolV: PROTOCOL_V }, t);
    assert.ok(s.ok && s.body.hex!.tileKey === T1A);
  });

  test("pickLobbyTile: Auto prefers guildmates, then people, then time; first raids go where someone is", () => {
    const long = TILE.AUTO_PICK_MIN_LEFT_MS + MIN;
    const cands = [
      { key: "a", held: 2, msLeft: long, guildmates: 0 },
      { key: "b", held: 9, msLeft: long, guildmates: 0 },
      { key: "c", held: 1, msLeft: long + 10 * MIN, guildmates: 1 },
      { key: "d", held: 0, msLeft: long + 20 * MIN, guildmates: 0 },
      { key: "e", held: 20, msLeft: TILE.AUTO_PICK_MIN_LEFT_MS - MIN, guildmates: 3 },
    ];
    assert.deepEqual(pickLobbyTile(cands, { tile: "auto", firstRaid: false, need: 1 }), { key: "c" });
    assert.deepEqual(pickLobbyTile(cands.map((c) => ({ ...c, guildmates: 0 })), { tile: "auto", firstRaid: false, need: 1 }), { key: "b" });
    // First raid: the smallest load bucket ≥ 1 (a and c: Quiet), then the most time left.
    assert.deepEqual(pickLobbyTile(cands, { tile: "auto", firstRaid: true, need: 1 }), { key: "c" });
    assert.deepEqual(pickLobbyTile(cands.filter((c) => c.key !== "c"), { tile: "auto", firstRaid: true, need: 1 }), { key: "a" });
    assert.deepEqual(pickLobbyTile(cands, { tile: "e", firstRaid: false, need: 1 }), { key: "e" });
    assert.deepEqual(pickLobbyTile(cands, { tile: "e", firstRaid: false, need: 5 }), { error: "tile_full" });
    assert.deepEqual(pickLobbyTile(cands, { tile: "zz", firstRaid: false, need: 1 }), { error: "tile_closed" });
    assert.deepEqual(pickLobbyTile([], { tile: "auto", firstRaid: false, need: 1 }), { error: "tile_closed" });
  });
});

describe("the paid T2 extract", () => {
  test("flares cost 800 → 1 200 → 1 600 in a UTC day and 800 again after 00:00; a replay pays nothing", async () => {
    const u = await user();
    await db.execute(sql`update users set credits = 10000 where id = ${u.userId}`);
    const day = Math.floor(NOW / DAY) * DAY;
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const prices: number[] = [];
    for (const id of ids) {
      const r = await buyFlare(db, u.userId, id, day + 10 * 3_600_000);
      assert.ok(r.ok && r.applied);
      prices.push(r.price);
    }
    assert.deepEqual(prices, [800, 1200, 1600]);
    const replay = await buyFlare(db, u.userId, ids[0]!, day + 11 * 3_600_000);
    assert.ok(replay.ok && !replay.applied && replay.price === 800);
    const next = await buyFlare(db, u.userId, randomUUID(), day + DAY + MIN);
    assert.ok(next.ok && next.price === 800);
    const stack = await db.execute<{ qty: number }>(sql`select qty from stash_stacks where user_id = ${u.userId} and def_id = ${EVAC_FLARE_DEF}`);
    assert.equal(stack.rows[0]!.qty, 4);
    const cr = await db.execute<{ credits: number }>(sql`select credits from users where id = ${u.userId}`);
    assert.equal(Number(cr.rows[0]!.credits), 10000 - 800 - 1200 - 1600 - 800);
    const poor = await user();
    await db.execute(sql`update users set credits = 100 where id = ${poor.userId}`);
    assert.deepEqual(await buyFlare(db, poor.userId, randomUUID(), NOW), { ok: false, code: "insufficient_credits", price: 800 });
  });

  test("EVAC.PAID_PER_CYCLE paid extracts per tile cycle: the 5th of 5 parallel channels is refused, a retry counts once, a reopen keeps the count", async () => {
    await boot();
    const { req } = await openRoom(T2);
    const chans = await Promise.all(
      Array.from({ length: EVAC.PAID_PER_CYCLE + 1 }, async () => {
        const u = await user();
        const entryId = await addEntry({ matchId: req.matchId, userId: u.userId, tileKey: T2, cycle: req.cycleId });
        return { matchId: req.matchId, entryId, userId: u.userId, useId: randomUUID() };
      }),
    );
    const res = await Promise.all(chans.map((c) => useEvac(db, c, NOW)));
    assert.equal(res.filter((r) => r.status === "ok").length, EVAC.PAID_PER_CYCLE, JSON.stringify(res));
    assert.equal(res.filter((r) => r.status === "used_up").length, 1);
    assert.deepEqual(res.filter((r) => r.status === "ok").map((r) => r.left).sort(), [0, 1, 2, 3]);
    assert.equal(await evacLeft(db, W, T2, req.cycleId), 0);
    // The host's retries after a lost answer (same useId): an ok channel stays ok and counts nothing more; the refused stays refused.
    const ok = chans[res.findIndex((r) => r.status === "ok")]!;
    const no = chans[res.findIndex((r) => r.status === "used_up")]!;
    assert.deepEqual(await Promise.all([useEvac(db, ok, NOW), useEvac(db, ok, NOW)]), [{ status: "ok", left: 0 }, { status: "ok", left: 0 }]);
    assert.deepEqual(await useEvac(db, no, NOW), { status: "used_up", left: 0 });
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from tile_evac_uses`);
    assert.equal(n.rows[0]!.n, EVAC.PAID_PER_CYCLE);
    const re = await openTileRoom(db, openReq(T2, NOW, { reopen: 1 }), new Date(NOW));
    assert.ok(re.ok && re.body.evacLeft === 0);
    // A stranger's entry, an unknown room, a use id of another channel get nothing.
    assert.equal((await useEvac(db, { matchId: req.matchId, entryId: randomUUID(), userId: randomUUID(), useId: randomUUID() }, NOW)).status, "unknown");
    assert.equal((await useEvac(db, { ...no, useId: ok.useId }, NOW)).status, "unknown", "another channel's use id");
    assert.equal((await useEvac(db, { ...ok, userId: no.userId }, NOW)).status, "unknown", "the right use id and entry, another user");
  });

  test("only a T2 room has the paid extract: a T1 room answers unknown and counts nothing", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    const u = await user();
    const entryId = await addEntry({ matchId: req.matchId, userId: u.userId, tileKey: T1A, cycle: req.cycleId });
    assert.deepEqual(await useEvac(db, { matchId: req.matchId, entryId, userId: u.userId, useId: randomUUID() }, NOW), { status: "unknown", left: 0 });
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from tile_evac_uses`);
    assert.equal(n.rows[0]!.n, 0);
  });
});

describe("parallel entries under the room lock (HW §7.4)", () => {
  /** A T1 whose lobby entry is open now, its room registered and heartbeating `held` seats; the server open. */
  async function openT1(held: number) {
    await boot();
    const key = lobbyEntryTiles(await levelSource(db, W), NOW, L)[0]!;
    assert.ok(key, "a T1 takes lobby entries now");
    const { req } = await openRoom(key);
    await beat(req.matchId, key, req.cycleId, { seatHolders: held });
    return { key, req };
  }

  test("parallel hex joins on one T1 never pass SEAT.CAP.T1_LOBBY; the granted tickets all enter, later enters without a claim are refused", async () => {
    const { key, req } = await openT1(SEAT.CAP.T1_LOBBY - 4);
    const us = await Promise.all(Array.from({ length: 10 }, () => user()));
    const joins = await Promise.all(us.map((u) => hexJoin(db, u, { server: W, tile: key, protocolV: PROTOCOL_V }, NOW)));
    const granted = joins.flatMap((j, i) => (j.ok ? [{ u: us[i]!, ticket: j.body.ticket }] : []));
    assert.equal(granted.length, 4, JSON.stringify(joins.filter((j) => !j.ok).map((j) => !j.ok && j.body.error)));
    assert.ok(joins.every((j) => j.ok || j.body.error === "tile_full"));
    const claims = await db.execute<{ n: number }>(sql`select coalesce(sum(seats), 0)::int as n from seat_claims where match_id = ${req.matchId}`);
    assert.equal(claims.rows[0]!.n, 4);
    // The admissions of the granted tickets, in parallel: every one enters (its claim lingers).
    const enters = await Promise.all(
      granted.map((g) => enterRaid(db, { matchId: req.matchId, entryId: g.ticket.entryId!, userId: g.u.userId, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW))),
    );
    assert.deepEqual(enters.map((e) => e.status), ["accepted", "accepted", "accepted", "accepted"]);
    // Entries without a claim (a ticket past its TTL), in parallel: the tile is full.
    const late = await Promise.all(Array.from({ length: 3 }, () => user()));
    const refused = await Promise.all(
      late.map((u) => enterRaid(db, { matchId: req.matchId, entryId: randomUUID(), userId: u.userId, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW))),
    );
    assert.deepEqual(refused.map((e) => e.reason), ["tile_full", "tile_full", "tile_full"]);
    // tile_full_denied{tile, side, reason}: 6 lobby joins + 3 enters, all solo sides.
    const m = await worldMetricCounts(db, "tile_full_denied", NOW);
    assert.equal(m[metricLabels({ tile: `${W}:${key}`, side: "solo", reason: "tile_full" })], 9);
  });

  test("parallel entries on a T2 room without claims: one side never passes its quota, the room never passes SEAT.CAP", async () => {
    await boot();
    const { req } = await openRoom(T2);
    await beat(req.matchId, T2, req.cycleId, { seatHolders: 0 });
    const lead = await user();
    const g = await guild(lead.userId, "QQ");
    const members = [lead, ...(await Promise.all(Array.from({ length: sideSeatCap(2) + 3 }, () => user())))];
    for (const m of members.slice(1)) await db.execute(sql`insert into guild_members (user_id, guild_id, role) values (${m.userId}, ${g}, 'member')`);
    const enter = (u: string) => enterRaid(db, { matchId: req.matchId, entryId: randomUUID(), userId: u, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW));
    const mine = await Promise.all(members.map((m) => enter(m.userId)));
    assert.equal(mine.filter((r) => r.status === "accepted").length, sideSeatCap(2));
    assert.ok(mine.filter((r) => r.status === "rejected").every((r) => r.reason === "side_full"));
    const solo = await Promise.all(Array.from({ length: SEAT.CAP[2] }, () => user()));
    const theirs = await Promise.all(solo.map((u) => enter(u.userId)));
    assert.equal(theirs.filter((r) => r.status === "accepted").length, SEAT.CAP[2] - sideSeatCap(2));
    assert.ok(theirs.filter((r) => r.status === "rejected").every((r) => r.reason === "tile_full"));
    const m = await worldMetricCounts(db, "tile_full_denied", NOW);
    assert.equal(m[metricLabels({ tile: `${W}:${T2}`, side: g, reason: "side_full" })], members.length - sideSeatCap(2));
  });

  test("the lobby claim and the entry count the same side: a guildless player in a guild's party is that guild's", async () => {
    const { key, req } = await openT1(0);
    const [lead, mate] = [await user(), await user()];
    const g = await guild(lead.userId, "PQ");
    const p = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${lead.userId}) returning id`);
    await db.execute(sql`insert into party_members (user_id, party_id) values (${lead.userId}, ${p.rows[0]!.id}), (${mate.userId}, ${p.rows[0]!.id})`);
    const j = await hexJoin(db, mate, { server: W, tile: key, protocolV: PROTOCOL_V }, NOW);
    assert.ok(j.ok, JSON.stringify(!j.ok && j.body));
    const c = await db.execute<{ side: string }>(sql`select side from seat_claims where user_id = ${mate.userId} and kind = 'lobby'`);
    assert.equal(c.rows[0]!.side, g, "the party's guild, not u:<id>");
    const e = await enterRaid(db, { matchId: req.matchId, entryId: j.body.ticket.entryId!, userId: mate.userId, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW));
    assert.equal(e.side, g);
  });

  test("entry_limit_hit{level}: the free-kit refusals of the hex join and of raids/enter are counted by level", async () => {
    const { key, req } = await openT1(0);
    const vet = await user(undefined, ENTRY.FREE_KIT_LIMIT.MIN_LEVEL + 2);
    for (let i = 0; i < ENTRY.FREE_KIT_LIMIT.MAX; i++) {
      await addEntry({ matchId: randomUUID(), userId: vet.userId, tileKey: key, cycle: req.cycleId, status: "exited", createdAt: NOW - (20 - i) * MIN });
    }
    const j = await hexJoin(db, vet, { server: W, tile: key, protocolV: PROTOCOL_V }, NOW);
    assert.ok(!j.ok && j.body.error === "entry_limit");
    const e = await enterRaid(db, { matchId: req.matchId, entryId: randomUUID(), userId: vet.userId, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW));
    assert.equal(e.reason, "entry_limit");
    assert.deepEqual(await worldMetricCounts(db, "entry_limit_hit", NOW), { [`level=${ENTRY.FREE_KIT_LIMIT.MIN_LEVEL + 2}`]: 2 });
  });
});

describe("home server", () => {
  test("leader only; every BASE.HOME_SERVER.CHANGE_EVERY_DAYS days; only to an old and busy server; frozen from the roster lock", async () => {
    await boot();
    await db.execute(sql`insert into world_servers (id, name, layout_id, status, hosts, sort, created_at, opened_at)
      values ('eu2', 'EU-2', 's1a', 'open', 1, 1, ${new Date(NOW - 3 * DAY)}, ${new Date(NOW - 3 * DAY)})`);
    await db.execute(sql`update world_servers set status = 'open', opened_at = ${new Date(NOW - 30 * DAY)} where id = ${W}`);
    const lead = await user();
    const g = await guild(lead.userId);
    const mate = await user();
    await db.execute(sql`insert into guild_members (user_id, guild_id, role) values (${mate.userId}, ${g}, 'member')`);
    const endsFar = NOW + 60 * DAY;
    assert.deepEqual(await setHomeServer(db, mate.userId, W, NOW, endsFar), { ok: false, code: "not_leader" });
    assert.deepEqual(await setHomeServer(db, lead.userId, "eu2", NOW, endsFar), { ok: false, code: "server_young" });
    assert.deepEqual(await setHomeServer(db, lead.userId, W, NOW, endsFar), { ok: false, code: "server_quiet" });
    // A busy day on eu1: ≥ MIN_ACTIVE_FILL active.
    const active = Math.ceil(BASE.HOME_SERVER.MIN_ACTIVE_FILL * SERVER.CAPACITY);
    for (let i = 0; i < 10; i++) {
      await db.execute(sql`insert into world_fill_samples (world_id, at, fill, held, cap, active, load) values (${W}, ${new Date(NOW - i * MIN)}, 0.5, 1, 2, ${active}, 1)`);
    }
    assert.deepEqual(await setHomeServer(db, lead.userId, W, NOW, endsFar), { ok: true, serverId: W });
    await db.execute(sql`update world_servers set opened_at = ${new Date(NOW - 30 * DAY)} where id = 'eu2'`);
    for (let i = 0; i < 10; i++) {
      await db.execute(sql`insert into world_fill_samples (world_id, at, fill, held, cap, active, load) values ('eu2', ${new Date(NOW - i * MIN)}, 0.5, 1, 2, ${active}, 1)`);
    }
    const soon = await setHomeServer(db, lead.userId, "eu2", NOW + DAY, endsFar);
    assert.ok(!soon.ok && soon.code === "too_soon" && soon.retryAt === NOW + BASE.HOME_SERVER.CHANGE_EVERY_DAYS * DAY);
    const lockAt = endsFar - SEASON_RULES.ROSTER_LOCK_DAYS * DAY;
    assert.deepEqual(await setHomeServer(db, lead.userId, "eu2", lockAt + MIN, endsFar), { ok: false, code: "frozen" });
  });
});

describe("the world map, party/where, servers", () => {
  test("party/where lists only the caller's party mates and their tiles", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    const [a, b, c] = [await user("alpha"), await user("bravo"), await user("charlie")];
    const p = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${a.userId}) returning id`);
    await db.execute(sql`insert into party_members (user_id, party_id) values (${a.userId}, ${p.rows[0]!.id}), (${b.userId}, ${p.rows[0]!.id})`);
    await addEntry({ matchId: req.matchId, userId: b.userId, tileKey: T1A, cycle: req.cycleId });
    await addEntry({ matchId: req.matchId, userId: c.userId, tileKey: T1A, cycle: req.cycleId });
    assert.deepEqual(await partyWhere(db, a.userId, NOW), { members: [{ nick: "bravo", k: T1A }] });
    assert.deepEqual(await partyWhere(db, c.userId, NOW), { members: [] });
  });

  test("the public world map memo keeps only real servers and stays bounded (unknown ids are never stored)", async () => {
    await boot();
    const before = worldHexMemoSize();
    for (let i = 0; i < 200; i++) assert.equal(await worldHexMemo(db, `zz${i}`, NOW + i), null);
    assert.equal(worldHexMemoSize(), before, "200 unknown ids add nothing");
    const a = await worldHexMemo(db, W, NOW);
    assert.equal(a?.serverId, W);
    assert.ok(worldHexMemoSize() >= 1 && worldHexMemoSize() <= 32);
    assert.equal(await worldHexMemo(db, W, NOW + 1), a, "memoised within WORLD_MAP.HEX_MEMO_MS");
  });

  test("the world map: open tiles by the level, the T2 paid extracts, load buckets; the picker", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    await beat(req.matchId, T1A, req.cycleId, { seatHolders: 30 });
    const dto = (await worldHex(db, W, NOW))!;
    assert.equal(dto.tiles.length, L.tiles.length);
    const core = new Set(tilesAtLevel(0, L));
    for (const t of dto.tiles) assert.equal(t.open, core.has(t.k));
    const a = dto.tiles.find((t) => t.k === T1A)!;
    assert.equal(a.load, 4);
    assert.equal(dto.players, 30);
    assert.deepEqual(dto.tiles.find((t) => t.k === T2)!.evac, { left: 0, max: EVAC.PAID_PER_CYCLE });
    assert.equal(dto.tiles.find((t) => L.byKey.get(t.k)!.tier === 3 && !core.has(t.k))!.entry, null);
    const list = await serverList(db, NOW);
    assert.deepEqual(list.map((s) => [s.id, s.status, s.players]), [[W, "open", 30]]);
  });

  test("selectServer: in_raid pins the gear's server, a party member follows the leader, a full server refuses", async () => {
    await boot();
    await db.execute(sql`insert into world_servers (id, name, layout_id, status, hosts, sort) values ('eu2', 'EU-2', 's1a', 'open', 1, 1)`);
    await boot(NOW, "eu2-h1").catch(() => undefined);
    const { req } = await openRoom(T1A);
    await beat(req.matchId, T1A, req.cycleId);
    const raider = await user();
    await addEntry({ matchId: req.matchId, userId: raider.userId, tileKey: T1A, cycle: req.cycleId });
    const r1 = await selectServer(db, raider.userId, "eu2", NOW);
    assert.ok(!r1.ok && r1.error === "in_raid" && r1.message === "Your gear is in a raid on EU-1");
    const lead = await user();
    const mate = await user();
    const p = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${lead.userId}) returning id`);
    await db.execute(sql`insert into party_members (user_id, party_id) values (${lead.userId}, ${p.rows[0]!.id}), (${mate.userId}, ${p.rows[0]!.id})`);
    assert.deepEqual(await selectServer(db, lead.userId, W, NOW), { ok: true, serverId: W });
    const r2 = await selectServer(db, mate.userId, "eu2", NOW);
    assert.ok(!r2.ok && r2.error === "party_elsewhere" && r2.serverId === W);
    await beat(req.matchId, T1A, req.cycleId, { seatHolders: SERVER.CAPACITY });
    const solo = await user();
    const r3 = await selectServer(db, solo.userId, W, NOW);
    assert.ok(!r3.ok && r3.error === "server_full" && r3.message === "Server is full — try EU-2");
  });
});

describe("void by heartbeat", () => {
  test("a tile room is voided SERVER.STALE_VOID_MS after its last heartbeat; without a heartbeat only after ends_at; a reopen supersedes", async () => {
    await boot();
    const { req: a } = await openRoom(T1A);
    const { req: b } = await openRoom(T1B);
    const ua = await user();
    const ea = await addEntry({ matchId: a.matchId, userId: ua.userId, tileKey: T1A, cycle: a.cycleId });
    await beat(a.matchId, T1A, a.cycleId, { at: NOW - SERVER.STALE_VOID_MS - MIN });
    const voided = await voidStale(db, new Date(NOW));
    assert.deepEqual(voided, [a.matchId]);
    const e = await db.execute<{ status: string }>(sql`select status from raid_entries where entry_id = ${ea}`);
    assert.equal(e.rows[0]!.status, "voided");
    assert.equal((await db.execute<{ status: string }>(sql`select status from raids where match_id = ${b.matchId}`)).rows[0]!.status, "running");
    // A crash reopen of B: the player's lazy void sees the old room superseded.
    const ub = await user();
    await addEntry({ matchId: b.matchId, userId: ub.userId, tileKey: T1B, cycle: b.cycleId });
    await beat(b.matchId, T1B, b.cycleId);
    assert.deepEqual(await voidStaleForUser(db, ub.userId, new Date(NOW)), []);
    assert.ok((await openTileRoom(db, openReq(T1B, NOW, { reopen: 1 }), new Date(NOW))).ok);
    assert.deepEqual(await voidStaleForUser(db, ub.userId, new Date(NOW)), [b.matchId]);
    // HW §5.5: both players hear `Server restarted — your gear is back in your stash` — the lobby (me/world) and a
    // rejoin attempt; the world map's plate of the empty reopen is `Restarted · looted`.
    for (const [u, k] of [[ua, T1A], [ub, T1B]] as const) {
      assert.deepEqual((await serverRestartOf(db, u.userId))?.tileKey, k);
      assert.equal((await meWorld(db, u.userId, NOW)).restarted?.tileKey, k);
      const rj = await hexJoin(db, u, { protocolV: PROTOCOL_V, rejoinOnly: true }, NOW);
      assert.ok(!rj.ok && rj.body.error === "not_on_map" && rj.body.message === SERVER_RESTARTED_LABEL, JSON.stringify(rj));
    }
    assert.equal(SERVER_RESTARTED_LABEL, "Server restarted — your gear is back in your stash");
    assert.equal(hexTilePlate({ open: true, closesAfterWipe: false, reopenEmpty: true }), "Restarted · looted");
    // An entry voided on its own (never materialized; the room runs on) is no restart.
    const { req: c } = await openRoom(T1A, NOW, { reopen: 1 });
    const uc = await user();
    await addEntry({ matchId: c.matchId, userId: uc.userId, tileKey: T1A, cycle: c.cycleId, status: "voided" });
    assert.equal(await serverRestartOf(db, uc.userId), null);
    assert.equal((await meWorld(db, uc.userId, NOW)).restarted, undefined);
    const rj = await hexJoin(db, uc, { protocolV: PROTOCOL_V, rejoinOnly: true }, NOW);
    assert.ok(!rj.ok && rj.body.message === "Your raider is no longer on the map.");
  });
});

describe("open levels and the world minute", () => {
  test("daily: up at once to what the last day earns, down only after DOWN_AFTER_DAYS midnights below", async () => {
    await boot(NOW - 10 * DAY);
    const midnight = Math.floor(NOW / DAY) * DAY;
    const fill = async (from: number, to: number, active: number) => {
      for (let t = from; t <= to; t += 30 * MIN) {
        await db.execute(sql`insert into world_fill_samples (world_id, at, fill, held, cap, active, load) values (${W}, ${new Date(t)}, 0, 0, 1, ${active}, 0) on conflict do nothing`);
      }
    };
    await fill(midnight - 7 * DAY, midnight, OPEN_LEVEL.LEVELS[2]!.minP75 + 1);
    const up = await recalcServerLevel(db, W, midnight + 5 * MIN);
    assert.deepEqual([up.from, up.to], [0, 2]);
    await db.execute(sql`delete from world_fill_samples`);
    await fill(midnight - 7 * DAY + DAY, midnight + 2 * DAY, 1);
    const day1 = await recalcServerLevel(db, W, midnight + DAY + 5 * MIN);
    assert.deepEqual([day1.from, day1.to], [2, 2], "one midnight on L2 is not enough");
    const day2 = await recalcServerLevel(db, W, midnight + 2 * DAY + 5 * MIN);
    assert.deepEqual([day2.from, day2.to], [2, 0]);
    const rows = await db.execute<{ source: string; level: number }>(sql`select source, level from world_tile_open where world_id = ${W} order by id`);
    assert.deepEqual(rows.rows.map((r) => [r.source, r.level]), [["init", 0], ["daily", 2], ["daily", 0]]);
  });

  test("rush: open tiles full for RUSH_HOLD_MS raise one level; the world minute samples once a minute and opens a new server when all are full", async () => {
    await boot(NOW - 3 * DAY);
    await recordLevelChange(db, { worldId: W, at: NOW - 2 * DAY, level: 1, source: "override", reason: "test" });
    for (let t = NOW - 12 * MIN; t <= NOW; t += MIN) {
      await db.execute(sql`insert into world_fill_samples (world_id, at, fill, held, cap, active, load) values (${W}, ${new Date(t)}, 0.8, 1, 1, 1, 1)`);
    }
    assert.deepEqual(await rushCheck(db, W, NOW), { from: 1, to: 2 });
    assert.deepEqual(await rushCheck(db, W, NOW + 1000), { from: 2, to: 2 }, "never two raises on the same samples");
    // The minute: one sample per server per minute (a second call in the same minute writes nothing).
    // Inside one minute whatever NOW is (a minute boundary between the two calls would give two samples).
    const later = Math.floor((NOW + 5 * MIN) / MIN) * MIN + 10_000;
    const m1 = await worldMinute(db, later);
    const m2 = await worldMinute(db, later + 1000);
    assert.equal(m1.samples, 1);
    assert.equal(m2.samples, 0);
    assert.equal(m1.opened, null);
    // Every server ≥ NEW_AT_FILL active for NEW_HOLD_MS → a new server, starting (the level plays no part, p. 242).
    await recordLevelChange(db, { worldId: W, at: later, level: 3, source: "override", reason: "test" });
    const busy = Math.ceil(SERVER.NEW_AT_FILL * SERVER.CAPACITY);
    const at = Math.floor((later + 20 * MIN) / MIN) * MIN;
    await db.execute(sql`delete from world_fill_samples`);
    for (let t = at - SERVER.NEW_HOLD_MS - 2 * MIN; t < at; t += MIN) {
      await db.execute(sql`insert into world_fill_samples (world_id, at, fill, held, cap, active, load) values (${W}, ${new Date(t)}, 0.9, 1, 1, ${busy}, ${busy})`);
    }
    // The minute's own sample counts the hosts' active sessions: one room reports them.
    const { req } = await openRoom(T1A, at);
    await beat(req.matchId, T1A, req.cycleId, { active: busy, at });
    const almost = await worldMinute(db, at + 1000);
    assert.equal(almost.opened, "eu2");
    const s = await db.execute<{ id: string; status: string }>(sql`select id, status from world_servers order by sort`);
    assert.deepEqual(s.rows.map((r) => [r.id, r.status]), [[W, "open"], ["eu2", "starting"]]);
  });

  test("the minute expires seat claims past their TTL", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    const u = await user();
    await db.transaction(async (tx) => {
      const s = (await tileSeats(tx, req.matchId, "x", 1, NOW))!;
      await claimLobbySeat(tx, s, { userId: u.userId, side: "x", entryId: randomUUID() }, NOW);
    });
    const m = await worldMinute(db, NOW + SEAT.LOBBY_CLAIM_TTL_MS + 1000);
    assert.equal(m.claimsExpired, 1);
    void users;
  });
});

describe("the world map's T1 entry, the feed lines, the level by hand, the status card", () => {
  test("a T1 is full on the map at SEAT.CAP.T1_LOBBY, where Drop here stops (not at the gate cap)", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    await beat(req.matchId, T1A, req.cycleId, { seatHolders: SEAT.CAP.T1_LOBBY - 1 });
    let t = (await worldHex(db, W, NOW))!.tiles.find((x) => x.k === T1A)!;
    assert.equal(t.full, false);
    await beat(req.matchId, T1A, req.cycleId, { seatHolders: SEAT.CAP.T1_LOBBY });
    t = (await worldHex(db, W, NOW))!.tiles.find((x) => x.k === T1A)!;
    assert.equal(t.full, true);
    assert.equal(t.load, 4);
    assert.ok(SEAT.CAP.T1_LOBBY < SEAT.CAP.T1_GATE);
  });

  test("server_opened: the first room heartbeat of a starting server posts `Server EU-1 is open` once, to every server", async () => {
    await boot();
    await db.execute(sql`insert into world_servers (id, name, layout_id, status, hosts, sort) values ('eu2', 'EU-2', 's1a', 'open', 1, 1)`);
    const { req } = await openRoom(T1A);
    const before = recentFeedPosts().length;
    await beat(req.matchId, T1A, req.cycleId);
    await beat(req.matchId, T1A, req.cycleId);
    const lines = recentFeedPosts().slice(before);
    assert.deepEqual(lines.map((l) => [l.kind, l.world, l.text]), [["server_opened", W, "Server EU-1 is open"]]);
    assert.deepEqual(new Set(lines[0]!.channels), new Set([`sys:${W}`, `g:${W}`, "sys:eu2", "g:eu2"]));
    // WP-14 published it (the first line of each channel waits for no gap), and the hosts' assignment relays it.
    for (const ch of [`sys:${W}`, `g:${W}`, "sys:eu2", "g:eu2"]) assert.deepEqual(await chatLines(ch), ["Server EU-1 is open"], ch);
    const a = await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest, feedAfter: 0 }, NOW);
    assert.ok(a.ok);
    assert.deepEqual(a.body.feed.lines.map((l) => [l.kind, l.text]), [["server_opened", "Server EU-1 is open"]]);
    assert.equal(a.body.feed.cursor, a.body.feed.lines[0]!.rev);
  });

  test("sector_closes: a lower level posts one line per sector losing tiles; the admin override keeps the changelog and the audit", async () => {
    await boot(NOW - 3 * DAY);
    assert.deepEqual(closingSectors(3, 2), ["B"]);
    assert.deepEqual(closingSectors(2, 1), ["C"]);
    assert.deepEqual(closingSectors(3, 1), ["B", "C"]);
    assert.deepEqual(closingSectors(1, 0), ["A"], "L1 → L0 closes the outer tiles of sector A");
    assert.deepEqual(closingSectors(0, 2), []);
    const admin = { id: (await user("vlad")).userId, nickname: "vlad" };
    const env = { WORLD_LEVEL_WRITERS: ` ${admin.id.toUpperCase()}, nope ,` };
    const up = await setWorldLevel(db, { serverId: W, level: 2, reason: "local run", by: admin.id, admin, now: NOW - DAY, seasonEndsAt: null, env });
    assert.deepEqual(up, { ok: true, serverId: W, from: 0, to: 2 });
    const before = recentFeedPosts().length;
    const down = await setWorldLevel(db, { serverId: W, level: 1, reason: "quiet", by: admin.id, admin, now: NOW, seasonEndsAt: null, env });
    assert.deepEqual(down, { ok: true, serverId: W, from: 2, to: 1 });
    assert.deepEqual(recentFeedPosts().slice(before).map((l) => [l.kind, l.text, l.channels]), [["sector_closes", "Sector C closes — low population", [`sys:${W}`]]]);
    assert.deepEqual(await chatLines(`sys:${W}`), ["Sector C closes — low population"], "WP-14's feed of the server");
    const rows = await db.execute<{ source: string; level: number; prev_level: number; reason: string; by: string | null }>(sql`
      select source, level, prev_level, reason, by from world_tile_open where world_id = ${W} order by id`);
    assert.deepEqual(rows.rows.map((r) => [r.source, r.prev_level, r.level, r.reason, r.by]), [["init", 0, 0, "server created", null], ["override", 0, 2, "local run", admin.id], ["override", 2, 1, "quiet", admin.id]]);
    const audit = await db.execute<{ action: string; target: string; old_value: number; new_value: number }>(sql`
      select action, target, old_value, new_value from admin_audit order by id`);
    assert.deepEqual(audit.rows.map((r) => [r.action, r.target, r.old_value, r.new_value]), [["world_level_set", `world_tile_open.${W}`, 0, 2], ["world_level_set", `world_tile_open.${W}`, 2, 1]]);
    // Only WORLD_LEVEL_WRITERS write (HW §4.2: Vlad's account): another admin, an empty list, no account.
    const other = { id: (await user("mod")).userId, nickname: "mod" };
    const refused = { ok: false, error: "not_writer", message: "Уровень меняет только аккаунт из WORLD_LEVEL_WRITERS (HW §4.2: аккаунт Влада)." };
    assert.deepEqual(await setWorldLevel(db, { serverId: W, level: 3, reason: "x", by: other.id, admin: other, now: NOW, seasonEndsAt: null, env }), refused);
    assert.deepEqual(await setWorldLevel(db, { serverId: W, level: 3, reason: "x", by: admin.id, admin, now: NOW, seasonEndsAt: null, env: {} }), refused);
    assert.deepEqual(await setWorldLevel(db, { serverId: W, level: 3, reason: "x", by: "", now: NOW, seasonEndsAt: null, env }), refused);
    assert.deepEqual([...worldLevelWriters(env)], [admin.id]);
    assert.equal(isWorldLevelWriter(other.id, env), false);
    // Refusals: the season's last days, an unknown server, a bad body.
    const end = NOW + (OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS - 1) * DAY;
    assert.equal((await setWorldLevel(db, { serverId: W, level: 3, reason: "x", by: admin.id, now: NOW, seasonEndsAt: end, env })).ok, false);
    assert.deepEqual(await setWorldLevel(db, { serverId: "eu9", level: 1, reason: "x", by: admin.id, now: NOW, seasonEndsAt: null, env }), { ok: false, error: "no_server", message: "Нет такого открытого сервера." });
    // The CLI's change (`--as` the writer, no admin): the changelog row names the writer, no audit row.
    assert.deepEqual(await setWorldLevel(db, { serverId: W, level: 2, reason: "cli run (cli)", by: admin.id, now: NOW + MIN, seasonEndsAt: null, env }), { ok: true, serverId: W, from: 1, to: 2 });
    assert.equal(parseWorldLevelBody({ serverId: W, level: 4, reason: "x" }), null);
    assert.equal(parseWorldLevelBody({ serverId: W, level: 1, reason: " " }), null);
    const list = await worldLevels(db, NOW);
    assert.deepEqual(list.map((s) => [s.serverId, s.level, s.changes.length]), [[W, 1, 4]]);
    assert.equal(list[0]!.changes[0]!.by, admin.id);
    assert.equal((await db.execute(sql`select 1 from admin_audit`)).rows.length, 2);
    // The public changelog for /season (HW §4.2): newest first, was → now, source, reason; no account ids.
    const log = await levelChangelog(db, W, NOW + MIN);
    assert.equal(log?.level, 2);
    assert.deepEqual(log!.changes.map((c) => [c.from, c.to, c.source, c.reason]), [
      [1, 2, "override", "cli run (cli)"],
      [2, 1, "override", "quiet"],
      [0, 2, "override", "local run"],
      [0, 0, "init", "server created"],
    ]);
    assert.ok(!JSON.stringify(log).includes(admin.id), "the writer's id stays private");
    assert.equal((await levelChangelog(db, W, NOW))!.changes.length, 3, "nothing from the future");
    assert.equal(await levelChangelog(db, "eu9", NOW), null);
  });

  test("the daily recalculation going down posts sector_closes after its commit", async () => {
    await boot(NOW - 10 * DAY);
    await recordLevelChange(db, { worldId: W, at: NOW - 5 * DAY, level: 1, source: "override", reason: "test" });
    const before = recentFeedPosts().length;
    assert.deepEqual(await announceLevelDrop(db, W, 1, 0, NOW), ["A"]);
    assert.deepEqual(await announceLevelDrop(db, W, 0, 1, NOW), []);
    assert.deepEqual(recentFeedPosts().slice(before).map((l) => l.text), ["Sector A closes — low population"]);
  });

  test("the status card in the hex world: servers, seats held, running rooms, the level", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    await openRoom(T2);
    await beat(req.matchId, T1A, req.cycleId, { seatHolders: 7 });
    const s = await hexWorldStatus(db, NOW);
    assert.equal(s.online, true);
    assert.equal(s.humans, 7);
    assert.equal(s.shards, 2);
    assert.equal(s.capacity, SERVER.CAPACITY);
    assert.equal(s.boss, null);
    assert.deepEqual(s.hex!.servers.map((x) => [x.id, x.status, x.players, x.level, x.rooms]), [[W, "open", 7, 0, 2]]);
  });
});

// ---------------------------------------------------------------- servers (HW §5.1–§5.3, Vlad: new only when all ≥ 90 %)

/** A world server `id` with its tiles (ensureWorld through its host's first poll), status `status`. */
async function server(id: string, status = "open") {
  const a = await hostAssignment(db, { host: `${id}-h1`, world: id, digest: META.worldDigest }, NOW);
  assert.ok(a.ok);
  await db.execute(sql`update world_servers set status = ${status} where id = ${id}`);
}

/** One world_fill_samples row a minute for `id` over [from, to] (minute-aligned), `active` sessions; upserts. */
async function samples(id: string, active: number, from: number, to: number) {
  await db.execute(sql`
    insert into world_fill_samples (world_id, at, fill, held, cap, active, load)
    select ${id}, g, 0.5, 1, 2, ${active}, ${active}
    from generate_series(${new Date(from)}::timestamptz, ${new Date(to)}::timestamptz, interval '1 minute') g
    on conflict (world_id, at) do update set active = excluded.active, load = excluded.load`);
}

async function statuses() {
  const r = await db.execute<{ id: string; status: string }>(sql`select id, status from world_servers order by sort, id`);
  return r.rows.map((x) => [x.id, x.status]);
}

/** economy_params `maintenance` as deploy/scripts/maintenance.sh writes it. */
async function maintenance(w: { bannerFrom: number; lobbyCloseAt: number; at: number }) {
  const v = JSON.stringify({
    at: new Date(w.at).toISOString(), bannerFrom: new Date(w.bannerFrom).toISOString(), lobbyCloseAt: new Date(w.lobbyCloseAt).toISOString(), note: "test",
  });
  await db.execute(sql`insert into economy_params (key, value) values ('maintenance', ${v}::jsonb) on conflict (key) do update set value = excluded.value`);
}

describe("servers: a new one, draining, the picker (HW §5.1–§5.3)", () => {
  const at0 = Math.floor(NOW / MIN) * MIN;
  const at = at0 + 10_000;
  const busy = Math.ceil(SERVER.NEW_AT_FILL * SERVER.CAPACITY);

  test("a new server only when every open server is ≥ NEW_AT_FILL active for NEW_HOLD_MS, on any open level; one at a time", async () => {
    await server(W);
    await server("eu2");
    const from = at0 - SERVER.NEW_HOLD_MS - 2 * MIN;
    await samples(W, busy, from, at0);
    await samples("eu2", busy - 1, from, at0);
    assert.equal((await worldMinute(db, at)).opened, null, "eu2 is under NEW_AT_FILL: no new server");
    // eu2 busy only for the last five minutes: short of NEW_HOLD_MS.
    await samples("eu2", busy, at0 - 5 * MIN, at0);
    assert.equal((await worldMinute(db, at + 1000)).opened, null, "eu2 busy for 5 of NEW_HOLD_MS minutes");
    // A gap in eu2's samples breaks the hold too.
    await samples("eu2", busy, from, at0);
    await db.execute(sql`delete from world_fill_samples where world_id = 'eu2' and at between ${new Date(at0 - 6 * MIN)} and ${new Date(at0 - 3 * MIN)}`);
    assert.equal((await worldMinute(db, at + 2000)).opened, null, "a 4-minute hole in eu2's samples");
    // Both busy over the hold: a new server, though both are on L0 (Vlad: the level is no condition, plan §5 p. 242).
    await samples("eu2", busy, from, at0);
    for (const id of [W, "eu2"]) assert.equal(openLevelAt(await levelSource(db, id), at), 0);
    const m = await worldMinute(db, at + 3000);
    assert.equal(m.opened, "eu3");
    assert.deepEqual(await statuses(), [[W, "open"], ["eu2", "open"], ["eu3", "starting"]]);
    const row = await db.execute<{ name: string; layout_id: string }>(sql`select name, layout_id from world_servers where id = 'eu3'`);
    assert.deepEqual({ ...row.rows[0] }, { name: worldServerName("eu3"), layout_id: "s1a" });
    // One at a time: while eu3 starts, no eu4; once open with nobody on it, eu3 is not ≥ 90 % and nothing opens.
    assert.equal((await worldMinute(db, at + 4000)).opened, null);
    await db.execute(sql`update world_servers set status = 'open' where id = 'eu3'`);
    assert.equal((await worldMinute(db, at + 5000)).opened, null);
    // A draining server is not "every open server": eu3 draining, eu1 and eu2 busy → eu4.
    await db.execute(sql`update world_servers set status = 'draining' where id = 'eu3'`);
    assert.equal((await worldMinute(db, at + 6000)).opened, "eu4");
  });

  test("draining: a server other than the first under DRAIN_FILL for DRAIN_HOLD_MS; the first never; a short or broken dip keeps it", async () => {
    for (const id of [W, "eu2", "eu3", "eu4"]) await server(id);
    const low = Math.ceil(SERVER.DRAIN_FILL * SERVER.CAPACITY) - 1;
    const from = at0 - SERVER.DRAIN_HOLD_MS - 2 * MIN;
    await samples(W, 0, from, at0);
    await samples("eu2", low, from, at0);
    await samples("eu3", low, at0 - SERVER.DRAIN_HOLD_MS + 30 * MIN, at0);
    await samples("eu4", low, from, at0);
    await samples("eu4", Math.ceil(SERVER.DRAIN_FILL * SERVER.CAPACITY), at0 - 3 * 60 * MIN, at0 - 3 * 60 * MIN);
    const m = await worldMinute(db, at);
    assert.deepEqual(m.draining, ["eu2"], "eu1 is the first; eu3 dipped for less than DRAIN_HOLD_MS; eu4 was at DRAIN_FILL once");
    assert.deepEqual(await statuses(), [[W, "open"], ["eu2", "draining"], ["eu3", "open"], ["eu4", "open"]]);
    const since = await db.execute<{ draining_since: Date | string }>(sql`select draining_since from world_servers where id = 'eu2'`);
    assert.equal(new Date(since.rows[0]!.draining_since).getTime(), at);
    // The picker shows it draining; nobody new picks or joins it.
    const list = await serverList(db, at);
    assert.equal(list.find((x) => x.id === "eu2")!.status, "draining");
    const u = await user();
    assert.deepEqual(await selectServer(db, u.userId, "eu2", at), { ok: false, status: 404, error: "no_server", message: "That server is not open." });
    assert.equal(recommendServer(list, "eu2", { guildmates: { eu2: 5 }, friends: {} }), W, "never recommended, even as home");
    // Already draining: the next minute does not touch it again.
    assert.deepEqual((await worldMinute(db, at + 1000)).draining, []);
  });

  test("recommendServer: home while it has room, else under NEW_AT_FILL with the most guildmates, then friends, then the first", () => {
    const S = (id: string, players: number, status: WorldServerDto["status"] = "open"): WorldServerDto =>
      ({ id, name: worldServerName(id), region: "EU", players, capacity: SERVER.CAPACITY, status });
    const none = { guildmates: {}, friends: {} };
    const ninety = SERVER.NEW_AT_FILL * SERVER.CAPACITY;
    assert.equal(recommendServer([S("eu1", 100), S("eu2", SERVER.CAPACITY - 1)], "eu2", none), "eu2", "home past 90 % but with room");
    assert.equal(recommendServer([S("eu1", 100), S("eu2", SERVER.CAPACITY, "full")], "eu2", none), "eu1", "home full");
    for (const st of ["starting", "draining", "maintenance"] as const) {
      assert.equal(recommendServer([S("eu1", 100), S("eu2", 0, st)], "eu2", none), "eu1", `home ${st}`);
    }
    assert.equal(recommendServer([S("eu1", 100), S("eu2", 200), S("eu3", 300)], null, { guildmates: { eu2: 1, eu3: 3 }, friends: { eu2: 9 } }), "eu3", "guildmates first");
    assert.equal(recommendServer([S("eu1", 100), S("eu2", 200)], null, { guildmates: { eu1: 2, eu2: 2 }, friends: { eu2: 1 } }), "eu2", "then friends");
    assert.equal(recommendServer([S("eu1", 100), S("eu2", 200)], null, none), "eu1", "then the first");
    assert.equal(recommendServer([S("eu1", ninety), S("eu2", 10)], null, { guildmates: { eu1: 9 }, friends: {} }), "eu2", "a server ≥ 90 % only when none is under");
    assert.equal(recommendServer([S("eu1", ninety), S("eu2", ninety + 10)], null, { guildmates: { eu2: 1 }, friends: {} }), "eu2", "all ≥ 90 %: still one with room");
    assert.equal(recommendServer([S("eu1", SERVER.CAPACITY, "full"), S("eu2", 0, "starting"), S("eu3", 0, "draining")], null, none), null);
  });

  test("serversMe: the pick, home, guildmates and friends by server, the recommendation; pinned by the raid, then by the party", async () => {
    await server(W);
    await server("eu2");
    const me = await user();
    const g = await guild(me.userId);
    const mates = [await user(), await user()];
    for (const m of mates) {
      await db.execute(sql`insert into guild_members (user_id, guild_id, role) values (${m.userId}, ${g}, 'member')`);
      await db.execute(sql`update users set world_server = 'eu2' where id = ${m.userId}`);
    }
    const friend = await user();
    const [lo, hi] = [me.userId, friend.userId].sort();
    await db.execute(sql`insert into friendships (user_lo, user_hi, requested_by, status) values (${lo}, ${hi}, ${me.userId}, 'accepted')`);
    await db.execute(sql`update users set world_server = ${W} where id = ${friend.userId}`);
    let dto = await serversMe(db, me.userId, NOW);
    assert.deepEqual(dto, { selected: null, recommended: "eu2", guildmates: { eu2: 2 }, friends: { [W]: 1 } });
    // The guild's home with room wins over the guildmates.
    await db.execute(sql`update guilds set home_server_id = ${W} where id = ${g}`);
    await db.execute(sql`update users set world_server = 'eu2' where id = ${me.userId}`);
    dto = await serversMe(db, me.userId, NOW);
    assert.equal(dto.home, W);
    assert.equal(dto.recommended, W);
    assert.equal(dto.selected, "eu2");
    assert.equal(dto.pinned, undefined);
    // In a party: a member is pinned to the leader's server, the leader is not.
    const lead = await user();
    await db.execute(sql`update users set world_server = ${W} where id = ${lead.userId}`);
    const p = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${lead.userId}) returning id`);
    await db.execute(sql`insert into party_members (user_id, party_id) values (${lead.userId}, ${p.rows[0]!.id}), (${me.userId}, ${p.rows[0]!.id})`);
    assert.deepEqual((await serversMe(db, me.userId, NOW)).pinned, { serverId: W, reason: "party" });
    assert.equal((await serversMe(db, lead.userId, NOW)).pinned, undefined);
    // Gear in a raid on eu2 pins there, before the party.
    const q = openReq(T1A, NOW, { serverId: "eu2-h1" });
    q.tile!.worldId = "eu2";
    assert.ok((await openTileRoom(db, q, new Date(NOW))).ok);
    await db.insert(raidEntries).values({
      entryId: randomUUID(), matchId: q.matchId, cycleId: q.cycleId, userId: me.userId, freeKit: true, status: "active", worldId: "eu2", tileKey: T1A,
    });
    assert.deepEqual((await serversMe(db, me.userId, NOW)).pinned, { serverId: "eu2", reason: "in_raid" });
  });

  test("nextServerId: the next number after the region's highest", () => {
    assert.equal(nextServerId([]), "eu1");
    assert.equal(nextServerId(["eu1"]), "eu2");
    assert.equal(nextServerId(["eu1", "eu3"]), "eu4", "a gap is never refilled");
    assert.equal(nextServerId(["eu2", "us7", "eu10x", "xeu9"]), "eu3", "other regions and malformed ids do not count");
    assert.equal(nextServerId(["eu1", "us1"], "us"), "us2");
  });
});

describe("maintenance in the hex world (HW §15 steps 1, 4, plan §5 p. 111, 115, 221)", () => {
  test("serverList: every server `maintenance` in closing and deploying, open before; selectServer refuses it", async () => {
    await server(W);
    await maintenance({ bannerFrom: NOW - 30 * MIN, lobbyCloseAt: NOW + 10 * MIN, at: NOW + 20 * MIN });
    assert.deepEqual((await serverList(db, NOW)).map((x) => x.status), ["open"], "announced: still open");
    assert.deepEqual((await serverList(db, NOW + 15 * MIN)).map((x) => x.status), ["maintenance"], "closing");
    assert.deepEqual((await serverList(db, NOW + 25 * MIN)).map((x) => x.status), ["maintenance"], "deploying");
    const u = await user();
    assert.deepEqual(await selectServer(db, u.userId, W, NOW + 15 * MIN), { ok: false, status: 404, error: "no_server", message: "That server is not open." });
    // A malformed row never closes the world.
    await db.execute(sql`update economy_params set value = '{"at": "soon"}'::jsonb where key = 'maintenance'`);
    assert.deepEqual((await serverList(db, NOW + 15 * MIN)).map((x) => x.status), ["open"]);
  });

  test("hexJoin: 503 `maintenance` to players in closing and deploying; an admin passes (the smoke test)", async () => {
    await boot();
    // A T1 that takes lobby entries now (T1A's own lobby closes for the last minutes of each of its cycles).
    const key = lobbyT1(NOW);
    const { req } = await openRoom(key);
    await beat(req.matchId, key, req.cycleId);
    const p = await user();
    for (const w of [
      { bannerFrom: NOW - 30 * MIN, lobbyCloseAt: NOW - 5 * MIN, at: NOW + 20 * MIN },
      { bannerFrom: NOW - 30 * MIN, lobbyCloseAt: NOW - 20 * MIN, at: NOW - 10 * MIN },
    ]) {
      await maintenance(w);
      const r = await hexJoin(db, p, { server: W, protocolV: PROTOCOL_V }, NOW);
      assert.ok(!r.ok && r.status === 503 && r.body.error === "maintenance", JSON.stringify(r));
      const claims = await db.execute<{ n: number }>(sql`select count(*)::int as n from seat_claims where user_id = ${p.userId}`);
      assert.equal(claims.rows[0]!.n, 0, "nothing claimed");
    }
    const admin = await user();
    await db.execute(sql`update users set role = 'admin' where id = ${admin.userId}`);
    const a = await hexJoin(db, admin, { server: W, protocolV: PROTOCOL_V }, NOW);
    assert.ok(a.ok, JSON.stringify(!a.ok && a.body));
    // Announced only: players join.
    await maintenance({ bannerFrom: NOW - 30 * MIN, lobbyCloseAt: NOW + 10 * MIN, at: NOW + 20 * MIN });
    const ok = await hexJoin(db, p, { server: W, protocolV: PROTOCOL_V }, NOW);
    assert.ok(ok.ok, JSON.stringify(!ok.ok && ok.body));
  });

  test("hexJoin in closing and deploying: a raider on a running tile room rejoins it (its signed ticket, nothing claimed); rejoinOnly with nothing on the map keeps not_on_map", async () => {
    await boot();
    const key = lobbyT1(NOW);
    const { req } = await openRoom(key);
    await beat(req.matchId, key, req.cycleId, { seatHolders: 1, active: 1 });
    const p = await user();
    const entryId = await addEntry({ matchId: req.matchId, userId: p.userId, tileKey: key, cycle: req.cycleId });
    const nobody = await user();
    for (const [phase, w] of [
      ["closing", { bannerFrom: NOW - 30 * MIN, lobbyCloseAt: NOW - 5 * MIN, at: NOW + 20 * MIN }],
      ["deploying", { bannerFrom: NOW - 30 * MIN, lobbyCloseAt: NOW - 20 * MIN, at: NOW - 10 * MIN }],
    ] as const) {
      await maintenance(w);
      assert.deepEqual((await serverList(db, NOW)).map((x) => x.status), ["maintenance"], phase);
      for (const rejoinOnly of [false, true]) {
        const r = await hexJoin(db, p, { server: W, protocolV: PROTOCOL_V, ...(rejoinOnly ? { rejoinOnly } : {}) }, NOW);
        assert.ok(r.ok, `${phase} ${rejoinOnly}: ${JSON.stringify(!r.ok && r.body)}`);
        assert.deepEqual(
          [r.body.rejoin, r.body.matchId, r.body.roomId, r.body.ticket.entryId, r.body.ticket.matchId, r.body.ticket.tileKey, r.body.hex?.tileKey],
          [true, req.matchId, req.roomId, entryId, req.matchId, key, key],
          phase,
        );
        assert.equal(r.body.wipeAt, req.endsAt);
        assert.ok(sigOk(r.body.ticket), "a ticket the host accepts");
      }
      const rj = await hexJoin(db, nobody, { protocolV: PROTOCOL_V, rejoinOnly: true }, NOW);
      assert.ok(!rj.ok && rj.status === 409 && rj.body.error === "not_on_map", `${phase}: ${JSON.stringify(rj)}`);
      assert.equal(!rj.ok && rj.body.message, "Your raider is no longer on the map.");
      const fresh = await hexJoin(db, nobody, { server: W, protocolV: PROTOCOL_V }, NOW);
      assert.ok(!fresh.ok && fresh.status === 503 && fresh.body.error === "maintenance", `${phase}: ${JSON.stringify(fresh)}`);
    }
    const n = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: number }>(q)).rows[0]!.n);
    assert.equal(await n(sql`select count(*)::int as n from seat_claims where user_id in (${p.userId}, ${nobody.userId})`), 0, "a rejoin claims no seat");
    assert.equal(await n(sql`select count(*)::int as n from raid_entries where user_id in (${p.userId}, ${nobody.userId})`), 1, "and makes no entry");
  });

  test("cancel (the row removed): the server list, the assignment and the hex lobby open again", async () => {
    await boot();
    const key = lobbyT1(NOW);
    const { req } = await openRoom(key);
    await beat(req.matchId, key, req.cycleId);
    const p = await user();
    await maintenance({ bannerFrom: NOW - 30 * MIN, lobbyCloseAt: NOW - 5 * MIN, at: NOW + 20 * MIN });
    assert.deepEqual((await serverList(db, NOW)).map((x) => x.status), ["maintenance"]);
    assert.equal((await boot()).maintenance, "closing");
    const shut = await hexJoin(db, p, { server: W, protocolV: PROTOCOL_V }, NOW);
    assert.ok(!shut.ok && shut.status === 503 && shut.body.error === "maintenance", JSON.stringify(shut));
    // maintenance.sh cancel deletes the row (flags.ts reads it uncached: the next request sees it).
    await db.execute(sql`delete from economy_params where key = 'maintenance'`);
    assert.deepEqual((await serverList(db, NOW)).map((x) => x.status), ["open"]);
    assert.equal((await boot()).maintenance, "none");
    const ok = await hexJoin(db, p, { server: W, protocolV: PROTOCOL_V }, NOW);
    assert.ok(ok.ok && !ok.body.rejoin, JSON.stringify(!ok.ok && ok.body));
    assert.equal(ok.body.matchId, req.matchId);
  });

  test("world minute: the window's feed line once, to every server's feed and Global, from bannerFrom until the switch; none after cancel (HW §15 step 1)", async () => {
    await server(W);
    await db.execute(sql`insert into world_servers (id, name, layout_id, status, hosts, sort) values ('eu2', 'EU-2', 's1a', 'open', 1, 1)`);
    const lines = async () =>
      (await db.execute<{ channel: string; body: string; state: string }>(sql`
        select channel, body, state from chat_messages where kind = 'feed' and meta->>'feed' = 'maintenance' order by channel`)).rows;
    const at = Math.floor(NOW / MIN) * MIN + 30 * HOUR_MS;
    const w = { bannerFrom: at - 24 * HOUR_MS, lobbyCloseAt: at - 55 * MIN, at };
    // Stored more than 24 h ahead: nothing yet.
    await maintenance(w);
    assert.equal((await worldMinute(db, w.bannerFrom - MIN)).maintenanceFeed, false);
    assert.equal((await lines()).length, 0);
    // From bannerFrom: one line per channel, published; the next minutes add nothing (no «×2» merge).
    // The exact wording is pinned in shared (chat.test.ts, spec-labels.test.ts); `at` follows the test clock.
    const text = feedText("maintenance", maintenanceFeedFields(at, w.lobbyCloseAt));
    assert.match(text, /^Update on [A-Z][a-z]{2} \d{1,2} at \d{2}:\d{2} UTC: new drops close at ([A-Z][a-z]{2} \d{1,2} )?\d{2}:\d{2} UTC$/);
    assert.equal((await worldMinute(db, w.bannerFrom + MIN)).maintenanceFeed, true);
    assert.equal((await worldMinute(db, w.bannerFrom + 2 * MIN)).maintenanceFeed, false);
    assert.equal((await worldMinute(db, w.lobbyCloseAt + MIN)).maintenanceFeed, false, "closing: already announced");
    assert.deepEqual((await lines()).map((l) => [l.channel, l.body, l.state]), [
      ["g:eu1", text, "ok"], ["g:eu2", text, "ok"], ["sys:eu1", text, "ok"], ["sys:eu2", text, "ok"],
    ]);
    // A new time is announced again; past the switch (deploying) nothing is posted.
    await maintenance({ ...w, at: at + HOUR_MS, lobbyCloseAt: at + HOUR_MS - 55 * MIN });
    assert.equal((await worldMinute(db, w.bannerFrom + 3 * MIN)).maintenanceFeed, true);
    assert.equal((await lines()).length, 8);
    await db.execute(sql`truncate table chat_messages, chat_channel_settings restart identity`);
    assert.equal((await worldMinute(db, at + 2 * HOUR_MS)).maintenanceFeed, false, "deploying: no line");
    // maintenance.sh cancel inside `announced`: with the feed empty the line would go out again — after the delete
    // nothing is posted.
    await db.execute(sql`delete from economy_params where key = 'maintenance'`);
    assert.equal((await worldMinute(db, w.bannerFrom + 4 * MIN)).maintenanceFeed, false, "cancelled: no line");
    assert.equal((await lines()).length, 0);
  });

  test("world minute: the window's line per channel — a copy the queue dropped and a server opened inside the window get it later, the others get no second line", async () => {
    await server(W);
    const lines = async () =>
      (await db.execute<{ channel: string; body: string; state: string }>(sql`
        select channel, body, state from chat_messages where kind = 'feed' and meta->>'feed' = 'maintenance' order by channel, id`)).rows;
    const at = Math.floor(NOW / MIN) * MIN + 30 * HOUR_MS;
    const w = { bannerFrom: at - 24 * HOUR_MS, lobbyCloseAt: at - 55 * MIN, at };
    const text = feedText("maintenance", maintenanceFeedFields(at, w.lobbyCloseAt));
    await maintenance(w);
    // A line of the same text long before this window's banner (another window, > SEEN_BEFORE_BANNER_MS) does not count.
    await db.execute(sql`
      insert into chat_messages (channel, ckind, user_id, nickname, kind, body, meta, state, created_at)
      values ('sys:eu1', 'sys', null, '', 'feed', ${text}, ${JSON.stringify({ feed: "maintenance", base: text, count: 1 })}::jsonb, 'ok',
        ${new Date(w.bannerFrom - 3 * 24 * HOUR_MS)})`);
    assert.equal((await worldMinute(db, w.bannerFrom + MIN)).maintenanceFeed, true);
    assert.deepEqual((await lines()).map((l) => [l.channel, l.state]), [["g:eu1", "ok"], ["sys:eu1", "ok"], ["sys:eu1", "ok"]]);
    // The Global copy is gone (a busy Global drops a system line queued past CHAT.FEED_QUEUE.GLOBAL_TTL_MS): the next
    // minute posts it there only — the feed keeps its one line of this window, no «×2».
    await db.execute(sql`delete from chat_messages where channel = 'g:eu1' and meta->>'feed' = 'maintenance'`);
    assert.equal((await worldMinute(db, w.bannerFrom + 3 * MIN)).maintenanceFeed, true);
    assert.deepEqual((await lines()).map((l) => [l.channel, l.body, l.state]), [["g:eu1", text, "ok"], ["sys:eu1", text, "ok"], ["sys:eu1", text, "ok"]]);
    // A server opened inside the window (the world minute's new server): its feed and Global get the line, eu1 nothing.
    await db.execute(sql`insert into world_servers (id, name, layout_id, status, hosts, sort) values ('eu2', 'EU-2', 's1a', 'open', 1, 1)`);
    assert.equal((await worldMinute(db, w.bannerFrom + 5 * MIN)).maintenanceFeed, true);
    assert.deepEqual((await lines()).map((l) => l.channel), ["g:eu1", "g:eu2", "sys:eu1", "sys:eu1", "sys:eu2"]);
    assert.ok((await lines()).every((l) => l.body === text && l.state === "ok"), "one line each, never merged");
    assert.equal((await worldMinute(db, w.bannerFrom + 7 * MIN)).maintenanceFeed, false, "every channel has it");
    assert.equal((await lines()).length, 5);
  });

  test("assignment: a cycle whose prewarm falls in `closing` does not open; in `deploying` it opens again", async () => {
    const t = L.byKey.get(T1A)!;
    const cur = tileCycleNow(t.phase, NOW);
    const next = tileCycleOf(t.phase, cur.cycle + 1);
    assert.ok(cur.prewarmAt < next.prewarmAt - 2000);
    const cyclesOf = async () => (await boot()).tiles.find((x) => x.key === T1A)!.cycles.map((c) => c.open);
    assert.deepEqual(await cyclesOf(), [true, true]);
    // closing from just before the next prewarm until after it: the running cycle stays, the next one is not opened.
    await maintenance({ bannerFrom: next.prewarmAt - 2000, lobbyCloseAt: next.prewarmAt - 1000, at: next.prewarmAt + 60_000 });
    assert.deepEqual(await cyclesOf(), [true, false]);
    // deploying by the next prewarm: tiles open again.
    await maintenance({ bannerFrom: next.prewarmAt - 3000, lobbyCloseAt: next.prewarmAt - 2000, at: next.prewarmAt - 1000 });
    assert.deepEqual(await cyclesOf(), [true, true]);
    // closing at the running cycle's prewarm: that one is not open either.
    await maintenance({ bannerFrom: cur.prewarmAt - 2000, lobbyCloseAt: cur.prewarmAt - 1000, at: next.prewarmAt + 60_000 });
    assert.deepEqual(await cyclesOf(), [false, false]);
    assert.equal((await boot()).maintenance, "closing");
  });
});

describe("stale shell and the only server (HW §12.2, GS §5.6)", () => {
  test("hexJoin: another world digest is `update_required` before anything is locked; the server's digest joins", async () => {
    await boot();
    const key = lobbyT1(NOW);
    const { req } = await openRoom(key);
    await beat(req.matchId, key, req.cycleId);
    const u = await user();
    const old = await hexJoin(db, u, { server: W, protocolV: PROTOCOL_V, worldDigest: "deadbeef" }, NOW);
    assert.ok(!old.ok && old.status === 426 && old.body.error === "update_required");
    const claims = await db.execute<{ n: number }>(sql`select count(*)::int as n from seat_claims where user_id = ${u.userId}`);
    assert.equal(claims.rows[0]!.n, 0);
    const picked = await db.execute<{ world_server: string | null }>(sql`select world_server from users where id = ${u.userId}`);
    assert.equal(picked.rows[0]!.world_server, null, "not even the pick");
    const ok = await hexJoin(db, u, { server: W, protocolV: PROTOCOL_V, worldDigest: META.worldDigest }, NOW);
    assert.ok(ok.ok, JSON.stringify(!ok.ok && ok.body));
  });

  test("setHomeServer: the only open server is always allowed (young, quiet); a starting or draining second server keeps the exception", async () => {
    await server(W);
    const endsFar = NOW + 60 * DAY;
    const lead = await user();
    const g = await guild(lead.userId);
    const reset = () => db.execute(sql`update guilds set home_server_id = null, home_set_at = null where id = ${g}`);
    assert.deepEqual(await setHomeServer(db, lead.userId, W, NOW, endsFar), { ok: true, serverId: W }, "young and quiet, but the only one");
    await server("eu2", "starting");
    await reset();
    assert.deepEqual(await setHomeServer(db, lead.userId, W, NOW, endsFar), { ok: true, serverId: W }, "eu2 still starting");
    assert.deepEqual(await setHomeServer(db, lead.userId, "eu2", NOW, endsFar), { ok: false, code: "no_server" });
    await db.execute(sql`update world_servers set status = 'draining' where id = 'eu2'`);
    await reset();
    assert.deepEqual(await setHomeServer(db, lead.userId, W, NOW, endsFar), { ok: true, serverId: W }, "eu2 draining away");
    await reset();
    assert.deepEqual(await setHomeServer(db, lead.userId, "eu2", NOW, endsFar), { ok: false, code: "server_young" }, "a draining server is not the only one");
    await db.execute(sql`update world_servers set status = 'open' where id = 'eu2'`);
    await reset();
    assert.deepEqual(await setHomeServer(db, lead.userId, W, NOW, endsFar), { ok: false, code: "server_young" }, "two open servers: the rules apply");
  });
});

describe("host crash in one flow (HW §5.5)", () => {
  test("void-orphans voids only the restarted host's tile rooms → the assignment counts the row → an empty reopen → the player hears the restart and PLAY lands there", async () => {
    await boot();
    await voidOrphans(db, { serverId: HOST, instanceId: "inst-1", bootedAt: NOW - 10 * MIN }, new Date(NOW - 10 * MIN));
    const a = (await openRoom(T1A)).req;
    const b = (await openRoom(T1B)).req;
    const other = (await openRoom(T2, NOW, { serverId: "eu1-h2" })).req;
    await beat(a.matchId, T1A, a.cycleId);
    await beat(b.matchId, T1B, b.cycleId);
    const u = await user();
    const j = await hexJoin(db, u, { server: W, protocolV: PROTOCOL_V }, NOW);
    assert.ok(j.ok, JSON.stringify(!j.ok && j.body));
    const key = j.body.hex!.tileKey;
    const room = key === T1A ? a : b;
    const ent = await enterRaid(db, { matchId: room.matchId, entryId: j.body.ticket.entryId!, userId: u.userId, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW));
    assert.equal(ent.status, "accepted", JSON.stringify(ent));
    // eu1-h1 dies (kill -9) and boots again as inst-2: its rooms are voided, eu1-h2's room runs on.
    const crashAt = NOW + 1000;
    const v = await voidOrphans(db, { serverId: HOST, instanceId: "inst-2", bootedAt: crashAt }, new Date(crashAt));
    assert.deepEqual(new Set(v.voided), new Set([a.matchId, b.matchId]));
    const st = await db.execute<{ match_id: string; status: string }>(sql`select match_id, status from raids where kind = 'tile'`);
    assert.equal(st.rows.find((r) => r.match_id === other.matchId)!.status, "running", "another host's room is not touched");
    const e = await db.execute<{ status: string }>(sql`select status from raid_entries where user_id = ${u.userId}`);
    assert.deepEqual(e.rows.map((r) => r.status), ["voided"]);
    // The player hears it: the lobby and a rejoin attempt.
    assert.equal((await meWorld(db, u.userId, crashAt)).restarted?.tileKey, key);
    const rj = await hexJoin(db, u, { protocolV: PROTOCOL_V, rejoinOnly: true }, crashAt);
    assert.ok(!rj.ok && rj.body.error === "not_on_map" && rj.body.message === SERVER_RESTARTED_LABEL);
    // The new process polls: the running cycle already had a room (rows 1) and is still open → it reopens empty.
    const asg = await boot(crashAt + 1000);
    const c0 = asg.tiles.find((t) => t.key === key)!.cycles[0]!;
    assert.deepEqual([c0.cycle, c0.open, c0.rows], [room.cycleId, true, 1]);
    const re = openReq(key, NOW, { reopen: c0.rows });
    re.instanceId = "inst-2";
    const opened = await openTileRoom(db, re, new Date(crashAt + 2000));
    assert.ok(opened.ok && opened.body.status === "opened" && opened.body.mintMult === 0 && opened.body.legendaryToken === null);
    await recordHeartbeat(db, {
      serverId: HOST, instanceId: "inst-2", worldId: W, at: crashAt + 3000,
      rooms: [{ matchId: re.matchId, tileKey: key, tileCycle: re.cycleId, seatHolders: 0, humans: 0, bodies: 0, runtimesLeft: 400, stepP99: 3, bySide: {}, active: 0, asleep: false, evacLeft: 0 }],
    }, crashAt + 3000);
    const plate = (await worldHex(db, W, crashAt + 3000))!.tiles.find((t) => t.k === key)!;
    assert.equal(hexTilePlate(plate), "Restarted · looted");
    // The next PLAY (any T1, Auto) lands in the empty reopen — the only running T1 room left.
    const again = await hexJoin(db, u, { server: W, protocolV: PROTOCOL_V }, crashAt + 3000);
    assert.ok(again.ok && !again.body.rejoin, JSON.stringify(!again.ok && again.body));
    assert.equal(again.body.matchId, re.matchId);
  });
});

// ---------------------------------------------------------------- adversarial review fixes (WP-7)

describe("review fixes: bootstrap, concurrent opens, tile clocks, double PLAY", () => {
  const at0 = Math.floor(NOW / MIN) * MIN;
  const busy = Math.ceil(SERVER.NEW_AT_FILL * SERVER.CAPACITY);

  test("a server the world minute opened gets its tiles and its L0 on its hosts' first polls (four hosts at once: one `init`)", async () => {
    await server(W);
    await db.execute(sql`update world_servers set hosts = 4 where id = ${W}`);
    await samples(W, busy, at0 - SERVER.NEW_HOLD_MS - 2 * MIN, at0);
    assert.equal((await worldMinute(db, at0 + 10_000)).opened, "eu2");
    const count = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: number }>(q)).rows[0]!.n);
    assert.equal(await count(sql`select count(*)::int as n from world_tiles where world_id = 'eu2'`), 0, "nothing until its hosts poll");
    // The operator starts eu2-h1..h4; their first polls land together.
    const polls = await Promise.all([1, 2, 3, 4].map((h) => hostAssignment(db, { host: `eu2-h${h}`, world: "eu2", digest: META.worldDigest }, NOW)));
    assert.ok(polls.every((p) => p.ok));
    const keys = polls.flatMap((p) => (p.ok ? p.body.tiles.map((t) => t.key) : []));
    assert.equal(keys.length, L.tiles.length, "every tile on exactly one of the four hosts");
    assert.equal(new Set(keys).size, L.tiles.length);
    assert.ok(polls.every((p) => p.ok && p.body.tiles.length > 0), "each host runs some tiles");
    assert.ok(polls.some((p) => p.ok && p.body.tiles.some((t) => t.cycles[0]!.open)), "L0 tiles open");
    assert.equal(await count(sql`select count(*)::int as n from world_tile_open where world_id = 'eu2' and source = 'init'`), 1);
    assert.equal(await count(sql`select count(*)::int as n from world_tiles where world_id = 'eu2'`), L.tiles.length);
    assert.deepEqual(await statuses(), [[W, "open"], ["eu2", "starting"]], "starting until a room heartbeats");
  });

  test("raids/open: a retry that overtakes the host's own first attempt answers `exists`, never `reopen_taken`", async () => {
    await boot();
    const req = openReq(T1A, NOW);
    const both = await Promise.all([openTileRoom(db, req, new Date(NOW)), openTileRoom(db, req, new Date(NOW))]);
    assert.ok(both.every((r) => r.ok), JSON.stringify(both));
    assert.deepEqual(both.map((r) => (r.ok ? r.body.status : r.error)).sort(), ["exists", "opened"]);
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from raids where kind = 'tile'`);
    assert.equal(n.rows[0]!.n, 1);
    // Another room of the same cycle (another matchId, reopen 0) is still refused.
    const other = await openTileRoom(db, openReq(T1A, NOW), new Date(NOW));
    assert.ok(!other.ok && other.error === "reopen_taken");
  });

  /** "1,-1" (T1, L0) wipes 30 min after the Steppe clock's 45-minute marks: a minute where the two clocks disagree. */
  function lateInTileCycle() {
    const key = "1,-1";
    const t = L.byKey.get(key)!;
    assert.equal(t.tier, 1);
    const c = tileCycleNow(t.phase, NOW);
    const at = (c.cycle + 1) * TILE.CYCLE_MS + 5 * MIN;
    assert.ok(at >= c.startsAt && at < c.lobbyCloseAt, "inside the tile's cycle, its lobby open");
    return { key, c, at };
  }

  test("/api/me/world: a tile room is rejoinable until its own wipe, not the Steppe cycle's", async () => {
    const { key, c, at } = lateInTileCycle();
    await boot(at);
    const { req } = await openRoom(key, at);
    assert.equal(req.cycleId, c.cycle);
    const u = await user();
    await addEntry({ matchId: req.matchId, userId: u.userId, tileKey: key, cycle: c.cycle, createdAt: at });
    const me = await meWorld(db, u.userId, at);
    assert.equal(me.activeEntry?.matchId, req.matchId);
    assert.equal(me.activeEntry?.wipeAt, c.wipeAt);
    assert.equal(me.activeEntry?.rejoinable, true, "the room runs until its tile's wipe");
    assert.equal((await meWorld(db, u.userId, c.wipeAt + 1000)).activeEntry?.rejoinable, false, "past the wipe");
  });

  test("party state: a hex drop is followable while its tile room takes lobby entries, whatever the Steppe clock says", async () => {
    const { key, at } = lateInTileCycle();
    await boot(at);
    const { req } = await openRoom(key, at);
    // Open without a heartbeat: `at` may lie minutes before the real clock, whose lazy void (lockAndIssueTicket)
    // would read a heartbeat stamped `at` as stale.
    await db.execute(sql`update world_servers set status = 'open' where id = ${W}`);
    const [lead, mate] = [await user(), await user()];
    for (const u of [lead, mate]) await veteran(u.userId);
    const p = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${lead.userId}) returning id`);
    await db.execute(sql`insert into party_members (user_id, party_id) values (${lead.userId}, ${p.rows[0]!.id}), (${mate.userId}, ${p.rows[0]!.id})`);
    const a = await hexJoin(db, lead, { server: W, tile: key, protocolV: PROTOCOL_V }, at);
    assert.ok(a.ok && a.body.party?.dropId, JSON.stringify(!a.ok && a.body));
    const st = await getPartyState(db, mate.userId, at + 1000);
    assert.equal(st.drop?.dropId, a.body.party!.dropId, "the mate sees the drop to follow");
    const b = await hexJoin(db, mate, { protocolV: PROTOCOL_V }, at + 1000);
    assert.ok(b.ok && b.body.matchId === req.matchId);
  });

  test("a double PLAY of one player (two tabs, two tiles) never fails on the one-lobby-claim-per-user index", async () => {
    // A minute with both T1 lobbies open; each PLAY locks its own room's row, so nothing serializes the two claims.
    let t = NOW;
    while (lobbyEntryTiles({ levels: [] }, t, L).length < 2) t += MIN;
    const [ka, kb] = lobbyEntryTiles({ levels: [] }, t, L) as [string, string];
    await boot(t);
    for (const k of [ka, kb]) {
      const { req } = await openRoom(k, t);
      await beat(req.matchId, k, req.cycleId, { at: t });
    }
    for (let i = 0; i < 5; i++) {
      const u = await user();
      await veteran(u.userId);
      const rs = await Promise.all([ka, kb].map((k) => hexJoin(db, u, { server: W, tile: k, protocolV: PROTOCOL_V }, t)));
      assert.ok(rs.some((r) => r.ok), JSON.stringify(rs.map((r) => !r.ok && r.body)));
      const c = await db.execute<{ n: number }>(sql`select count(*)::int as n from seat_claims where user_id = ${u.userId} and kind = 'lobby'`);
      assert.equal(c.rows[0]!.n, 1);
    }
  });
  test("a find extracted from a hex tile room carries its world server in items.found_world (not `steppe`)", async () => {
    await boot();
    const { req } = await openRoom(T1A);
    const u = await user();
    const entryId = randomUUID();
    const e = await enterRaid(db, { matchId: req.matchId, entryId, userId: u.userId, loadoutId: "", atMs: 0, targets: 0, bossAlive: false }, new Date(NOW));
    assert.equal(e.status, "accepted", JSON.stringify(e));
    const gun = randomUUID();
    const r = await applyExit(db, {
      matchId: req.matchId, userId: u.userId, entryId, enteredAtMs: 0, exit: "extract", atMs: 9 * MIN, kills: 0, level: 1,
      extracted: [{ uid: gun, def: "smg", qty: 1, rarity: 1, dur: 80 }], lost: [], destroyed: [],
      stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 },
      finds: [{ uid: gun, src: "mint", cls: "tradable", tier: 1, by: u.userId, entry: entryId, atMs: 120_000 }],
    });
    assert.equal(r.status, "applied", JSON.stringify(r));
    const it = await db.execute<{ found_world: string | null; owner_id: string }>(sql`select found_world, owner_id from items where id = ${gun}`);
    assert.deepEqual({ ...it.rows[0] }, { found_world: W, owner_id: u.userId });
  });
  test("the running room stays the tile's room while the next cycle's room prewarms (seats, heartbeat, map)", async () => {
    const t = L.byKey.get(T1A)!;
    const cur = tileCycleNow(t.phase, NOW);
    const at = tileCycleOf(t.phase, cur.cycle + 1).prewarmAt + 1000;
    assert.ok(at < cur.wipeAt);
    await boot(at);
    const run = (await openRoom(T1A, at, { cycle: cur.cycle })).req;
    await beat(run.matchId, T1A, run.cycleId, { seatHolders: 7, at });
    const next = (await openRoom(T1A, at, { cycle: cur.cycle + 1 })).r;
    assert.ok(next.ok && next.body.status === "opened");
    const live = (await tileLiveStates(db, W, "s1a", at)).get(T1A)!;
    assert.equal(live.room?.matchId, run.matchId, "the prewarmed room is not the tile's room yet");
    assert.equal(heldSeats(live), 7);
    assert.equal((await worldHex(db, W, at))!.players, 7);
  });
});
