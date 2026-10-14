/**
 * WORLD v6 web admission (spec §4.2, test T19) and loot v2's raids/open (mint_mult, legendary tokens;
 * docs/HEX_WORLD.md §10.5) against the isolated test database.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/inventory/world.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { BUDGET, STAKE, WORLD, type EntryRequest, type ShardOpenRequest } from "@extract/shared";
import { itemEvents, items, loadouts, raidEntries, raids } from "../../db/schema";
import { addStack } from "./transition";
import { lockLoadout } from "./loadout";
import { applyExit } from "./raids";
import { LEGENDARY_REPORT_GRACE_MS, enterRaid, openShard, recordWorldEvent } from "./world";
import { mintMultParam, setParam } from "../economy/params";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "./test-db";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(() => resetDb(db));

const CYCLE = 640_000;

function shardReq(over: Partial<ShardOpenRequest> = {}): ShardOpenRequest {
  const startsAt = CYCLE * WORLD.CYCLE_MS;
  return {
    matchId: randomUUID(),
    cycleId: CYCLE,
    shard: 0,
    roomId: "room1",
    mode: "live",
    mapId: "steppe",
    matchSeed: 42,
    startsAt,
    entryClosesAt: startsAt + WORLD.CYCLE_MS - WORLD.ENTRY_CLOSE_MS,
    endsAt: startsAt + WORLD.CYCLE_MS,
    boss: null,
    nextBoss: null,
    serverId: "eu-1",
    instanceId: "inst-1",
    ...over,
  };
}

function entryReq(matchId: string, userId: string, loadoutId = "", over: Partial<EntryRequest> = {}): EntryRequest {
  return { matchId, entryId: randomUUID(), userId, loadoutId, atMs: 60_000, targets: 30, bossAlive: true, ...over };
}

/** `n` rows left in the closed lost pool (a database from before migration 033): nothing may take them. */
async function bulkPool(n: number) {
  await db.insert(items).values(
    Array.from({ length: n }, (_, i) => ({
      defId: i % 2 ? "rifle" : "armor_1",
      rarity: i % 4,
      durability: 80,
      state: "lost_pool" as const,
      origin: "seed" as const,
    })),
  );
}

/** A registered user with a rifle r1 (rare), armor_2 r1 at 50 % (rare), backpack_1 and 60 ammo, locked: 3 risk units, max tier 1. */
async function geared(userId?: string) {
  const u = userId ?? (await makeUser(db));
  const rifle = await makeItem(db, { def: "rifle", rarity: 1, ownerId: u });
  const armor = await makeItem(db, { def: "armor_2", rarity: 1, dur: 50, ownerId: u });
  const bp = await makeItem(db, { def: "backpack_1", rarity: 0, ownerId: u });
  await db.transaction((tx) => addStack(tx, u, "ammo_light", 100));
  const lock = await lockLoadout(db, u, [
    { key: "w1", itemId: rifle, def: "rifle", qty: 1 },
    { key: "armor", itemId: armor, def: "armor_2", qty: 1 },
    { key: "bp", itemId: bp, def: "backpack_1", qty: 1 },
    { key: "p0", def: "ammo_light", qty: 60 },
  ]);
  assert.ok(lock.ok, JSON.stringify(lock));
  return { userId: u, rifle, armor, bp, loadoutId: lock.ok ? lock.loadoutId : "" };
}

async function relock(p: { userId: string; rifle: string; armor: string; bp: string }) {
  const lock = await lockLoadout(db, p.userId, [
    { key: "w1", itemId: p.rifle, def: "rifle", qty: 1 },
    { key: "armor", itemId: p.armor, def: "armor_2", qty: 1 },
    { key: "bp", itemId: p.bp, def: "backpack_1", qty: 1 },
  ]);
  assert.ok(lock.ok, JSON.stringify(lock));
  return lock.ok ? lock.loadoutId : "";
}

/** Extract with the entry's own gear (snapshot uniques), nothing else. */
async function extractAll(
  e: EntryRequest,
  uids: Array<{ uid: string; def: string; rarity: number; dur: number }>,
  opt: { exit?: "extract" | "dead"; firstRaid?: number } = {},
) {
  const r = await applyExit(db, {
    matchId: e.matchId,
    userId: e.userId,
    exit: opt.exit ?? "extract",
    atMs: e.atMs + 600_000,
    kills: 0,
    level: 1,
    extracted: uids.map((u) => ({ ...u, qty: 1 })),
    lost: [],
    destroyed: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 },
    entryId: e.entryId,
    enteredAtMs: e.atMs,
    ...(opt.firstRaid !== undefined ? { firstRaid: opt.firstRaid } : {}),
  });
  assert.equal(r.status, "applied");
}

async function raidRow(matchId: string) {
  return (await db.select().from(raids).where(eq(raids.matchId, matchId)))[0]!;
}

describe("raids/open", () => {
  test("opens a world row once; a replay answers exists", async () => {
    const req = shardReq({ boss: { kind: "foreman", zone: "elevator" }, nextBoss: { kind: "warden", zone: "radar" } });
    assert.equal((await openShard(db, req)).status, "opened");
    const again = await openShard(db, { ...req, roomId: "other" });
    assert.equal(again.status, "exists");
    assert.equal(again.autosellMult, 1);
    const r = await raidRow(req.matchId);
    assert.deepEqual(
      [r.kind, r.status, r.cycleId, r.shard, r.roomId, r.serverId, r.instanceId, r.bossKind, r.bossZone, r.nextBossKind, r.bossBagFilled],
      ["world", "running", CYCLE, 0, "room1", "eu-1", "inst-1", "foreman", "elevator", "warden", false],
    );
    assert.equal(r.endsAt.getTime(), req.endsAt);
    assert.equal(r.entryClosesAt!.getTime(), req.entryClosesAt);
    assert.equal(r.poolReleased, 0, "nothing is released at open");
  });

  test("loot v2: the answer carries mint_mult of the Steppe's tier and the room's legendary token; a replay returns the same; a demo shard takes none", async () => {
    const now = new Date("2026-10-14T10:00:00Z");
    const req = shardReq();
    const first = await openShard(db, req, now);
    assert.equal(first.mintMult, 1, "1 until the regulator's first step");
    assert.match(first.legendaryToken ?? "", /^[0-9a-f-]{36}$/);
    await setParam(db, mintMultParam(2), 0.95);
    const again = await openShard(db, req, now);
    assert.deepEqual([again.status, again.legendaryToken, again.mintMult], ["exists", first.legendaryToken, 0.95]);
    assert.equal((await raidRow(req.matchId)).legendaryToken, first.legendaryToken);
    const demo = await openShard(db, shardReq({ mode: "demo", shard: 1 }), now);
    assert.equal(demo.legendaryToken, null, "demo finds never persist: no token spent on them");
  });

  /** A room opened at `at` whose wipe is 45 minutes later (a token counts while it may still mint). */
  const liveRoom = (at: Date, i: number) => shardReq({ cycleId: CYCLE + i, shard: 0, startsAt: at.getTime(), endsAt: at.getTime() + WORLD.CYCLE_MS });

  test("legendary tokens: at most BUDGET.LEGENDARY_PER_SERVER_DAY a UTC day per world server, concurrent opens never issue one more; the next day and another server have new ones", async () => {
    const day = new Date("2026-10-14T23:00:00Z");
    const reqs = Array.from({ length: BUDGET.LEGENDARY_PER_SERVER_DAY + 3 }, (_, i) => liveRoom(day, i));
    const res = await Promise.all(reqs.map((r) => openShard(db, r, day)));
    assert.ok(res.every((r) => r.status === "opened"));
    const tokens = res.map((r) => r.legendaryToken).filter((t): t is string => t !== null);
    assert.equal(tokens.length, BUDGET.LEGENDARY_PER_SERVER_DAY, "the 13th room of the day gets none");
    assert.equal(new Set(tokens).size, tokens.length);
    const stored = await db.execute<{ n: number }>(sql`select count(*)::int as n from raids where legendary_token is not null`);
    assert.equal(Number(stored.rows[0]!.n), BUDGET.LEGENDARY_PER_SERVER_DAY);
    const next = await openShard(db, liveRoom(new Date("2026-10-15T00:01:00Z"), 99), new Date("2026-10-15T00:01:00Z"));
    assert.notEqual(next.legendaryToken, null, "a new UTC day");
    // Per world server (raids.server_id): another deployment's world has its own day of tokens.
    const other = await Promise.all(
      Array.from({ length: BUDGET.LEGENDARY_PER_SERVER_DAY + 1 }, (_, i) => openShard(db, { ...liveRoom(day, 200 + i), serverId: "eu-2" }, day)),
    );
    assert.equal(other.filter((r) => r.legendaryToken !== null).length, BUDGET.LEGENDARY_PER_SERVER_DAY, "eu-2 counts its own");
  });

  test("legendary tokens count legendaries made: a room that ended without one, or never reported, gives its token back", async () => {
    const at = new Date("2026-10-14T10:00:00Z");
    const reqs = Array.from({ length: BUDGET.LEGENDARY_PER_SERVER_DAY }, (_, i) => liveRoom(at, i));
    for (const r of reqs) assert.notEqual((await openShard(db, r, at)).legendaryToken, null);
    const later = new Date("2026-10-14T10:20:00Z");
    assert.equal((await openShard(db, liveRoom(later, 50), later)).legendaryToken, null, "12 rooms that may still mint hold all 12");
    /** Room `i` ended at its wipe with `legendary` legendaries made (MatchEndReport.mint). */
    const end = async (i: number, legendary: number) => {
      const r = reqs[i]!;
      await db.execute(sql`update raids set status = 'settled', settled_at = ${new Date(r.endsAt)} where match_id = ${r.matchId}`);
      await db.execute(sql`
        insert into match_results (match_id, map_seed, started_at, ended_at, payload)
        values (${r.matchId}, 42, ${new Date(r.startsAt)}, ${new Date(r.endsAt)},
          ${JSON.stringify({ mint: { budget: 20, spent: 18, minted: 15, legendary } })}::jsonb)`);
    };
    await end(0, 1);
    await end(1, 0);
    const t1 = new Date("2026-10-14T10:50:00Z");
    const a = await openShard(db, liveRoom(t1, 60), t1);
    assert.notEqual(a.legendaryToken, null, "room 1 ended without a legendary: its token went back");
    assert.equal((await openShard(db, liveRoom(t1, 61), t1)).legendaryToken, null, "room 0 made one: it still counts");
    // Rooms 2..11 never reported: past their wipe + the grace they cannot mint any more.
    const t2 = new Date(at.getTime() + WORLD.CYCLE_MS + LEGENDARY_REPORT_GRACE_MS + 60_000);
    const late = await Promise.all(Array.from({ length: 12 }, (_, i) => openShard(db, liveRoom(t2, 70 + i), t2)));
    // Holding now: room 0 (made one) and room 60 (running): 10 more tokens, no more.
    assert.equal(late.filter((r) => r.legendaryToken !== null).length, BUDGET.LEGENDARY_PER_SERVER_DAY - 2);
  });

  test("legendary tokens (review): a room voided after its legendary reached a stash keeps its token; one voided without a legendary gives it back", async () => {
    const at = new Date("2026-10-14T10:00:00Z");
    const reqs = Array.from({ length: BUDGET.LEGENDARY_PER_SERVER_DAY }, (_, i) => liveRoom(at, i));
    for (const r of reqs) assert.notEqual((await openShard(db, r, at)).legendaryToken, null);
    const u = await makeUser(db);
    // Room 0 minted a legendary rifle that was extracted (a mint_found row), then its server died: voided, no end report.
    // Room 1 minted an epic only (and a legendary backpack-class gear row: not a weapon), then voided too.
    for (const [i, def, rarity] of [[0, "rifle", 3], [1, "rifle", 2], [1, "backpack_4", 3]] as const) {
      const id = await makeItem(db, { def, rarity, ownerId: u });
      await db.insert(itemEvents).values({ itemId: id, toState: "in_stash", toOwner: u, matchId: reqs[i]!.matchId, reason: "mint_found", refId: randomUUID() });
    }
    for (const i of [0, 1]) await db.execute(sql`update raids set status = 'voided', settled_at = ${at} where match_id = ${reqs[i]!.matchId}`);
    const t1 = new Date("2026-10-14T10:30:00Z");
    const next = [await openShard(db, liveRoom(t1, 80), t1), await openShard(db, liveRoom(t1, 81), t1)];
    assert.deepEqual(
      next.map((r) => r.legendaryToken !== null),
      [true, false],
      "room 1's token went back (one new room gets it); room 0's legendary still counts",
    );
  });
});

describe("raids/enter", () => {
  test("accepts a locked loadout; a replay returns the stored response and moves nothing twice", async () => {
    const s = shardReq();
    await openShard(db, s);
    const p = await geared();
    const e = entryReq(s.matchId, p.userId, p.loadoutId);
    const r = await enterRaid(db, e);
    assert.equal(r.status, "accepted");
    assert.equal(r.guest, false);
    assert.equal(r.level, 1);
    assert.equal(r.snapshot!.loadoutId, p.loadoutId);
    assert.deepEqual(r.snapshot!.entries.map((x) => x.key).sort(), ["armor", "bp", "p0", "w1"]);
    const lo = (await db.select().from(loadouts).where(eq(loadouts.id, p.loadoutId)))[0]!;
    assert.deepEqual([lo.status, lo.matchId], ["in_raid", s.matchId]);
    const rifle = (await db.select().from(items).where(eq(items.id, p.rifle)))[0]!;
    assert.deepEqual([rifle.state, rifle.matchId], ["in_raid", s.matchId]);
    const starts = await db.select().from(itemEvents).where(and(eq(itemEvents.reason, "start"), eq(itemEvents.refId, e.entryId)));
    assert.equal(starts.length, 3, "journaled per entry");

    const replay = await enterRaid(db, e);
    assert.deepEqual(replay, r);
    const row = (await db.select().from(raidEntries).where(eq(raidEntries.entryId, e.entryId)))[0]!;
    assert.deepEqual([row.status, row.riskUnits, row.maxTier, row.freeKit, row.guest, row.cycleId], ["active", 3, 1, false, false, CYCLE]);
    // Someone else replaying that entry id gets nothing of it.
    const thief = await enterRaid(db, { ...e, userId: await makeUser(db) });
    assert.deepEqual([thief.status, thief.reason], ["rejected", "wrong_user"]);
  });

  test("rejections: unknown / settled shard, someone else's loadout, a loadout that is not locked (nothing stored)", async () => {
    const u = await makeUser(db);
    assert.equal((await enterRaid(db, entryReq(randomUUID(), u))).reason, "shard_closed");
    const s = shardReq();
    await openShard(db, s);
    const p = await geared();
    const other = await makeUser(db);
    const e = entryReq(s.matchId, other, p.loadoutId);
    assert.deepEqual([(await enterRaid(db, e)).reason], ["wrong_user"]);
    assert.equal((await db.select().from(raidEntries)).length, 0, "a rejected entry leaves no row");
    assert.equal((await enterRaid(db, entryReq(s.matchId, other, randomUUID()))).reason, "not_locked");
    await db.update(raids).set({ status: "settled" }).where(eq(raids.matchId, s.matchId));
    assert.equal((await enterRaid(db, entryReq(s.matchId, p.userId, p.loadoutId))).reason, "shard_closed");
  });

  test("one active entry per user; entry cap WORLD.MAX_ENTRIES_PER_CYCLE per cycle", async () => {
    const s = shardReq();
    await openShard(db, s);
    const u = await makeUser(db);
    const first = entryReq(s.matchId, u);
    assert.equal((await enterRaid(db, first)).status, "accepted");
    const second = await enterRaid(db, entryReq(s.matchId, u));
    assert.deepEqual([second.status, second.reason], ["rejected", "already_active"]);
    await extractAll(first, []);
    for (let i = 1; i < WORLD.MAX_ENTRIES_PER_CYCLE; i++) {
      const e = entryReq(s.matchId, u);
      assert.equal((await enterRaid(db, e)).status, "accepted", `entry ${i + 1}`);
      await extractAll(e, []);
    }
    const over = await enterRaid(db, entryReq(s.matchId, u));
    assert.deepEqual([over.status, over.reason], ["rejected", "entry_limit"]);
    // The next cycle's shard is a new budget.
    const next = shardReq({ cycleId: CYCLE + 1 });
    await openShard(db, next);
    assert.equal((await enterRaid(db, entryReq(next.matchId, u))).status, "accepted");
  });

  test("first raid is due until the chain is completed (account or guest): old raids and deaths on it do not count, an extract on it does", async () => {
    const s = shardReq();
    await openShard(db, s);
    for (const u of [await makeUser(db), randomUUID()]) {
      // A raid before the chain shipped (no firstRaid in its report) leaves it due.
      const old = entryReq(s.matchId, u);
      assert.equal((await enterRaid(db, old)).firstRaid, true, "an account with old raids still gets it");
      await extractAll(old, []);
      // Died on the chain: still due.
      const died = entryReq(s.matchId, u);
      const r1 = await enterRaid(db, died);
      assert.equal(r1.firstRaid, true);
      assert.equal((await enterRaid(db, died)).firstRaid, true, "a replay keeps it");
      await extractAll(died, [], { exit: "dead", firstRaid: 1 });
      // Extracted on the chain: done.
      const done = entryReq(s.matchId, u);
      assert.equal((await enterRaid(db, done)).firstRaid, true);
      await extractAll(done, [], { firstRaid: 4 });
      const after = await enterRaid(db, entryReq(s.matchId, u));
      assert.equal(after.status, "accepted");
      assert.equal(after.firstRaid, undefined, "the chain is completed");
    }
  });

  test("loot v2: an entry releases nothing (the lost pool is closed); risk units count only stake items; a bound item is marked in the snapshot", async () => {
    await bulkPool(60);
    const s = shardReq({ boss: { kind: "commander", zone: "radar" } });
    await openShard(db, s);
    const u = await makeUser(db);
    const rifle = await makeItem(db, { def: "rifle", rarity: 1, ownerId: u });
    const bound = await makeItem(db, { def: "pistol", rarity: 1, ownerId: u, bound: true });
    const worn = await makeItem(db, { def: "armor_2", rarity: 1, dur: STAKE.MIN_DUR * 100 - 1, ownerId: u });
    const bp = await makeItem(db, { def: "backpack_1", rarity: 0, ownerId: u });
    const lock = await lockLoadout(db, u, [
      { key: "w1", itemId: rifle, def: "rifle", qty: 1 },
      { key: "w2", itemId: bound, def: "pistol", qty: 1 },
      { key: "armor", itemId: worn, def: "armor_2", qty: 1 },
      { key: "bp", itemId: bp, def: "backpack_1", qty: 1 },
    ]);
    assert.ok(lock.ok, JSON.stringify(lock));
    const e = entryReq(s.matchId, u, lock.ok ? lock.loadoutId : "");
    const r = await enterRaid(db, e);
    assert.deepEqual([r.status, r.pool, r.bossFill], ["accepted", [], []]);
    const snap = new Map(r.snapshot!.entries.map((x) => [x.uid, x]));
    assert.equal(snap.get(bound)?.bound, true);
    assert.equal(snap.get(rifle)?.bound, undefined);
    const row = (await db.select().from(raidEntries).where(eq(raidEntries.entryId, e.entryId)))[0]!;
    assert.deepEqual([row.riskUnits, row.released], [2, 0], "rifle and backpack: the worn-down armor and the bound pistol are no stake");
    assert.equal((await raidRow(s.matchId)).poolReleased, 0);
    assert.equal((await db.select().from(itemEvents).where(eq(itemEvents.reason, "alloc"))).length, 0);
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from items where state = 'lost_pool'`);
    assert.equal(Number(n.rows[0]!.n), 60, "the closed pool's rows are never taken");
  });

  test("demo shards lock nothing and release nothing (the entry still exists)", async () => {
    await bulkPool(60);
    const s = shardReq({ mode: "demo", boss: { kind: "foreman", zone: "elevator" } });
    await openShard(db, s);
    const p = await geared();
    const e = entryReq(s.matchId, p.userId, p.loadoutId);
    const r = await enterRaid(db, e);
    assert.deepEqual([r.status, r.snapshot, r.pool.length, r.bossFill.length], ["accepted", null, 0, 0]);
    const lo = (await db.select().from(loadouts).where(eq(loadouts.id, p.loadoutId)))[0]!;
    assert.equal(lo.status, "locked", "the loadout never enters a demo shard");
    const rifle = (await db.select().from(items).where(eq(items.id, p.rifle)))[0]!;
    assert.equal(rifle.matchId, null);
    const row = (await db.select().from(raidEntries).where(eq(raidEntries.entryId, e.entryId)))[0]!;
    assert.deepEqual([row.status, row.freeKit, row.loadoutId], ["active", true, null]);
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from items where state = 'lost_pool'`);
    assert.equal(Number(n.rows[0]!.n), 60);
  });
});

describe("raids/enter concurrency", () => {
  test("entries racing on one shard never deadlock; the same entry twice at once is admitted once", async () => {
    await bulkPool(80);
    const s = shardReq({ boss: { kind: "commander", zone: "radar" } });
    await openShard(db, s);
    const ps = await Promise.all([geared(), geared(), geared()]);
    const reqs = ps.map((p) => entryReq(s.matchId, p.userId, p.loadoutId));
    const res = await Promise.all([...reqs.map((r) => enterRaid(db, r)), enterRaid(db, reqs[0]!)]);
    assert.ok(res.every((r) => r.status === "accepted"), JSON.stringify(res.map((r) => r.reason)));
    assert.deepEqual(res[3], res[0], "the duplicate got the stored response");
    const rows = await db.select().from(raidEntries).where(eq(raidEntries.matchId, s.matchId));
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => r.released === 0 && r.status === "active"));
    assert.ok(res.every((r) => r.pool.length === 0 && r.bossFill.length === 0), "loot v2 releases nothing");
  });
});

describe("world/event", () => {
  test("boss_killed is stored once", async () => {
    const s = shardReq({ boss: { kind: "foreman", zone: "elevator" } });
    await openShard(db, s);
    const ev = { matchId: s.matchId, cycleId: CYCLE, kind: "boss_killed" as const, boss: "foreman" as const, by: "Nick", atMs: 900_000 };
    assert.equal((await recordWorldEvent(db, ev)).status, "applied");
    assert.equal((await recordWorldEvent(db, { ...ev, by: "Other" })).status, "duplicate");
    assert.equal((await recordWorldEvent(db, { ...ev, matchId: randomUUID() })).status, "unknown");
    const r = await raidRow(s.matchId);
    assert.equal(r.bossKilledBy, "Nick");
    assert.ok(r.bossKilledAt);
  });
});
