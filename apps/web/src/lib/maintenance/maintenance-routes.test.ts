/**
 * The maintenance window through the real routes and a real database (HW §15, WP-17): the window is the
 * economy_params row deploy/scripts/maintenance.sh writes; each handler runs in Next's request scope
 * (lib/integrity/route-harness.ts) with sessions as Bearer seals.
 *  - GET /api/maintenance (the banner of /play and of the iDos shell): the phase and times per phase, never the
 *    operator note, a malformed row reads as no window, cached 15 s for everyone;
 *  - POST /api/world/join on Steppe (worldJoinUnlessMaintenance, lib/maintenance/join-gate.ts: the real
 *    readMaintenanceWindow, findAdmin and worldJoin): announced — a fresh drop as usual; closing and deploying — 503
 *    `maintenance` (with maintenanceAt) and nothing locked for a user or a guest, a raider with an active entry rejoins,
 *    an admin drops in (the smoke test; lobbyAdmin, lib/maintenance/admin.ts: findAdmin with the session's epoch, so
 *    after «Log out everywhere» too; an admin banned on another web instance inside caller()'s session cache is refused
 *    by it), the client's own rejoin keeps `not_on_map`, anon stays 401, cancel reopens;
 *  - the same route on the hex world (economy_params world_hex = 1): hexJoin closes the lobby on the same phases with
 *    the same body (phrase, maintenanceAt); a raider on a running tile room rejoins it, the client's own rejoin keeps
 *    `not_on_map`; admins pass through the same lobbyAdmin (a bumped session epoch too; a banned admin not — refused by
 *    lobbyAdmin while caller()'s cache still lets the session act, 401 once it reloads); cancel reopens the lobby and
 *    GET /api/world/servers;
 *  - one clock: a dev clock offset (WORLD_DEV_CLOCK_OFFSET_MS) moves the banner and both lobby gates together.
 * Run (from apps/web) on the package's own test database (createdb, then `pnpm --filter web db:push --force` with it):
 *   DATABASE_URL=postgresql://localhost:5432/<your test db> \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/maintenance/maintenance-routes.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  PROTOCOL_V,
  hexLayout,
  lobbyEntryTiles,
  tileCycleNow,
  worldCycleAt,
  worldCycleOf,
  worldMetaFile,
  type ShardOpenRequest,
} from "@extract/shared";
import { TEST_DATABASE_URL, closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { openShard, openTileRoom } from "../inventory/world";
import { hostAssignment } from "../world/assignment";
import { recordHeartbeat } from "../world/heartbeat";
import { callRoute, seal } from "../integrity/route-harness";
import { resetSessionGate, sessionGate } from "../integrity/session-gate";
import { MAINTENANCE_KEY, resetMaintenanceCache } from "./window";

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.SESSION_SECRET ??= "wp17-maintenance-routes-session-secret-0123456789";
process.env.GAME_SERVER_HMAC_SECRET ??= "wp17-maintenance-routes-hmac-0123456789";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.GUEST_PLAY_ENABLED = "true";
// The Steppe flow unless a test turns the hex world on through economy_params (never through env).
delete process.env.SPOILS_HEX;
delete process.env.WORLD_DEV_CLOCK_OFFSET_MS;

type H = (req: Request, ctx: never) => Promise<Response>;
const R: Record<string, H> = {};

const { db, pool } = openTestDb();
before(async () => {
  await lockTestDb(pool);
  // Imported only now: db/client.ts builds its pool from DATABASE_URL at import time.
  R.maintenance = (await import("../../app/api/maintenance/route")).GET as H;
  R.join = (await import("../../app/api/world/join/route")).POST as H;
  R.servers = (await import("../../app/api/world/servers/route")).GET as H;
});
after(async () => {
  const appPool = (globalThis as { pool?: { end(): Promise<void> } }).pool;
  await appPool?.end();
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
  resetMaintenanceCache();
  resetSessionGate();
});

const MIN = 60_000;
const HOUR = 60 * MIN;

/** The value maintenance.sh `schedule` stores, `atIn` ms from now (lobby closes 55 min before, banner 24 h before). */
async function schedule(atIn: number, note: string | null = "S1 launch") {
  const at = Date.now() + atIn;
  const value = {
    at: new Date(at).toISOString(),
    bannerFrom: new Date(at - 24 * HOUR).toISOString(),
    lobbyCloseAt: new Date(at - 55 * MIN).toISOString(),
    note,
  };
  await db.execute(sql`insert into economy_params (key, value) values (${MAINTENANCE_KEY}, ${JSON.stringify(value)}::jsonb)
    on conflict (key) do update set value = excluded.value`);
  resetMaintenanceCache();
  return { at: Date.parse(value.at), bannerFrom: Date.parse(value.bannerFrom), lobbyCloseAt: Date.parse(value.lobbyCloseAt) };
}

/** A registered account; `epoch` — its users.session_epoch («Log out everywhere» bumped it), the session stamped with it. */
async function account(o: { admin?: boolean; epoch?: number } = {}) {
  const nick = `m${randomUUID().slice(0, 8)}`;
  const id = (await makeUser(db, nick)).toLowerCase();
  if (o.admin) await db.execute(sql`update users set role = 'admin' where id = ${id}::uuid`);
  if (o.epoch) {
    await db.execute(sql`update users set session_epoch = ${o.epoch} where id = ${id}::uuid`);
    resetSessionGate();
  }
  return { id, nick, token: await seal({ userId: id, nickname: nick, epoch: o.epoch ?? 0, authAt: Date.now() }) };
}

async function guest() {
  const id = randomUUID();
  return { id, token: await seal({ userId: id, nickname: `Guest_${id.slice(0, 6)}`, guest: true }) };
}

/** Running Steppe world rows of the cycle taking entries now and of the next one (a run at a cycle edge). */
async function openWorld() {
  const C = worldCycleAt(Date.now()).cycle;
  const rows: ShardOpenRequest[] = [];
  for (const cycle of [C, C + 1]) {
    const wc = worldCycleOf(cycle);
    const req: ShardOpenRequest = {
      matchId: randomUUID(),
      cycleId: cycle,
      shard: 0,
      roomId: `room-${cycle}`,
      mode: "live",
      mapId: "steppe",
      matchSeed: 7,
      startsAt: wc.startAt,
      entryClosesAt: wc.entryClosesAt,
      endsAt: wc.wipeAt,
      boss: null,
      nextBoss: null,
      serverId: "eu-1",
      instanceId: "inst-1",
    };
    await openShard(db, req);
    rows.push(req);
  }
  return rows;
}

/**
 * The hex world on eu1 (economy_params world_hex = 1): its server (the host's first assignment poll) and a running
 * room of a T1 whose lobby takes entries now, as its host opens it (raids/open) and reports it (heartbeat).
 */
async function hexWorld() {
  await db.execute(sql`insert into economy_params (key, value) values ('world_hex', '1'::jsonb)`);
  const now = Date.now();
  const meta = worldMetaFile("s1a")!;
  const asg = await hostAssignment(db, { host: "eu1-h1", world: "eu1", digest: meta.worldDigest }, now);
  assert.ok(asg.ok, JSON.stringify(asg));
  const L = hexLayout();
  const key = lobbyEntryTiles({ levels: [] }, now, L)[0];
  assert.ok(key, "a T1 of L0 takes lobby entries at any time");
  const t = L.byKey.get(key)!;
  const c = tileCycleNow(t.phase, now);
  const req: ShardOpenRequest = {
    matchId: randomUUID(),
    cycleId: c.cycle,
    shard: 0,
    roomId: `room-${key}-${c.cycle}-0`,
    mode: "live",
    mapId: t.mapId as ShardOpenRequest["mapId"],
    matchSeed: 7,
    startsAt: c.startsAt,
    entryClosesAt: c.lobbyCloseAt,
    endsAt: c.wipeAt,
    boss: null,
    nextBoss: null,
    serverId: "eu1-h1",
    instanceId: "inst-1",
    tile: {
      worldId: "eu1", tileKey: key, tileCycle: c.cycle, layoutId: "s1a", mapHash: meta.tiles.find((m) => m.key === key)!.hash,
      siteKind: "idle", reopen: 0, reopenEmpty: false, protocolV: PROTOCOL_V, hostPath: "/h1",
    },
  };
  const opened = await openTileRoom(db, req, new Date(now));
  assert.ok(opened.ok, JSON.stringify(opened));
  await recordHeartbeat(db, {
    serverId: "eu1-h1", instanceId: "inst-1", worldId: "eu1", at: now,
    rooms: [{ matchId: req.matchId, tileKey: key, tileCycle: c.cycle, seatHolders: 0, humans: 0, bodies: 0, runtimesLeft: 400, stepP99: 3, bySide: {}, active: 0, asleep: false, evacLeft: 0 }],
  }, now);
  return { req, key };
}

const join = (token: string | undefined, body: Record<string, unknown> = {}) => callRoute(R.join!, "/api/world/join", { token, body });
const entries = async (userId: string) =>
  Number((await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_entries where user_id = ${userId}::uuid`)).rows[0]!.n);
/** A live account ban written straight to the database (as another web instance does: this process's cache misses it). */
const ban = (userId: string) =>
  db.execute(sql`insert into user_sanctions (user_id, kind, scope, reason, source) values (${userId}::uuid, 'ban', 'account', 'test', 'admin')`);
const locked = async (userId: string) =>
  Number((await db.execute<{ n: number }>(sql`select count(*)::int as n from loadouts where user_id = ${userId}::uuid and status = 'locked'`)).rows[0]!.n);

describe("GET /api/maintenance", () => {
  test("no window: phase none; cached 15 s for every viewer", async () => {
    const r = await callRoute(R.maintenance!, "/api/maintenance");
    assert.equal(r.status, 200);
    assert.equal(r.body.phase, "none");
    assert.equal(typeof r.body.serverTime, "number");
    assert.equal(r.body.at, undefined);
    assert.match(r.res.headers.get("cache-control") ?? "", /public, s-maxage=15/);
  });

  test("announced → closing → deploying with the stored times; the operator note never leaves the server", async () => {
    for (const [atIn, phase] of [[2 * HOUR, "announced"], [30 * MIN, "closing"], [-5 * MIN, "deploying"]] as const) {
      const w = await schedule(atIn, "secret operator note");
      const r = await callRoute(R.maintenance!, "/api/maintenance");
      assert.equal(r.status, 200);
      assert.deepEqual({ phase: r.body.phase, at: r.body.at, bannerFrom: r.body.bannerFrom, lobbyCloseAt: r.body.lobbyCloseAt }, { phase, ...w }, phase);
      assert.ok(!JSON.stringify(r.body).includes("secret operator note"), phase);
    }
  });

  test("a window more than 24 h away shows nothing yet; a malformed row reads as no window", async () => {
    await schedule(30 * HOUR);
    assert.equal((await callRoute(R.maintenance!, "/api/maintenance")).body.phase, "none");
    await db.execute(sql`update economy_params set value = '{"at": "soon"}'::jsonb where key = ${MAINTENANCE_KEY}`);
    resetMaintenanceCache();
    const r = await callRoute(R.maintenance!, "/api/maintenance");
    assert.deepEqual([r.status, r.body.phase], [200, "none"]);
  });
});

describe("POST /api/world/join on Steppe behind the maintenance gate (worldJoinUnlessMaintenance)", () => {
  test("announced: a fresh drop as usual (the banner only warns)", async () => {
    await openWorld();
    await schedule(2 * HOUR);
    const u = await account();
    const r = await join(u.token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.rejoin, false);
  });

  test("closing: a fresh drop of a user or a guest is 503 maintenance with maintenanceAt, nothing locked", async () => {
    await openWorld();
    const w = await schedule(30 * MIN);
    const u = await account();
    const g = await guest();
    for (const who of [u, g]) {
      const r = await join(who.token);
      assert.equal(r.status, 503, JSON.stringify(r.body));
      assert.equal(r.body.error, "maintenance");
      assert.equal(r.body.maintenanceAt, w.at);
      assert.equal(r.body.message, "New drops are closed for an update. Raids on the map play out.");
      assert.equal(typeof r.body.serverTime, "number");
      assert.equal(await entries(who.id), 0);
    }
    assert.equal(await locked(u.id), 0, "no loadout locked by a refused drop");
  });

  test("deploying: still closed for players, with the deploying message", async () => {
    await openWorld();
    await schedule(-5 * MIN);
    const r = await join((await account()).token);
    assert.deepEqual([r.status, r.body.error, r.body.message], [503, "maintenance", "The world is updating. Drops reopen soon."]);
  });

  test("closing: a raider with an active entry on a running map rejoins it", async () => {
    await openWorld();
    const u = await account();
    const first = await join(u.token);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    // raids/enter of the game server admitted the ticket: the entry is active on its map.
    const ticket = first.body.ticket as { entryId: string; matchId: string };
    await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, status)
      values (${ticket.entryId}::uuid, ${ticket.matchId}::uuid, ${first.body.cycle as number}, ${u.id}::uuid, 'active')`);
    await schedule(30 * MIN);
    const again = await join(u.token);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.rejoin, true);
    assert.equal(again.body.matchId, ticket.matchId);
  });

  test("closing: an admin drops in as usual (the smoke test before cancel); the client's own rejoin keeps not_on_map; anon 401", async () => {
    await openWorld();
    await schedule(30 * MIN);
    const admin = await account({ admin: true });
    const a = await join(admin.token);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.rejoin, false);
    const u = await account();
    const rj = await join(u.token, { rejoinOnly: true });
    assert.deepEqual([rj.status, rj.body.error], [409, "not_on_map"]);
    const anon = await join(undefined);
    assert.deepEqual([anon.status, anon.body.error], [401, "unauthenticated"]);
  });

  test("closing: an admin whose session epoch was bumped («Log out everywhere») still drops in with a current session", async () => {
    await openWorld();
    await schedule(30 * MIN);
    const admin = await account({ admin: true, epoch: 3 });
    const a = await join(admin.token);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.rejoin, false);
  });

  test("closing: an admin banned on another web instance inside the session cache is refused by lobbyAdmin (503, nothing locked)", async () => {
    await openWorld();
    await schedule(30 * MIN);
    const admin = await account({ admin: true });
    // caller() still lets the session act (its cache has no ban yet); findAdmin reads the ban from the database.
    assert.equal(await sessionGate(db, admin.id, 0), "ok", "the session cache is loaded without the ban");
    await ban(admin.id);
    const r = await join(admin.token);
    assert.deepEqual([r.status, r.body.error], [503, "maintenance"], JSON.stringify(r.body));
    assert.deepEqual([await entries(admin.id), await locked(admin.id)], [0, 0]);
  });

  test("cancel (the row removed): the lobby opens again", async () => {
    await openWorld();
    await schedule(30 * MIN);
    const u = await account();
    assert.equal((await join(u.token)).status, 503);
    await db.execute(sql`delete from economy_params where key = ${MAINTENANCE_KEY}`);
    resetMaintenanceCache();
    const r = await join(u.token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });
});

describe("POST /api/world/join on the hex world (hexJoin)", () => {
  // hexJoin's refusal (lib/lobby/join.ts step 3) is the Steppe gate's body: the phase's phrase and maintenanceAt.
  test("closing and deploying: 503 maintenance with the Steppe gate's body, before any server or tile is chosen", async () => {
    await db.execute(sql`insert into economy_params (key, value) values ('world_hex', '1'::jsonb)`);
    for (const [atIn, message] of [
      [30 * MIN, "New drops are closed for an update. Raids on the map play out."],
      [-5 * MIN, "The world is updating. Drops reopen soon."],
    ] as const) {
      const w = await schedule(atIn);
      const r = await join((await account()).token, { server: "eu1", tile: "auto", protocolV: PROTOCOL_V });
      assert.deepEqual([r.status, r.body.error, r.body.message, r.body.maintenanceAt], [503, "maintenance", message, w.at], JSON.stringify(r.body));
      assert.equal(typeof r.body.serverTime, "number");
    }
  });

  test("closing: admins pass (the smoke test) — a bumped session epoch too; a banned admin does not", async () => {
    await db.execute(sql`insert into economy_params (key, value) values ('world_hex', '1'::jsonb)`);
    await schedule(30 * MIN);
    for (const admin of [await account({ admin: true }), await account({ admin: true, epoch: 2 })]) {
      const a = await join(admin.token, { server: "eu1", tile: "auto", protocolV: PROTOCOL_V });
      assert.notEqual(a.body.error, "maintenance", JSON.stringify(a.body));
    }
    // A ban set on another web instance inside INTEGRITY.SESSION_CACHE_MS: caller() still lets the session act (its
    // cache has no ban yet), lobbyAdmin reads the ban from the database (findAdmin) — the closed lobby, not the smoke test.
    const banned = await account({ admin: true });
    assert.equal(await sessionGate(db, banned.id, 0), "ok", "the session cache is loaded without the ban");
    await ban(banned.id);
    const late = await join(banned.token, { server: "eu1", tile: "auto", protocolV: PROTOCOL_V });
    assert.deepEqual([late.status, late.body.error], [503, "maintenance"], JSON.stringify(late.body));
    assert.equal(await entries(banned.id), 0);
    // Once the cache reloads the banned admin is nobody (caller() and findAdmin agree): 401.
    resetSessionGate();
    const b = await join(banned.token, { server: "eu1", tile: "auto", protocolV: PROTOCOL_V });
    assert.deepEqual([b.status, b.body.error], [401, "unauthenticated"], JSON.stringify(b.body));
  });

  // hexJoin step 2 comes before step 3 (lib/lobby/join.ts): the closed lobby never stops a rejoin.
  test("closing and deploying: a raider on a running tile room rejoins it (its room's ticket); the client's own rejoin with nothing on the map keeps not_on_map", async () => {
    const { req, key } = await hexWorld();
    const u = await account();
    const entryId = randomUUID();
    await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, status, world_id, tile_key)
      values (${entryId}::uuid, ${req.matchId}::uuid, ${req.cycleId}, ${u.id}::uuid, 'active', 'eu1', ${key})`);
    const nobody = await account();
    for (const atIn of [30 * MIN, -5 * MIN]) {
      await schedule(atIn);
      for (const rejoinOnly of [false, true]) {
        const r = await join(u.token, { server: "eu1", tile: "auto", protocolV: PROTOCOL_V, rejoinOnly });
        assert.equal(r.status, 200, `${atIn} ${rejoinOnly}: ${JSON.stringify(r.body)}`);
        const ticket = r.body.ticket as { entryId: string; matchId: string };
        assert.deepEqual(
          [r.body.rejoin, r.body.matchId, r.body.roomId, ticket.entryId, ticket.matchId, (r.body.hex as { tileKey: string }).tileKey],
          [true, req.matchId, req.roomId, entryId, req.matchId, key],
        );
      }
      const rj = await join(nobody.token, { server: "eu1", protocolV: PROTOCOL_V, rejoinOnly: true });
      assert.deepEqual([rj.status, rj.body.error, rj.body.message], [409, "not_on_map", "Your raider is no longer on the map."], JSON.stringify(rj.body));
      // Without rejoinOnly the same caller is refused by the window, not told it is off the map.
      const fresh = await join(nobody.token, { server: "eu1", tile: "auto", protocolV: PROTOCOL_V });
      assert.deepEqual([fresh.status, fresh.body.error], [503, "maintenance"], JSON.stringify(fresh.body));
    }
    assert.equal(await entries(u.id), 1, "a rejoin is no new entry");
    assert.equal(await entries(nobody.id), 0);
  });

  test("cancel (the row removed): the hex lobby and GET /api/world/servers open again", async () => {
    const { req } = await hexWorld();
    await schedule(30 * MIN);
    const u = await account();
    const shut = await join(u.token, { server: "eu1", tile: "auto", protocolV: PROTOCOL_V });
    assert.deepEqual([shut.status, shut.body.error], [503, "maintenance"], JSON.stringify(shut.body));
    const during = await callRoute(R.servers!, "/api/world/servers");
    assert.deepEqual((during.body as unknown as Array<{ id: string; status: string }>).map((x) => [x.id, x.status]), [["eu1", "maintenance"]]);
    // maintenance.sh cancel deletes the row.
    await db.execute(sql`delete from economy_params where key = ${MAINTENANCE_KEY}`);
    resetMaintenanceCache();
    assert.equal((await callRoute(R.maintenance!, "/api/maintenance")).body.phase, "none");
    const servers = await callRoute(R.servers!, "/api/world/servers");
    assert.deepEqual((servers.body as unknown as Array<{ id: string; status: string }>).map((x) => [x.id, x.status]), [["eu1", "open"]]);
    const r = await join(u.token, { server: "eu1", tile: "auto", protocolV: PROTOCOL_V });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.rejoin, r.body.matchId], [false, req.matchId]);
  });
});

describe("one clock for the window (lib/world/clock.ts worldNow)", () => {
  // Dev only (the offset is ignored in production): the wall clock is `announced`, the world clock `closing`.
  test("a dev clock offset moves GET /api/maintenance and both lobby gates together", async () => {
    const offset = 70 * MIN;
    await schedule(2 * HOUR); // lobbyCloseAt = now + 65 min
    try {
      process.env.WORLD_DEV_CLOCK_OFFSET_MS = String(offset);
      const before = Date.now();
      const banner = await callRoute(R.maintenance!, "/api/maintenance");
      assert.equal(banner.body.phase, "closing");
      assert.ok((banner.body.serverTime as number) >= before + offset, "serverTime on the world clock (the banner's skew follows it)");
      const u = await account();
      const steppe = await join(u.token);
      assert.deepEqual([steppe.status, steppe.body.error], [503, "maintenance"], JSON.stringify(steppe.body));
      await db.execute(sql`insert into economy_params (key, value) values ('world_hex', '1'::jsonb)`);
      const hex = await join(u.token, { server: "eu1", tile: "auto", protocolV: PROTOCOL_V });
      assert.deepEqual([hex.status, hex.body.error], [503, "maintenance"], JSON.stringify(hex.body));
    } finally {
      delete process.env.WORLD_DEV_CLOCK_OFFSET_MS;
    }
    await db.execute(sql`delete from economy_params where key = 'world_hex'`);
    resetMaintenanceCache();
    assert.equal((await callRoute(R.maintenance!, "/api/maintenance")).body.phase, "announced", "no offset: the wall clock");
  });
});
