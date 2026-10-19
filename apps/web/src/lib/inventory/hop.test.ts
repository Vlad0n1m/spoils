/**
 * The hop through a gate on W (WP-8; docs/HEX_WORLD.md §7.4–§7.6) against the package's own test database:
 * reserve / commit / abort / arrive with a lost answer, a repeat or a crash at every step, the room's end with hops
 * in flight, the voids, the rejoin by the hop's state, the session's legs at its final exit, P-7 from the victim's
 * entry, `First crossing`, the nightly transit check — and a soak of random hops where no uid is ever duplicated
 * or lost.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_8_gates_hop \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/inventory/hop.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "hop-test-secret-0123456789abcdef";
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.SESSION_SECRET ??= "hop-test-session-secret-0123456789";
process.env.WORLD_HOSTS_PER_SERVER = "1";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  EVAC,
  INTEGRITY,
  SERVER,
  FIRST_CROSSING,
  GATE,
  GATE_FLAG,
  HOP,
  NEWBIE,
  PROTOCOL_V,
  SEAT,
  TILE,
  hexLayout,
  itemsHashOf,
  joinTicketPayload,
  parseTileKey,
  slotBetween,
  tileCycleNow,
  worldMetaFile,
  type EdgeSlot,
  type HopCommitted,
  type MatchEndReport,
  type PlayerExitReport,
  type ShardOpenRequest,
  type TransitItem,
  type TransitSnapshot,
} from "@extract/shared";
import { addStack } from "./transition";
import { lockLoadout } from "./loadout";
import { applyEnd, applyExit, voidOrphans } from "./raids";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "./test-db";
import { enterRaid, openTileRoom } from "./world";
import { abortHop, arriveHop, commitHop, expireStaleHops, partyHoldId, reserveHop, snapshotStakeCents } from "./hop";
import { arriveHopChecked, corruptHop } from "./hop-corrupt";
import { transitSnapshotSchema } from "./report-schemas";
import { hostAssignment } from "../world/assignment";
import { recordHeartbeat } from "../world/heartbeat";
import { hexJoin } from "../lobby/join";
import { transitCheck, transitMismatches } from "../admin/invariants/transit";
import { loadoutMatchCheck } from "../admin/invariants/loadout-match";
import { transitLoader } from "../integrity/detectors/loaders/transit";
import { EVENT_LOADERS } from "../integrity/detectors/loaders";
import { transitDetector } from "../integrity/detectors/events";
import { tileCoEntries } from "../integrity/weak";
import { resetSeasonCache } from "../season/config";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  // WP-14's chat (migration 040): the feed lines an exit posts (boss_killed, legendary_extracted).
  await db.execute(sql`truncate table chat_messages, chat_channel_settings restart identity`);
});

const L = hexLayout();
const META = worldMetaFile("s1a")!;
const W = "eu1";
const HOST = "eu1-h1";
const MIN = 60_000;
/**
 * The tests' clock: the latest moment before now that is 33 min into the 45-min grid — then every fixture tile
 * (wipe offsets 5, 10, 15, 20, 30 min) has 17+ min left in the cycle its room is opened for, so a test that runs
 * minutes of W's time never crosses a wipe whatever the time of day (the past: a loadout locked at the real time
 * never looks expired).
 */
const NOW = (() => {
  const real = Date.now();
  const at = 33 * 60_000;
  return real - ((((real - at) % TILE.CYCLE_MS) + TILE.CYCLE_MS) % TILE.CYCLE_MS);
})();
/** L0 tiles: two T1 (A, C), their T2 neighbours (B of A; D of C) and the T3 behind D. */
const A = "1,0";
const B = "2,0";
const C = "1,-1";
const D = "2,-2";
const T3 = "1,-2";
const hashOf = (k: string) => META.tiles.find((m) => m.key === k)!.hash;
const slot = (from: string, to: string) => slotBetween(parseTileKey(from)!, parseTileKey(to)!) as EdgeSlot;

interface Room {
  key: string;
  matchId: string;
  cycle: number;
}

function openReq(key: string, now: number): ShardOpenRequest {
  const t = L.byKey.get(key)!;
  const c = tileCycleNow(t.phase, now);
  return {
    matchId: randomUUID(),
    cycleId: c.cycle,
    shard: 0,
    roomId: `room-${key}`,
    mode: "live",
    mapId: t.mapId as ShardOpenRequest["mapId"],
    matchSeed: 7,
    startsAt: c.startsAt,
    entryClosesAt: c.lobbyCloseAt,
    endsAt: c.wipeAt,
    boss: null,
    nextBoss: null,
    serverId: HOST,
    instanceId: "inst-1",
    tile: { worldId: W, tileKey: key, tileCycle: c.cycle, layoutId: "s1a", mapHash: hashOf(key), siteKind: "idle", reopen: 0, reopenEmpty: false, protocolV: PROTOCOL_V, hostPath: "/h1" },
  };
}

/** A running tile room with a fresh heartbeat and `leftMs` to its wipe (the phases of the tiles differ: the tests pin it). */
async function room(key: string, leftMs = 30 * MIN): Promise<Room> {
  const req = openReq(key, NOW);
  const r = await openTileRoom(db, req, new Date(NOW));
  assert.ok(r.ok, JSON.stringify(r));
  await db.execute(sql`update raids set ends_at = ${new Date(NOW + leftMs)} where match_id = ${req.matchId}`);
  await beat(req.matchId, key, req.cycleId);
  return { key, matchId: req.matchId, cycle: req.cycleId };
}

async function beat(matchId: string, key: string, cycle: number, at = NOW, seatHolders = 0, bySide: Record<string, number> = {}) {
  await recordHeartbeat(db, {
    serverId: HOST,
    instanceId: "inst-1",
    worldId: W,
    at,
    rooms: [{ matchId, tileKey: key, tileCycle: cycle, seatHolders, humans: seatHolders, bodies: 0, runtimesLeft: 400, stepP99: 3, bySide, active: 0, asleep: false, evacLeft: EVAC.PAID_PER_CYCLE }],
  }, at);
}

async function world(): Promise<{ a: Room; b: Room }> {
  const r = await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW);
  assert.ok(r.ok);
  return { a: await room(A), b: await room(B) };
}

interface Player {
  userId: string;
  nick: string;
  rifle: string;
  armor: string;
  bp: string;
  loadoutId: string;
}

/** A veteran (past the first raid, NEWBIE.RAIDS counted raids) with a rifle, armor_2, backpack_1 and 60 light ammo, locked. */
async function player(opts: { newbie?: boolean; firstRaid?: boolean; rarity?: number } = {}): Promise<Player> {
  const nick = `p${randomUUID().slice(0, 8)}`;
  const userId = await makeUser(db, nick);
  const rarity = opts.rarity ?? 1;
  const rifle = await makeItem(db, { def: "rifle", rarity, ownerId: userId, lockRaids: 2 });
  const armor = await makeItem(db, { def: "armor_2", rarity, dur: 90, ownerId: userId });
  const bp = await makeItem(db, { def: "backpack_1", rarity: 0, ownerId: userId });
  await db.transaction((tx) => addStack(tx, userId, "ammo_light", 100));
  const lock = await lockLoadout(db, userId, [
    { key: "w1", itemId: rifle, def: "rifle", qty: 1 },
    { key: "armor", itemId: armor, def: "armor_2", qty: 1 },
    { key: "bp", itemId: bp, def: "backpack_1", qty: 1 },
    { key: "p0", def: "ammo_light", qty: 60 },
  ]);
  assert.ok(lock.ok, JSON.stringify(lock));
  if (!opts.firstRaid) {
    const n = opts.newbie ? 1 : NEWBIE.RAIDS;
    for (let i = 0; i < n; i++) {
      await db.execute(sql`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at)
        values (${randomUUID()}, ${randomUUID()}, ${userId}, 'extract', '{"firstRaid": 4}'::jsonb, ${10 * MIN}, ${new Date(NOW - 86_400_000)})`);
    }
  }
  return { userId, nick, rifle, armor, bp, loadoutId: lock.ok ? lock.loadoutId : "" };
}

/** The player's session admitted into room `r` (raids/enter). */
async function enter(p: Player, r: Room, free = false): Promise<string> {
  const entryId = randomUUID();
  const res = await enterRaid(db, { matchId: r.matchId, entryId, userId: p.userId, loadoutId: free ? "" : p.loadoutId, atMs: MIN, targets: 0, bossAlive: false }, new Date(NOW));
  assert.equal(res.status, "accepted", res.reason);
  return entryId;
}

function gear(p: Player): TransitItem[] {
  return [
    { key: "w1", uid: p.rifle, def: "rifle", qty: 1, rarity: 1, dur: 100, mag: 30, origin: "loadout" },
    { key: "armor", uid: p.armor, def: "armor_2", qty: 1, rarity: 1, dur: 40, origin: "loadout" },
    { key: "bp", uid: p.bp, def: "backpack_1", qty: 1, rarity: 0, dur: 100, origin: "loadout" },
    { key: "p0", def: "ammo_light", qty: 30, rarity: 0, dur: 0, origin: "store" },
  ];
}

function snap(p: Player, s: { hopId: string; entryId: string; legNo: number; from: Room; fromSlot: EdgeSlot; items?: TransitItem[]; guildId?: string | null; kills?: TransitSnapshot["leg"]["kills"]; victims?: string[]; bossHits?: TransitSnapshot["leg"]["bossHits"]; bossKills?: number }): TransitSnapshot {
  const items = s.items ?? gear(p);
  const tier = L.byKey.get(s.from.key)!.tier;
  const tierMs: [number, number, number, number] = [0, 0, 0, 0];
  tierMs[tier - 1] = 5 * MIN;
  return {
    v: 1,
    hopId: s.hopId,
    entryId: s.entryId,
    legNo: s.legNo,
    userId: p.userId,
    nickname: p.nick,
    guildId: s.guildId ?? null,
    level: 1,
    guest: false,
    loadoutId: p.loadoutId,
    fromTile: s.from.key,
    fromSlot: s.fromSlot,
    sessionMs: 5 * MIN,
    hp: 80,
    items,
    res: [],
    creditedTiers: 1 << tier,
    gateFlags: 0,
    leg: {
      legNo: s.legNo,
      matchId: s.from.matchId,
      tileKey: s.from.key,
      tier,
      enteredAtMs: MIN,
      leftAtMs: 6 * MIN,
      stats: { shotsFired: 4, dmgDealt: 30, containersSearched: 3, corpsesSearched: 0, bossKills: s.bossKills ?? 0, npcKills: 2, guardKills: 0 },
      tierMs,
      victims: s.victims ?? [],
      kills: s.kills ?? [],
      bossHits: s.bossHits ?? [],
    },
    itemsHash: itemsHashOf(items),
  };
}

async function reserve(p: Player, entryId: string, from: Room, to: string, legNo = 0, over: Partial<Parameters<typeof reserveHop>[1]> = {}, now = NOW) {
  const hopId = over.hopId ?? randomUUID();
  const out = await reserveHop(db, {
    hopId,
    entryId,
    userId: p.userId,
    legNo,
    fromMatch: from.matchId,
    toTile: to,
    slot: slot(from.key, to),
    kitCents: 5_000,
    clientMapHash: hashOf(to),
    ...over,
  }, now);
  return { hopId, res: out.res };
}

/** reserve + commit (+ arrive in B unless `arrive` is false) of one hop; the committed answer. */
async function hop(p: Player, entryId: string, from: Room, to: Room, legNo: number, items?: TransitItem[], now = NOW, arrive = true, leg: Partial<Parameters<typeof snap>[1]> = {}): Promise<{ hopId: string; res: HopCommitted }> {
  const { hopId, res } = await reserve(p, entryId, from, to.key, legNo, {}, now);
  assert.equal(res.status, "reserved", JSON.stringify(res));
  const c = await commitHop(db, { hopId, snapshot: snap(p, { hopId, entryId, legNo, from, fromSlot: slot(from.key, to.key), items, ...leg }) }, now + 3_000);
  assert.equal(c.status, 200, JSON.stringify(c.res));
  if (arrive) assert.equal((await arriveHop(db, { hopId, matchId: to.matchId, by: "client" }, now + 4_000)).res.status, "arrived");
  return { hopId, res: c.res as HopCommitted };
}

async function itemRow(id: string) {
  const r = await db.execute<{ state: string; match_id: string | null; owner_id: string | null; loadout_id: string | null; lock_raids: number; scored_at: Date | null; found_by: string | null; mint_class: string | null; bound: boolean }>(sql`
    select state, match_id, owner_id, loadout_id, lock_raids, scored_at, found_by, mint_class, bound from items where id = ${id}`);
  return r.rows[0]!;
}
async function entryRow(id: string) {
  const r = await db.execute<{ status: string; match_id: string; leg_no: number; tile_key: string }>(sql`select status, match_id, leg_no, tile_key from raid_entries where entry_id = ${id}`);
  return r.rows[0]!;
}
async function hopState(id: string): Promise<string | undefined> {
  return (await db.execute<{ state: string }>(sql`select state from raid_hops where hop_id = ${id}`)).rows[0]?.state;
}
async function stackOf(userId: string, def: string): Promise<number> {
  return Number((await db.execute<{ qty: number }>(sql`select qty from stash_stacks where user_id = ${userId} and def_id = ${def}`)).rows[0]?.qty ?? 0);
}
function sigOk(t: { sig: string } & Parameters<typeof joinTicketPayload>[0]): boolean {
  const { sig, ...rest } = t;
  return createHmac("sha256", process.env.GAME_SERVER_HMAC_SECRET!).update(joinTicketPayload(rest)).digest("hex") === sig;
}
function exit(p: Player, matchId: string, entryId: string, over: Partial<PlayerExitReport> = {}): PlayerExitReport {
  return {
    matchId,
    userId: p.userId,
    exit: "extract",
    atMs: 10 * MIN,
    kills: 0,
    level: 1,
    extracted: [],
    lost: [],
    destroyed: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 1, corpsesSearched: 0, bossKills: 0, npcKills: 0, guardKills: 0 },
    entryId,
    enteredAtMs: MIN,
    victims: [],
    ...over,
  };
}
function endOf(r: Room, over: Partial<MatchEndReport> = {}): MatchEndReport {
  return {
    matchId: r.matchId,
    mapId: L.byKey.get(r.key)!.mapId as MatchEndReport["mapId"],
    matchSeed: 7,
    startedAt: NOW - 30 * MIN,
    endedAt: NOW,
    participants: [],
    leftOnMap: [],
    minted: [],
    cycleId: r.cycle,
    shard: 0,
    entries: [],
    ...over,
  };
}

describe("reserve → commit → arrive (HW §7.6)", () => {
  test("the happy path moves the session, its gear and its loadout to B exactly once; the ticket admits that hop", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId, res } = await reserve(p, e, a, B);
    assert.equal(res.status, "reserved");
    if (res.status !== "reserved") return;
    assert.deepEqual({ toMatch: res.toMatch, tileKey: res.tileKey, hostPath: res.hostPath, mapHash: res.mapHash }, { toMatch: b.matchId, tileKey: B, hostPath: "/h1", mapHash: hashOf(B) });
    const claims = await db.execute<{ kind: string; match_id: string }>(sql`select kind, match_id from seat_claims where entry_id = ${e} and kind = 'hop'`);
    assert.equal(claims.rows.length, 1);
    assert.equal(claims.rows[0]!.match_id, b.matchId);
    // Nothing moved at the reserve.
    assert.equal((await itemRow(p.rifle)).match_id, a.matchId);

    const s = snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) });
    const c = await commitHop(db, { hopId, snapshot: s }, NOW + 3_000);
    assert.equal(c.status, 200);
    assert.equal(c.res.status, "committed");
    const cr = c.res as HopCommitted;
    assert.equal(cr.ticket.hopId, hopId);
    assert.equal(cr.ticket.matchId, b.matchId);
    assert.equal(cr.ticket.tileKey, B);
    assert.ok(sigOk(cr.ticket), "the transit ticket is signed with its hop");
    for (const id of [p.rifle, p.armor, p.bp]) assert.equal((await itemRow(id)).match_id, b.matchId, "gear follows the session");
    assert.deepEqual({ ...(await entryRow(e)) }, { status: "active", match_id: b.matchId, leg_no: 1, tile_key: B });
    const lo = await db.execute<{ match_id: string }>(sql`select match_id from loadouts where id = ${p.loadoutId}`);
    assert.equal(lo.rows[0]!.match_id, b.matchId);
    const legs = await db.execute<{ leg_no: number; match_id: string; left_at: Date | null }>(sql`select leg_no, match_id, left_at from raid_legs where entry_id = ${e} order by leg_no`);
    assert.equal(legs.rows.length, 2);
    assert.equal(legs.rows[0]!.match_id, a.matchId);
    assert.ok(legs.rows[0]!.left_at, "leg A closed");
    assert.equal(legs.rows[1]!.match_id, b.matchId);
    assert.equal(legs.rows[1]!.left_at, null, "leg B open");
    assert.equal(await hopState(hopId), "committed");

    // A repeat (the answer was lost): the same route, a fresh ticket, nothing moves twice.
    const again = await commitHop(db, { hopId, snapshot: s }, NOW + 5_000);
    assert.equal(again.status, 200);
    assert.equal((again.res as HopCommitted).toMatch, b.matchId);
    const ev = await db.execute<{ n: number }>(sql`select count(*)::int as n from item_events where ref_id = ${hopId} and reason = 'hop'`);
    assert.equal(ev.rows[0]!.n, 3, "three uniques journaled once");

    // Arrive: once with the snapshot, then already_arrived.
    const ar = await arriveHop(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 6_000);
    assert.equal(ar.res.status, "arrived");
    if (ar.res.status === "arrived") assert.equal(ar.res.snapshot.itemsHash, s.itemsHash);
    const ar2 = await arriveHop(db, { hopId, matchId: b.matchId, by: "server" }, NOW + 7_000);
    const { snapshot: resent, ...rest2 } = ar2.res as Extract<typeof ar2.res, { status: "already_arrived" }>;
    assert.deepEqual(rest2, { status: "already_arrived", entryId: e, legNo: 1 });
    assert.equal(resent?.itemsHash, s.itemsHash, "the same snapshot again while the session is on that leg (п. 562)");
    assert.equal(await hopState(hopId), "arrived");
    assert.equal((await transitMismatches(db, new Date(0))).length, 0);
  });

  test("double arrive in one tick (client and server): exactly one gets the snapshot", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId } = await hop(p, e, a, b, 0, undefined, NOW, false);
    const rs = await Promise.all([
      arriveHop(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 4_000),
      arriveHop(db, { hopId, matchId: b.matchId, by: "server" }, NOW + 4_000),
      arriveHop(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 4_000),
    ]);
    assert.equal(rs.filter((r) => r.res.status === "arrived").length, 1);
    assert.equal(rs.filter((r) => r.res.status === "already_arrived").length, 2);
  });

  test("a repeat after a lost arrive answer brings the snapshot again while the session is on that leg in B — not after its exit", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId } = await hop(p, e, a, b, 0, undefined, NOW, false);
    const first = await arriveHop(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 4_000);
    assert.equal(first.res.status, "arrived");
    // The answer was lost: the repeat (B's own retry) gets the same snapshot; the hop stays arrived once.
    const again = await arriveHop(db, { hopId, matchId: b.matchId, by: "server" }, NOW + 5_000);
    assert.equal(again.res.status, "already_arrived");
    if (again.res.status !== "already_arrived" || first.res.status !== "arrived") return;
    assert.equal(again.res.legNo, 1);
    assert.deepEqual(again.res.snapshot, first.res.snapshot);
    const arrivedBy = await db.execute<{ arrived_by: string }>(sql`select arrived_by from raid_hops where hop_id = ${hopId}`);
    assert.equal(arrivedBy.rows[0]!.arrived_by, "client", "the first arrive's mark stays");
    // Into another room: refused as before.
    assert.deepEqual((await arriveHop(db, { hopId, matchId: a.matchId, by: "client" }, NOW + 5_000)).res, { status: "refused", reason: "wrong_room" });
    // The session's exit settled: no snapshot any more.
    const ex = await applyExit(db, exit(p, b.matchId, e, { legNo: 1 } as Partial<PlayerExitReport>));
    assert.ok(ex, "exit applied");
    const late = await arriveHop(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 6_000);
    assert.deepEqual(late.res, { status: "already_arrived", entryId: e, legNo: 1 });
  });

  test("no snapshot again once the session moved on through the next gate", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const h1 = await hop(p, e, a, b, 0);
    const h2 = await hop(p, e, b, a, 1);
    void h2;
    const late = await arriveHop(db, { hopId: h1.hopId, matchId: b.matchId, by: "server" }, NOW + 8_000);
    assert.deepEqual(late.res, { status: "already_arrived", entryId: e, legNo: 1 });
  });

  test("an arrive into the wrong room or before the commit is refused", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId } = await reserve(p, e, a, B);
    assert.deepEqual((await arriveHop(db, { hopId, matchId: b.matchId, by: "client" }, NOW)).res, { status: "refused", reason: "not_committed" });
    await commitHop(db, { hopId, snapshot: snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) }) }, NOW + 3_000);
    assert.deepEqual((await arriveHop(db, { hopId, matchId: a.matchId, by: "client" }, NOW)).res, { status: "refused", reason: "wrong_room" });
  });

  test("a reserve repeat answers the same route; a second gate at once is busy", async () => {
    const { a } = await world();
    const p = await player();
    const e = await enter(p, a);
    const r1 = await reserve(p, e, a, B);
    const again = await reserve(p, e, a, B, 0, { hopId: r1.hopId });
    assert.equal(again.res.status, "reserved");
    const other = await reserve(p, e, a, C);
    assert.deepEqual(other.res, { status: "denied", deny: "busy" });
  });
});

describe("crash at every step (HW §7.6 «Сбои»)", () => {
  test("abort after a lost commit answer returns the ticket and never unfreezes", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId } = await hop(p, e, a, b, 0, undefined, NOW, false);
    const r = await abortHop(db, { hopId, entryId: e, fromMatch: a.matchId }, NOW + 9_000);
    assert.equal(r.status, "committed");
    if (r.status === "committed") {
      assert.equal(r.ticket.hopId, hopId);
      assert.equal(r.toMatch, b.matchId);
    }
    assert.equal(await hopState(hopId), "committed");
  });

  test("abort of a reserve: aborted, claims gone, a late commit is refused; repeats answer aborted", async () => {
    const { a } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId } = await reserve(p, e, a, B);
    assert.deepEqual(await abortHop(db, { hopId, entryId: e, fromMatch: a.matchId }, NOW + 1_000), { status: "aborted" });
    assert.deepEqual(await abortHop(db, { hopId, entryId: e, fromMatch: a.matchId }, NOW + 2_000), { status: "aborted" });
    const claims = await db.execute(sql`select 1 from seat_claims where entry_id = ${e} and kind = 'hop'`);
    assert.equal(claims.rows.length, 0);
    const c = await commitHop(db, { hopId, snapshot: snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) }) }, NOW + 3_000);
    assert.deepEqual({ status: c.status, res: c.res }, { status: 409, res: { status: "refused", reason: "aborted" } });
    assert.equal((await itemRow(p.rifle)).match_id, a.matchId, "nothing moved");
  });

  test("an abort of a reserve W never saw leaves a tombstone: the late reserve is refused", async () => {
    const { a } = await world();
    const p = await player();
    const e = await enter(p, a);
    const hopId = randomUUID();
    assert.deepEqual(await abortHop(db, { hopId, entryId: e, fromMatch: a.matchId }, NOW), { status: "aborted" });
    const late = await reserve(p, e, a, B, 0, { hopId });
    assert.deepEqual(late.res, { status: "denied", deny: "busy" });
    assert.equal(await hopState(hopId), "aborted");
  });

  test("commit after RESERVE_TTL_MS → 409 and `expired`; the claim goes", async () => {
    const { a } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId } = await reserve(p, e, a, B);
    const c = await commitHop(db, { hopId, snapshot: snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) }) }, NOW + HOP.RESERVE_TTL_MS);
    assert.deepEqual({ status: c.status, res: c.res }, { status: 409, res: { status: "refused", reason: "expired" } });
    assert.equal(await hopState(hopId), "expired");
    assert.equal((await db.execute(sql`select 1 from seat_claims where entry_id = ${e} and kind = 'hop'`)).rows.length, 0);
    assert.equal((await itemRow(p.rifle)).match_id, a.matchId);
    // The session can try again (its one open hop is closed).
    assert.equal((await reserve(p, e, a, B, 0, {}, NOW + HOP.RESERVE_TTL_MS + 1)).res.status, "reserved");
  });

  test("host B dead between reserve and commit → 409, the raider in A keeps everything", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId } = await reserve(p, e, a, B);
    // B's host dies right after the reserve: its last heartbeat is older than SERVER.OFFLINE_AFTER_MS by the commit.
    await db.execute(sql`update room_heartbeats set at = ${new Date(NOW - SERVER.OFFLINE_AFTER_MS)} where match_id = ${b.matchId}`);
    const c = await commitHop(db, { hopId, snapshot: snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) }) }, NOW + 3_000);
    assert.deepEqual(c.res, { status: "refused", reason: "dest_offline" });
    assert.equal((await entryRow(e)).match_id, a.matchId);
    for (const id of [p.rifle, p.armor, p.bp]) assert.equal((await itemRow(id)).match_id, a.matchId);
    assert.equal(await hopState(hopId), "expired");
  });

  test("a commit is refused when B is closer than COMMIT_MIN_LEFT_MS to its wipe, or the snapshot lies", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    let { hopId } = await reserve(p, e, a, B);
    await db.execute(sql`update raids set ends_at = ${new Date(NOW + HOP.COMMIT_MIN_LEFT_MS)} where match_id = ${b.matchId}`);
    let c = await commitHop(db, { hopId, snapshot: snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) }) }, NOW + 1_000);
    assert.deepEqual(c.res, { status: "refused", reason: "dest_closing" });
    await db.execute(sql`update raids set ends_at = ${new Date(NOW + 30 * MIN)} where match_id = ${b.matchId}`);
    ({ hopId } = await reserve(p, e, a, B, 0, {}, NOW + 2_000));
    const bad = snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) });
    c = await commitHop(db, { hopId, snapshot: { ...bad, itemsHash: "00000000" } }, NOW + 3_000);
    assert.deepEqual(c.res, { status: "refused", reason: "hash_mismatch" });
    ({ hopId } = await reserve(p, e, a, B, 0, {}, NOW + 4_000));
    c = await commitHop(db, { hopId, snapshot: snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B), guildId: randomUUID() }) }, NOW + 5_000);
    assert.deepEqual(c.res, { status: "refused", reason: "guild_mismatch" });
  });

  test("a uid that does not check out is dropped (hop_dropped), the rest moves; the transit check names the hop", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const stranger = await makeItem(db, { def: "rifle", rarity: 2, ownerId: p.userId });
    const items = [...gear(p), { key: "b0", uid: stranger, def: "rifle", qty: 1, rarity: 2, dur: 100, origin: "loadout" as const }];
    const { hopId } = await hop(p, e, a, b, 0, items, NOW, false);
    assert.equal((await itemRow(stranger)).state, "in_stash", "a stash item never enters the raid through a hop");
    const ev = await db.execute<{ reason: string }>(sql`select reason from item_events where item_id = ${stranger} and ref_id = ${hopId}`);
    assert.deepEqual(ev.rows.map((x) => x.reason), ["hop_dropped"]);
    const ar = await arriveHop(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 5_000);
    assert.ok(ar.res.status === "arrived" && !ar.res.snapshot.items.some((i) => i.uid === stranger), "B never gets it");
    const bad = await transitMismatches(db, new Date(0));
    assert.deepEqual(bad.map((x) => [x.hopId, x.missing, x.extra]), [[hopId, 1, 0]]);
    const loaded = await transitLoader({ db, now: new Date(), seasonId: "s", seasonEndsAt: null, rosterLockAt: null });
    assert.equal(loaded[0]?.hopId, hopId);
    assert.equal(EVENT_LOADERS.transit_conservation, transitLoader, "A-13 registered: the nightly run reads it (not loader_missing)");
    const run = await transitDetector.run({ db, now: new Date(), seasonId: "s", seasonEndsAt: null, rosterLockAt: null });
    const r = Array.isArray(run) ? { drafts: run, status: "ok" } : { status: "ok", ...run };
    assert.equal(r.status, "ok", "the nightly run shows transit_conservation ok (not waiting / loader_missing)");
    assert.equal(r.drafts.length, 1);
  });

  test("a snapshot that lists one uid twice (in items, or in items and destroyed) is refused bad_snapshot: nothing moves, the hop closes", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const rifle = gear(p)[0]!;
    const cases: Array<{ name: string; items: TransitItem[]; destroyed?: TransitItem[] }> = [
      { name: "twice in items", items: [...gear(p), { ...rifle, key: "b0" }] },
      { name: "twice in items, the second upper-case", items: [...gear(p), { ...rifle, key: "b0", uid: p.rifle.toUpperCase() }] },
      { name: "in items and destroyed", items: gear(p), destroyed: [{ ...gear(p)[1]!, dur: 0 }] },
    ];
    let at = NOW;
    for (const k of cases) {
      const { hopId, res } = await reserve(p, e, a, B, 0, {}, at);
      assert.equal(res.status, "reserved", `${k.name}: ${JSON.stringify(res)}`);
      const base = snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B), items: k.items });
      const s: TransitSnapshot = { ...base, ...(k.destroyed ? { destroyed: k.destroyed } : {}) };
      assert.ok(transitSnapshotSchema.safeParse(s).success, `${k.name}: the route's schema lets it through to W's check`);
      const c = await commitHop(db, { hopId, snapshot: s }, at + 1_000);
      assert.deepEqual([c.status, c.res], [409, { status: "refused", reason: "bad_snapshot" }], k.name);
      assert.equal(await hopState(hopId), "expired", `${k.name}: the hop closes (A unfreezes the raider at the gate)`);
      const again = await commitHop(db, { hopId, snapshot: s }, at + 2_000);
      assert.deepEqual([again.status, again.res], [409, { status: "refused", reason: "expired" }], `${k.name}: a retry is refused, not a 500`);
      for (const uid of [p.rifle, p.armor, p.bp]) {
        const row = await itemRow(uid);
        assert.deepEqual([row.state, row.match_id], ["in_raid", a.matchId], `${k.name}: ${uid} stays in A`);
      }
      const en = await entryRow(e);
      assert.deepEqual([en.status, en.match_id, Number(en.leg_no), en.tile_key], ["active", a.matchId, 0, A], `${k.name}: the session stays in A`);
      const moved = await db.execute(sql`select 1 from item_events where ref_id = ${hopId}`);
      assert.equal(moved.rows.length, 0, `${k.name}: nothing journaled for the hop`);
      at += 5_000;
    }
    // The raider then goes through the same gate with a sound snapshot.
    const { hopId } = await hop(p, e, a, b, 0, undefined, at);
    assert.equal(await hopState(hopId), "arrived");
    assert.equal((await itemRow(p.rifle)).match_id, b.matchId);
  });
});

describe("the room's end with hops in flight (HW §7.6)", () => {
  test("A ends with one reserved (MIA by its leg) and one committed (its ticket in the answer); a commit after the end is refused", async () => {
    const { a, b } = await world();
    const p1 = await player();
    const p2 = await player();
    const e1 = await enter(p1, a);
    const e2 = await enter(p2, a);
    const r1 = await reserve(p1, e1, a, B);
    const h2 = await hop(p2, e2, a, b, 0, undefined, NOW, false);
    const mia = exit(p1, a.matchId, e1, { exit: "mia", lost: gear(p1).filter((i) => i.uid).map((i) => ({ uid: i.uid!, def: i.def, qty: 1, rarity: i.rarity, dur: i.dur })) });
    const end = await applyEnd(db, endOf(a, { entries: [e1, e2], inflight: [{ hopId: r1.hopId, entryId: e1, userId: p1.userId, legNo: 0, commitUnreachableMs: 0, report: mia }, { hopId: h2.hopId, entryId: e2, userId: p2.userId, legNo: 0, commitUnreachableMs: 0, report: mia }] }));
    assert.equal(end.status, "applied");
    assert.equal(end.transit?.length, 1);
    assert.equal(end.transit![0]!.hopId, h2.hopId);
    assert.equal(end.transit![0]!.msg.ticket.hopId, h2.hopId);
    assert.equal(await hopState(r1.hopId), "expired");
    assert.equal((await entryRow(e1)).status, "exited", "MIA, not void");
    for (const id of [p1.rifle, p1.armor, p1.bp]) assert.equal((await itemRow(id)).state, "destroyed");
    assert.equal((await entryRow(e2)).status, "active", "the committed session lives on in B");
    assert.equal((await itemRow(p2.rifle)).match_id, b.matchId);
    // A late commit of the reserved hop: refused.
    const late = await commitHop(db, { hopId: r1.hopId, snapshot: snap(p1, { hopId: r1.hopId, entryId: e1, legNo: 0, from: a, fromSlot: slot(A, B) }) }, NOW + 4_000);
    assert.equal(late.status, 409);
    // A repeat of the end still hands the ticket.
    const again = await applyEnd(db, endOf(a, { entries: [e1, e2] }));
    assert.equal(again.status, "duplicate");
    assert.equal(again.transit?.[0]?.hopId, h2.hopId);
  });

  test("W unreachable at A's wipe with a reserved hop (≥ ABORT_AFTER_MS): void — gear back in the stash, not MIA", async () => {
    const { a } = await world();
    const p = await player();
    const e = await enter(p, a);
    const r = await reserve(p, e, a, B);
    const mia = exit(p, a.matchId, e, { exit: "mia", lost: gear(p).filter((i) => i.uid).map((i) => ({ uid: i.uid!, def: i.def, qty: 1, rarity: i.rarity, dur: i.dur })) });
    await applyEnd(db, endOf(a, { entries: [e], inflight: [{ hopId: r.hopId, entryId: e, userId: p.userId, legNo: 0, commitUnreachableMs: HOP.ABORT_AFTER_MS, report: mia }] }));
    assert.equal((await entryRow(e)).status, "voided");
    for (const id of [p.rifle, p.armor, p.bp]) {
      const it = await itemRow(id);
      assert.equal(it.state, "in_stash");
      assert.equal(it.owner_id, p.userId);
    }
    assert.equal(await stackOf(p.userId, "ammo_light"), 100, "leg 0: the loadout's fungibles come back");
  });

  test("applyEnd(B): a session committed into B that never arrived is MIA, not void", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    await hop(p, e, a, b, 0, undefined, NOW, false);
    const end = await applyEnd(db, endOf(b, { entries: [] }));
    assert.equal(end.status, "applied");
    assert.deepEqual(end.voidedEntries, []);
    assert.equal((await entryRow(e)).status, "exited");
    for (const id of [p.rifle, p.armor, p.bp]) assert.equal((await itemRow(id)).state, "destroyed");
    const x = await db.execute<{ exit: string }>(sql`select exit from raid_exits where entry_id = ${e}`);
    assert.equal(x.rows[0]!.exit, "mia");
  });

  test("void of B (its host crashed): only what is in B comes back; fungibles not after a hop", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    await hop(p, e, a, b, 0);
    await db.execute(sql`update raids set server_id = ${HOST}, instance_id = 'inst-1', started = true where match_id in (${a.matchId}, ${b.matchId})`);
    const v = await voidOrphans(db, { serverId: HOST, instanceId: "inst-2", bootedAt: NOW });
    assert.ok(v.voided.includes(b.matchId));
    assert.equal((await entryRow(e)).status, "voided");
    for (const id of [p.rifle, p.armor, p.bp]) assert.equal((await itemRow(id)).state, "in_stash");
    assert.equal(await stackOf(p.userId, "ammo_light"), 40, "the 60 rounds that crossed a gate count as spent");
  });

  test("void of A after a commit never touches the session in B; a reserve out of A expires", async () => {
    const { a, b } = await world();
    const p = await player();
    const q = await player();
    const e = await enter(p, a);
    const eq = await enter(q, a);
    await hop(p, e, a, b, 0);
    const r = await reserve(q, eq, a, B);
    await db.execute(sql`update raids set server_id = 'eu1-h9', instance_id = 'inst-1', started = true where match_id = ${a.matchId}`);
    await voidOrphans(db, { serverId: "eu1-h9", instanceId: "inst-2", bootedAt: NOW });
    assert.equal((await entryRow(e)).status, "active");
    assert.equal((await itemRow(p.rifle)).match_id, b.matchId);
    assert.equal(await hopState(r.hopId), "expired");
    assert.equal((await itemRow(q.rifle)).state, "in_stash");
  });
});

describe("a hop committed into a room that ends or is voided closes with it (plan §5 п. 563)", () => {
  async function hopRow(id: string) {
    const r = await db.execute<{ state: string; reason: string | null; arrived_at: Date | null; closed_at: Date | null }>(sql`
      select state, reason, arrived_at, closed_at from raid_hops where hop_id = ${id}`);
    return r.rows[0]!;
  }
  const hopClaims = async (entryId: string) =>
    Number((await db.execute<{ n: number }>(sql`select count(*)::int as n from seat_claims where entry_id = ${entryId} and kind = 'hop'`)).rows[0]!.n);

  test("B's end: the never-arrived session is MIA and its hop closes (arrived, no arrival time) — no ticket from a repeated end of A, from A's end or from a rejoin", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const h = await hop(p, e, a, b, 0, undefined, NOW, false);
    assert.equal(await hopClaims(e), 1, "the seat in B is held while it may still arrive");
    // A's first end hands the ticket (the session lives in B).
    const endA = await applyEnd(db, endOf(a, { entries: [e] }));
    assert.equal(endA.transit?.[0]?.hopId, h.hopId);
    await applyEnd(db, endOf(b, { entries: [] }));
    const row = await hopRow(h.hopId);
    assert.deepEqual({ state: row.state, reason: row.reason, arrived: row.arrived_at }, { state: "arrived", reason: "mia_unarrived", arrived: null });
    assert.ok(row.closed_at);
    assert.equal(await hopClaims(e), 0);
    assert.equal((await entryRow(e)).status, "exited");
    const again = await applyEnd(db, endOf(a, { entries: [e] }));
    assert.equal(again.status, "duplicate");
    assert.equal(again.transit, undefined, "no ticket into the ended room");
    const j = await hexJoin(db, { kind: "user", userId: p.userId, nickname: p.nick }, { protocolV: PROTOCOL_V, rejoinOnly: true }, NOW + 1_000);
    assert.equal(j.ok && j.body.ticket.hopId !== undefined, false, "no transit ticket from a rejoin");
    // An arrive of the closed hop (a late claim, the old ticket) places nothing.
    const late = await arriveHop(db, { hopId: h.hopId, matchId: b.matchId, by: "server" }, NOW + 5_000);
    assert.equal(late.res.status, "already_arrived");
    assert.equal("snapshot" in late.res ? late.res.snapshot : undefined, undefined);
    assert.deepEqual(await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW + 5_000).then((r) => (r.ok ? r.body.hops : null)), []);
  });

  test("void of B (its host crashed) after the commit, before any arrive: the hop closes (room_void), the gear back — A's end hands out no ticket", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const h = await hop(p, e, a, b, 0, undefined, NOW, false);
    await db.execute(sql`update raids set server_id = 'eu1-h7', instance_id = 'inst-1', started = true where match_id = ${b.matchId}`);
    const v = await voidOrphans(db, { serverId: "eu1-h7", instanceId: "inst-2", bootedAt: NOW });
    assert.deepEqual(v.voided, [b.matchId]);
    const row = await hopRow(h.hopId);
    assert.deepEqual({ state: row.state, reason: row.reason, arrived: row.arrived_at }, { state: "arrived", reason: "room_void", arrived: null });
    assert.equal((await entryRow(e)).status, "voided");
    for (const id of [p.rifle, p.armor, p.bp]) assert.equal((await itemRow(id)).state, "in_stash");
    const endA = await applyEnd(db, endOf(a, { entries: [e] }));
    assert.equal(endA.status, "applied");
    assert.equal(endA.transit, undefined);
    assert.deepEqual(await transitMismatches(db, new Date(0)), [], "the nightly check still reads the closed hop: its uids moved once");
  });

  test("B ends before it asked again after a lost arrive answer (W marked it arrived, B never placed it): void — the gear back, no exit row, not MIA", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const h = await hop(p, e, a, b, 0, undefined, NOW, true);
    assert.equal(await hopState(h.hopId), "arrived");
    // B's end does not list the entry: it never stood on B's map.
    const end = await applyEnd(db, endOf(b, { entries: [] }));
    assert.deepEqual(end.voidedEntries, [e]);
    assert.equal((await entryRow(e)).status, "voided");
    for (const id of [p.rifle, p.armor, p.bp]) {
      const it = await itemRow(id);
      assert.equal(it.state, "in_stash");
      assert.equal(it.owner_id, p.userId);
    }
    assert.equal(await stackOf(p.userId, "ammo_light"), 40, "after a hop the loadout's fungibles count as spent");
    const x = await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_exits where entry_id = ${e}`);
    assert.equal(x.rows[0]!.n, 0, "no MIA exit");
  });

  for (const how of ["end", "void", "corrupt"] as const) {
    test(`a still-frozen A's late commit retry and abort of a hop closed by B's ${how} answer \`settled\` (plan §5 п. 570): never a ticket, nothing moves again`, async () => {
      const { a, b } = await world();
      const p = await player();
      const e = await enter(p, a);
      const h = await hop(p, e, a, b, 0, undefined, NOW, false);
      const s = snap(p, { hopId: h.hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) });
      if (how === "end") await applyEnd(db, endOf(b, { entries: [] }));
      else if (how === "void") {
        await db.execute(sql`update raids set server_id = 'eu1-h6', instance_id = 'inst-1', started = true where match_id = ${b.matchId}`);
        assert.deepEqual((await voidOrphans(db, { serverId: "eu1-h6", instanceId: "inst-2", bootedAt: NOW })).voided, [b.matchId]);
      } else assert.equal((await corruptHop(db, { hopId: h.hopId, matchId: b.matchId, reason: "items_hash" }, NOW + 5_000)).status, "voided");
      const reason = { end: "mia_unarrived", void: "room_void", corrupt: "corrupt" }[how];
      const row = await hopRow(h.hopId);
      assert.deepEqual({ state: row.state, reason: row.reason }, { state: "arrived", reason });
      const c = await commitHop(db, { hopId: h.hopId, snapshot: s }, NOW + 6_000);
      assert.deepEqual({ code: c.status, res: c.res }, { code: 200, res: { status: "settled", reason } });
      assert.deepEqual(await abortHop(db, { hopId: h.hopId, entryId: e, fromMatch: a.matchId }, NOW + 7_000), { status: "settled", reason });
      const ev = await db.execute<{ n: number }>(sql`select count(*)::int as n from item_events where ref_id = ${h.hopId} and reason = 'hop'`);
      assert.equal(ev.rows[0]!.n, 3, "the gear moved once, at the commit");
      assert.notEqual((await entryRow(e)).status, "active", "settled in B");
      for (const id of [p.rifle, p.armor, p.bp]) assert.equal((await itemRow(id)).state, how === "end" ? "destroyed" : "in_stash", `${how}: ${id}`);
      const endA = await applyEnd(db, endOf(a, { entries: [e] }));
      assert.equal(endA.transit, undefined, "A's end hands out no ticket either");
    });
  }
});

describe("rejoin by the hop's state (HW §7.6 step 10)", () => {
  test("reserved → 409 in_transit; committed → a transit ticket into B; arrived → B; aborted → A", async () => {
    const { a, b } = await world();
    const p = await player();
    const c = { kind: "user" as const, userId: p.userId, nickname: p.nick };
    const e = await enter(p, a);
    const join = () => hexJoin(db, c, { protocolV: PROTOCOL_V, rejoinOnly: true }, NOW + 1_000);
    const r = await reserve(p, e, a, B);
    let j = await join();
    assert.equal(j.ok, false);
    if (!j.ok) {
      assert.equal(j.body.error, "in_transit");
      assert.equal(j.body.retryInMs, HOP.REJOIN_RETRY_MS);
    }
    await abortHop(db, { hopId: r.hopId, entryId: e, fromMatch: a.matchId }, NOW);
    j = await join();
    assert.ok(j.ok && j.body.matchId === a.matchId && !j.body.ticket.hopId, "aborted → A");
    const h = await hop(p, e, a, b, 0, undefined, NOW, false);
    j = await join();
    assert.ok(j.ok && j.body.matchId === b.matchId && j.body.ticket.hopId === h.hopId, "committed → B with the hop");
    await arriveHop(db, { hopId: h.hopId, matchId: b.matchId, by: "client" }, NOW);
    j = await join();
    assert.ok(j.ok && j.body.matchId === b.matchId && !j.body.ticket.hopId, "arrived → B, a plain rejoin");
  });

  test("raids/enter never replays the lobby answer of a session that crossed a gate — also once it is committed back into its first room", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const again = () => enterRaid(db, { matchId: a.matchId, entryId: e, userId: p.userId, loadoutId: p.loadoutId, atMs: MIN, targets: 0, bossAlive: false }, new Date(NOW + 9_000));
    // A lost answer of the lobby's own raids/enter is replayed while the session is still on leg 0 in A.
    assert.equal((await again()).status, "accepted");
    await hop(p, e, a, b, 0, undefined, NOW, true);
    let r = await again();
    assert.equal(r.status, "rejected");
    // B → A committed, not yet arrived: the entry names A again, on leg 2 — its lobby answer (the original loadout) is
    // never handed to the host for a second runtime.
    await hop(p, e, b, a, 1, undefined, NOW + 5_000, false);
    assert.equal((await entryRow(e)).match_id, a.matchId);
    r = await again();
    assert.equal(r.status, "rejected");
    assert.equal(r.reason, "already_active");
    assert.equal(r.snapshot ?? null, null);
  });
});

describe("the snapshot W stores for B carries W's own bound (HW §10.2, §10.8)", () => {
  test("a find bound at the commit (past the daily tradable soft cap) and a bound loadout row reach B bound; a tradable find stays unbound", async () => {
    const { a, b } = await world();
    const p = await player();
    await db.execute(sql`update items set bound = true where id = ${p.armor}`);
    const e = await enter(p, a);
    // The player's tradable finds of today are at BUDGET.DAILY_TRADABLE_SOFT_CAP already.
    for (let i = 0; i < 40; i++) {
      await db.execute(sql`insert into items (id, def_id, rarity, durability, state, owner_id, origin, found_by, found_at, mint_class)
        values (${randomUUID()}, 'smg', 1, 100, 'in_stash', ${p.userId}, 'mint', ${p.userId}, ${new Date(NOW - 60_000)}, 'tradable')`);
    }
    const capped = randomUUID();
    const items: TransitItem[] = [
      ...gear(p).map((i) => (i.uid === p.armor ? { ...i, bound: true } : i)),
      { key: "b0", uid: capped, def: "smg", qty: 1, rarity: 2, dur: 100, origin: "mint", src: "mint", mintClass: "tradable", foundBy: p.userId, foundEntryId: e, foundTier: 1, foundAtMs: 2 * MIN },
    ];
    const h = await hop(p, e, a, b, 0, items, NOW, false);
    assert.equal((await itemRow(capped)).bound, true, "W bound the find past the soft cap");
    const arr = await arriveHop(db, { hopId: h.hopId, matchId: b.matchId, by: "client" }, NOW + 4_000);
    assert.equal(arr.res.status, "arrived");
    const got = arr.res.status === "arrived" ? arr.res.snapshot.items : [];
    const byUid = new Map(got.filter((i) => i.uid).map((i) => [i.uid!, i]));
    assert.equal(byUid.get(capped)?.bound, true, "B learns the find is bound");
    assert.equal(byUid.get(p.armor)?.bound, true);
    assert.equal(byUid.get(p.rifle)?.bound, undefined);
    assert.ok(got.every((i) => i.origin === "loadout" || i.origin === "store"));
    assert.equal(arr.res.status === "arrived" ? itemsHashOf(got) === arr.res.snapshot.itemsHash : false, true);
  });
});

describe("reserve refusals with their numbers (HW §7.2, §7.4, §8.5)", () => {
  test("kit_light have/need into T3; a guest never passes", async () => {
    await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW);
    const c = await room(C);
    await room(T3);
    const p = await player();
    const e = await enter(p, c);
    const r = await reserve(p, e, c, T3, 0, { kitCents: 240 });
    assert.deepEqual(r.res, { status: "denied", deny: "kit_light", have: 240, need: GATE.KIT_CENTS[3] });
    assert.equal((await reserve(p, e, c, T3, 0, { kitCents: GATE.KIT_CENTS[3] })).res.status, "reserved");
  });

  test("the commit checks the stake again from the snapshot (W's own reading)", async () => {
    await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW);
    const c = await room(C);
    await room(T3);
    const p = await player({ rarity: 0 });
    const e = await enter(p, c);
    const { hopId } = await reserve(p, e, c, T3, 0, { kitCents: 10_000 });
    const s = snap(p, { hopId, entryId: e, legNo: 0, from: c, fromSlot: slot(C, T3), items: [{ key: "w1", uid: p.rifle, def: "rifle", qty: 1, rarity: 0, dur: 20, origin: "loadout" }] });
    assert.ok(snapshotStakeCents(s) < GATE.KIT_CENTS[3]);
    const r = await commitHop(db, { hopId, snapshot: s }, NOW + 3_000);
    assert.deepEqual(r.res, { status: "refused", reason: "kit_light" });
  });

  test("guild_limit with the side's seats and quota", async () => {
    const { a, b } = await world();
    const p = await player();
    const g = await db.execute<{ id: string }>(sql`insert into guilds (name, tag, created_by) values ('Guild GG', 'GG', ${p.userId}) returning id`);
    const gid = g.rows[0]!.id;
    await db.execute(sql`insert into guild_members (user_id, guild_id, role) values (${p.userId}, ${gid}, 'leader')`);
    const e = await enter(p, a);
    const cap = Math.floor(SEAT.CAP[2] * SEAT.SIDE_SHARE);
    await beat(b.matchId, B, b.cycle, NOW, cap, { [gid]: cap });
    const r = await reserve(p, e, a, B);
    assert.deepEqual(r.res, { status: "denied", deny: "guild_limit", have: cap, need: cap });
  });

  test("tile_full, update_required (map hash), too_late", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    assert.deepEqual((await reserve(p, e, a, B, 0, { clientMapHash: "deadbeef" })).res, { status: "denied", deny: "update_required" });
    await beat(b.matchId, B, b.cycle, NOW, SEAT.CAP[2]);
    assert.deepEqual((await reserve(p, e, a, B)).res, { status: "denied", deny: "tile_full" });
    await beat(b.matchId, B, b.cycle, NOW, 0);
    await db.execute(sql`update raids set ends_at = ${new Date(NOW + GATE.CLOSE_MS)} where match_id = ${b.matchId}`);
    assert.deepEqual((await reserve(p, e, a, B)).res, { status: "denied", deny: "too_late" });
  });

  test("maintenance `closing` (HW §15 step 3, plan §5 p. 115): a reserve a ring outward or along ring 2 is refused, one ring inward and T1 ↔ T1 pass; `announced` and `deploying` refuse nothing", async () => {
    const { a, b } = await world();
    const c = await room(C);
    const d = await room(D);
    // The window as maintenance.sh stores it (ISO UTC): the switch 30 min after the test clock, the lobby closed 25 min ago.
    const store = async (atIn: number) => {
      const at = NOW + atIn;
      const v = { at: new Date(at).toISOString(), bannerFrom: new Date(at - 24 * 60 * MIN).toISOString(), lobbyCloseAt: new Date(at - 55 * MIN).toISOString(), note: null };
      await db.execute(sql`insert into economy_params (key, value) values ('maintenance', ${JSON.stringify(v)}::jsonb)
        on conflict (key) do update set value = excluded.value`);
    };
    const t3 = await room(T3);
    const p = await player();
    const e = await enter(p, a);
    const q = await player();
    const eq = await enter(q, d);
    // Announced (the banner only): every gate as usual — A → B outward, D → the T3 along ring 2.
    await store(2 * 60 * MIN);
    for (const [who, entry, from, to] of [[p, e, a, B], [q, eq, d, T3]] as const) {
      const r = await reserve(who, entry, from, to);
      assert.equal(r.res.status, "reserved", `announced: ${from.key} → ${to} as usual (${JSON.stringify(r.res)})`);
      assert.deepEqual(await abortHop(db, { hopId: r.hopId, entryId: entry, fromMatch: from.matchId }, NOW + 500), { status: "aborted" });
    }
    await store(30 * MIN);
    assert.deepEqual((await reserve(p, e, a, B, 0, {}, NOW + 1_000)).res, { status: "denied", deny: "busy" }, "T1 → T2: a ring outward");
    assert.equal((await reserve(p, e, a, C, 0, {}, NOW + 2_000)).res.status, "reserved", "T1 ↔ T1 stays open");
    // A raider on a T2 (ring 2): along ring 2 (the T3 1,-2) is refused, one ring inward to its T1 passes.
    assert.deepEqual((await reserve(q, eq, d, T3, 0, {}, NOW + 3_000)).res, { status: "denied", deny: "busy" }, "T2 → T3 along ring 2");
    const inward = await reserve(q, eq, d, C, 0, {}, NOW + 4_000);
    assert.equal(inward.res.status, "reserved", JSON.stringify(inward.res));
    // The rim borders no T1: a raider on the T3 3,-3 (ring 3) walks inward to the T2 D — a T1-only drain trapped it there.
    const rim = await room("3,-3");
    const r3 = await player();
    const e3 = await enter(r3, rim);
    const out = await reserve(r3, e3, rim, D, 0, {}, NOW + 5_000);
    assert.equal(out.res.status, "reserved", `ring 3 → ring 2 in closing: ${JSON.stringify(out.res)}`);
    // Deploying (the switch is past, until maintenance.sh cancel): the drain is over — the same gates pass again.
    // Fresh raiders: the ones above hold their reserves.
    await store(-MIN);
    const p2 = await player();
    const e2 = await enter(p2, a);
    const q2 = await player();
    const eq2 = await enter(q2, d);
    for (const [who, entry, from, to, at] of [[p2, e2, a, B, NOW + 6_000], [q2, eq2, d, T3, NOW + 7_000]] as const) {
      const r = await reserve(who, entry, from, to, 0, {}, at);
      assert.equal(r.res.status, "reserved", `deploying: ${from.key} → ${to} as usual (${JSON.stringify(r.res)})`);
    }
    void b;
    void t3;
  });

  test("newcomers: gates closed until the first extraction; fewer than NEWBIE.RAIDS counted raids — no tile with < 15 min", async () => {
    const { a, b } = await world();
    const first = await player({ firstRaid: true });
    const ef = await enter(first, a);
    const resp = await db.execute<{ response: { gateFlags?: number; firstCrossing?: boolean } }>(sql`select response from raid_entries where entry_id = ${ef}`);
    assert.equal(resp.rows[0]!.response.gateFlags, GATE_FLAG.FIRST_RAID | GATE_FLAG.NEWBIE);
    assert.equal(resp.rows[0]!.response.firstCrossing, undefined);
    assert.deepEqual((await reserve(first, ef, a, B)).res, { status: "denied", deny: "first_raid" });
    const nb = await player({ newbie: true });
    const en = await enter(nb, a);
    const r2 = await db.execute<{ response: { gateFlags?: number; firstCrossing?: boolean } }>(sql`select response from raid_entries where entry_id = ${en}`);
    assert.equal(r2.rows[0]!.response.gateFlags, GATE_FLAG.NEWBIE);
    assert.equal(r2.rows[0]!.response.firstCrossing, true, "past the first raid: First crossing runs");
    await db.execute(sql`update raids set ends_at = ${new Date(NOW + NEWBIE.GATE_MIN_LEFT_MS - MIN)} where match_id = ${b.matchId}`);
    assert.deepEqual((await reserve(nb, en, a, B)).res, { status: "denied", deny: "newbie" });
    await db.execute(sql`update raids set ends_at = ${new Date(NOW + NEWBIE.GATE_MIN_LEFT_MS + MIN)} where match_id = ${b.matchId}`);
    assert.equal((await reserve(nb, en, a, B)).res.status, "reserved");
  });

  test("reserve_cooldown: RESERVE_PER_MIN a minute, and a pause after ABORT_STREAK aborts", async () => {
    const w = await world();
    const a = w.a;
    const rooms = (_: Room) => w;
    const p = await player();
    const e = await enter(p, a);
    for (let i = 0; i < HOP.ABORT_STREAK; i++) {
      const r = await reserve(p, e, a, B, 0, {}, NOW + i * 100);
      await abortHop(db, { hopId: r.hopId, entryId: e, fromMatch: a.matchId }, NOW + i * 100 + 50);
    }
    const paused = await reserve(p, e, a, B, 0, {}, NOW + 1_000);
    assert.equal(paused.res.status, "denied");
    if (paused.res.status === "denied") {
      assert.equal(paused.res.deny, "reserve_cooldown");
      assert.ok(paused.res.waitMs! > 0 && paused.res.waitMs! <= HOP.ABORT_PAUSE_MS);
    }
    // After the pause: reserves go again, RESERVE_PER_MIN of them a minute (the aborted ones count too).
    let t = NOW + HOP.ABORT_PAUSE_MS + 1_000;
    await beat(rooms(a).b.matchId, B, rooms(a).b.cycle, t);
    const r3 = await reserve(p, e, a, B, 0, {}, t);
    assert.equal(r3.res.status, "reserved", JSON.stringify(r3.res));
    await commitHop(db, { hopId: r3.hopId, snapshot: { ...snap(p, { hopId: r3.hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) }), itemsHash: "00000000" } }, t + 100);
    t += 200;
    const r4 = await reserve(p, e, a, B, 0, {}, t);
    assert.equal(r4.res.status, "reserved", "a refused commit is no abort: no pause");
    await commitHop(db, { hopId: r4.hopId, snapshot: { ...snap(p, { hopId: r4.hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) }), itemsHash: "00000000" } }, t + 100);
    const r5 = await reserve(p, e, a, B, 0, {}, NOW + 59_000);
    assert.equal(r5.res.status, "denied");
    if (r5.res.status === "denied") {
      assert.equal(r5.res.deny, "reserve_cooldown");
      assert.ok(r5.res.waitMs! > 0 && r5.res.waitMs! <= 60_000);
    }
    await beat(rooms(a).b.matchId, B, rooms(a).b.cycle, NOW + HOP.ABORT_PAUSE_MS + 61_100);
    assert.equal((await reserve(p, e, a, B, 0, {}, NOW + HOP.ABORT_PAUSE_MS + 61_100)).res.status, "reserved");
  });

  test("arrivals_limit: GATE.MAX_ARRIVALS into one tile cycle per session", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    let t = NOW;
    let leg = 0;
    const fresh = async () => {
      await beat(a.matchId, A, a.cycle, t);
      await beat(b.matchId, B, b.cycle, t);
    };
    for (let i = 0; i < GATE.MAX_ARRIVALS; i++) {
      await hop(p, e, a, b, leg++, undefined, t);
      t += 61_000;
      await fresh();
      await hop(p, e, b, a, leg++, undefined, t);
      t += 61_000;
      await fresh();
    }
    assert.deepEqual((await reserve(p, e, a, B, leg, {}, t)).res, { status: "denied", deny: "arrivals_limit" });
  });

  test("a party's hold: the first reserve holds seats for the mates at the gate; the mate takes it; an abort frees it", async () => {
    const { a, b } = await world();
    const p = await player();
    const q = await player();
    const party = randomUUID();
    const ep = await enter(p, a);
    const eq = await enter(q, a);
    const r1 = await reserve(p, ep, a, B, 0, { partyId: party, partyNear: 1 });
    assert.equal(r1.res.status, "reserved");
    const hid = partyHoldId(party, b.matchId);
    const h = await db.execute<{ seats: number }>(sql`select seats from seat_claims where id = ${hid}`);
    assert.equal(h.rows[0]?.seats, 1);
    // B fills up meanwhile: the mate still gets the held seat.
    await beat(b.matchId, B, b.cycle, NOW, SEAT.CAP[2]);
    const r2 = await reserve(q, eq, a, B, 0, { partyId: party });
    assert.equal(r2.res.status, "reserved");
    assert.equal((await db.execute(sql`select 1 from seat_claims where id = ${hid}`)).rows.length, 0, "the hold is used up");
    await abortHop(db, { hopId: r1.hopId, entryId: ep, fromMatch: a.matchId }, NOW);
    // A party that cannot fit whole: party_no_room.
    await beat(b.matchId, B, b.cycle, NOW, SEAT.CAP[2] - 2);
    const r3 = await reserve(p, ep, a, B, 0, { partyId: party, partyNear: 3 }, NOW + 1_000);
    assert.deepEqual(r3.res, { status: "denied", deny: "party_no_room" });
  });
});

describe("the session at its final exit (HW §7.5)", () => {
  async function season() {
    const start = Math.floor(NOW / 86_400_000) * 86_400_000 - 7 * 86_400_000;
    await db.execute(sql`
      insert into seasons (id, name, starts_at, ends_at, rules_version, status)
      values ('hopS', 'Season hop', ${new Date(start)}, ${new Date(start + 100 * 86_400_000)}, '1.0-draft', 'live')`);
    resetSeasonCache();
  }

  test("a find on T3 → two hops → extract on T1: created once, scored once, lock_raids −1 once, onMapMs Σ legs", async () => {
    await season();
    await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW);
    const c = await room(C);
    const d = await room(D);
    const t3 = await room(T3);
    const p = await player();
    const e = await enter(p, c);
    const find = randomUUID();
    const withFind = (): TransitItem[] => [...gear(p), { key: "b0", uid: find, def: "smg", qty: 1, rarity: 2, dur: 100, origin: "mint", src: "mint", mintClass: "tradable", foundBy: p.userId, foundEntryId: e, foundTier: 3, foundAtMs: 2 * MIN }];
    // C → T3 (the find is made there) → D → C.
    const fresh = async (t: number) => {
      for (const r of [c, d, t3]) await beat(r.matchId, r.key, r.cycle, t);
    };
    await hop(p, e, c, t3, 0);
    await fresh(NOW + 61_000);
    const h2 = await hop(p, e, t3, d, 1, withFind(), NOW + 61_000);
    let it = await itemRow(find);
    assert.deepEqual({ state: it.state, match: it.match_id, by: it.found_by, cls: it.mint_class, owner: it.owner_id }, { state: "in_raid", match: d.matchId, by: p.userId, cls: "tradable", owner: null });
    const minted = await db.execute<{ match_id: string; reason: string }>(sql`select match_id, reason from item_events where item_id = ${find}`);
    assert.deepEqual(minted.rows.map((x) => ({ ...x })), [{ match_id: t3.matchId, reason: "mint_found" }], "the minting room's journal (mint_conservation)");
    await fresh(NOW + 122_000);
    await hop(p, e, d, c, 2, withFind().map((i) => (i.uid === find ? { ...i, origin: "loadout" as const } : i)), NOW + 122_000);
    assert.equal((await itemRow(find)).match_id, c.matchId);
    assert.equal(h2.res.toMatch, d.matchId);
    const x = await applyExit(db, exit(p, c.matchId, e, {
      legNo: 3,
      extracted: [
        { uid: p.rifle, def: "rifle", qty: 1, rarity: 1, dur: 100 },
        { uid: find, def: "smg", qty: 1, rarity: 2, dur: 100 },
      ],
      lost: [],
      // A server that lists the carried find again as a find: the row a hop made goes the usual way, never twice.
      finds: [{ uid: find, src: "mint", cls: "tradable", tier: 3, by: p.userId, entry: e, atMs: 2 * MIN }],
    }), new Date(NOW + 9 * MIN));
    assert.equal(x.status, "applied");
    it = await itemRow(find);
    assert.equal(it.state, "in_stash");
    assert.equal(it.owner_id, p.userId);
    assert.ok(it.scored_at, "scored with the session's extract row");
    assert.equal((await itemRow(p.rifle)).lock_raids, 1, "lock_raids −1 once a session");
    const ex = await db.execute<{ on_map_ms: number }>(sql`select on_map_ms from raid_exits where entry_id = ${e}`);
    assert.equal(Number(ex.rows[0]!.on_map_ms), 9 * MIN, "Σ legs by W's clock: the lobby entry to the final exit");
    const legs = await db.execute<{ n: number; open: number }>(sql`select count(*)::int as n, count(*) filter (where left_at is null)::int as open from raid_legs where entry_id = ${e}`);
    assert.deepEqual({ ...legs.rows[0] }, { n: 4, open: 0 });
    const ext = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_points where source = 'extract' and user_id = ${p.userId}`);
    assert.equal(ext.rows[0]!.n, 1, "one extract row for the session");
    assert.equal((await transitMismatches(db, new Date(0))).length, 0);
    const lm = await db.transaction((tx) => loadoutMatchCheck.run(tx));
    assert.equal(lm.count, 0);
    const tc = await db.transaction((tx) => transitCheck.run(tx));
    assert.equal(tc.count, 0);
  });

  test("XP and stats are the session's: the legs' counters add up, a hop never settles anything", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    await hop(p, e, a, b, 0);
    assert.equal((await db.execute(sql`select 1 from raid_exits where entry_id = ${e}`)).rows.length, 0, "a hop runs no applyExit");
    const r = await applyExit(db, exit(p, b.matchId, e, { exit: "dead", legNo: 1, stats: { shotsFired: 1, dmgDealt: 0, containersSearched: 1, corpsesSearched: 0, bossKills: 0, npcKills: 1, guardKills: 0 } }), new Date(NOW + 60_000));
    assert.equal(r.status, "applied");
    const x = await db.execute<{ npc_kills: number }>(sql`select npc_kills from raid_exits where entry_id = ${e}`);
    assert.equal(x.rows[0]!.npc_kills, 3, "2 in leg A + 1 in leg B");
  });

  test("P-7: the victim died, changed guild and entered the same room again before the killer's exit — the kill is of the killed session's guild", async () => {
    const { a } = await world();
    const killer = await player();
    const victim = await player();
    const g1 = (await db.execute<{ id: string }>(sql`insert into guilds (name, tag, created_by) values ('One', 'ONE', ${victim.userId}) returning id`)).rows[0]!.id;
    const g2 = (await db.execute<{ id: string }>(sql`insert into guilds (name, tag, created_by) values ('Two', 'TWO', ${killer.userId}) returning id`)).rows[0]!.id;
    await db.execute(sql`insert into guild_members (user_id, guild_id, role) values (${victim.userId}, ${g1}, 'leader')`);
    const ek = await enter(killer, a);
    const ev1 = await enter(victim, a);
    // The victim dies (its exit settles), leaves guild One for Two and enters the same room again.
    await applyExit(db, exit(victim, a.matchId, ev1, { exit: "dead", killedBy: killer.nick, killedByRole: 0, lost: [] }));
    await db.execute(sql`delete from guild_members where user_id = ${victim.userId}`);
    await db.execute(sql`insert into guild_members (user_id, guild_id, role) values (${victim.userId}, ${g2}, 'member')`);
    const v2 = await lockLoadout(db, victim.userId, []);
    void v2;
    const ev2 = await enter(victim, a, true);
    assert.notEqual(ev1, ev2);
    await applyExit(db, exit(killer, a.matchId, ek, {
      kills: 1,
      victims: [victim.userId],
      victimKills: [{ victimUserId: victim.userId, victimEntryId: ev1, atMs: 5 * MIN, tier: 1, victimStakeCents: 900, victimOnMapMs: 4 * MIN, victimDmgDealt: 12 }],
    }));
    const k = await db.execute<{ victim_entry_id: string; victim_guild_id: string | null; victim_stake_cents: number; tier: number; killed_at: Date | null }>(sql`
      select victim_entry_id, victim_guild_id::text as victim_guild_id, victim_stake_cents, tier, killed_at from pvp_kills where killer_id = ${killer.userId}`);
    assert.equal(k.rows.length, 1);
    assert.equal(k.rows[0]!.victim_entry_id, ev1, "the killed session, not the newer one");
    assert.equal(k.rows[0]!.victim_guild_id, g1, "the guild of the killed session");
    assert.equal(k.rows[0]!.victim_stake_cents, 900);
    assert.equal(k.rows[0]!.tier, 1);
    assert.ok(k.rows[0]!.killed_at);
    const rk = await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_kills where entry_id = ${ek}`);
    assert.equal(rk.rows[0]!.n, 1);
  });

  test("First crossing: the flag once, and only after the return to T1 with an extract — W checks the route in the legs", async () => {
    const { a, b } = await world();
    const fresh = async (t: number) => {
      for (const r of [a, b]) await beat(r.matchId, r.key, r.cycle, t);
    };
    // Died on T2 with the quest on step 2: nothing.
    const p = await player();
    const e = await enter(p, a);
    await hop(p, e, a, b, 0);
    await applyExit(db, exit(p, b.matchId, e, { exit: "dead", legNo: 1, firstCrossing: FIRST_CROSSING.RETURN }));
    assert.equal(await stackOf(p.userId, FIRST_CROSSING.REWARD_DEF), 0);
    // The host says done, the session never crossed a gate: W's legs say no.
    const p2 = await player();
    const e2 = await enter(p2, a);
    await applyExit(db, exit(p2, a.matchId, e2, { firstCrossing: FIRST_CROSSING.DONE }));
    assert.equal(await stackOf(p2.userId, FIRST_CROSSING.REWARD_DEF), 0, "no crossing in raid_legs: no flare");
    // T1 → T2 (30 min left) → T1, extract: the flare, once a player.
    const p3 = await player();
    const e3 = await enter(p3, a);
    await hop(p3, e3, a, b, 0);
    await fresh(NOW + 61_000);
    await hop(p3, e3, b, a, 1, undefined, NOW + 61_000);
    await applyExit(db, exit(p3, a.matchId, e3, { legNo: 2, firstCrossing: FIRST_CROSSING.DONE }), new Date(NOW + 2 * MIN));
    assert.equal(await stackOf(p3.userId, FIRST_CROSSING.REWARD_DEF), FIRST_CROSSING.REWARD_QTY);
    await lockLoadout(db, p3.userId, []);
    const e4 = await enter(p3, a, true);
    const r = await db.execute<{ response: { firstCrossing?: boolean } }>(sql`select response from raid_entries where entry_id = ${e4}`);
    assert.equal(r.rows[0]!.response.firstCrossing, undefined, "done: no more First crossing");
    await applyExit(db, exit(p3, a.matchId, e4, { firstCrossing: FIRST_CROSSING.DONE }), new Date(NOW + 3 * MIN));
    assert.equal(await stackOf(p3.userId, FIRST_CROSSING.REWARD_DEF), FIRST_CROSSING.REWARD_QTY, "once a player");
    // The T2 room had less than NEWBIE.FIRST_CROSSING_MIN_LEFT_MS when the session crossed into it: no flare.
    await db.execute(sql`update raids set ends_at = ${new Date(NOW + NEWBIE.FIRST_CROSSING_MIN_LEFT_MS - MIN)} where match_id = ${b.matchId}`);
    const p5 = await player();
    const e5 = await enter(p5, a);
    await fresh(NOW + 122_000);
    await hop(p5, e5, a, b, 0, undefined, NOW + 122_000);
    await fresh(NOW + 183_000);
    await hop(p5, e5, b, a, 1, undefined, NOW + 183_000);
    await applyExit(db, exit(p5, a.matchId, e5, { legNo: 2, firstCrossing: FIRST_CROSSING.DONE }), new Date(NOW + 4 * MIN));
    assert.equal(await stackOf(p5.userId, FIRST_CROSSING.REWARD_DEF), 0, "crossed into a T2 too close to its wipe");
  });
});

describe("bosses and kills of a session's legs (GS P-6, P-7; HW §7.5)", () => {
  async function season() {
    const start = Math.floor(NOW / 86_400_000) * 86_400_000 - 7 * 86_400_000;
    await db.execute(sql`
      insert into seasons (id, name, starts_at, ends_at, rules_version, status)
      values ('hopS', 'Season hop', ${new Date(start)}, ${new Date(start + 100 * 86_400_000)}, '1.0-draft', 'live')`);
    resetSeasonCache();
  }
  async function route4(p: Player, e: string, rooms: { c: Room; d: Room; t3: Room }, legs: Array<Partial<Parameters<typeof snap>[1]>>) {
    const { c, d, t3 } = rooms;
    const fresh = async (t: number) => {
      for (const r of [c, d, t3]) await beat(r.matchId, r.key, r.cycle, t);
    };
    // C (T1, leg 0) → T3 (leg 1) → D (T2, leg 2) → C (leg 3): four legs.
    await hop(p, e, c, t3, 0, undefined, NOW, true, legs[0] ?? {});
    await fresh(NOW + 61_000);
    await hop(p, e, t3, d, 1, undefined, NOW + 61_000, true, legs[1] ?? {});
    await fresh(NOW + 122_000);
    await hop(p, e, d, c, 2, undefined, NOW + 122_000, true, legs[2] ?? {});
  }
  async function rooms() {
    await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW);
    return { c: await room(C), d: await room(D), t3: await room(T3) };
  }
  async function bossRows(userId: string) {
    const r = await db.execute<{ raw_points: number; points: number; tier: number; leg_no: number; zero_reason: string | null }>(sql`
      select raw_points, points, tier, leg_no, zero_reason from season_points where source = 'boss' and user_id = ${userId}`);
    return r.rows.map((x) => ({ raw: Number(x.raw_points), points: Number(x.points), tier: Number(x.tier), legNo: Number(x.leg_no) }));
  }

  test("a session of 4 legs with one boss gives 1 boss — also when two legs list the same boss life", async () => {
    await season();
    const rs = await rooms();
    const p = await player();
    const e = await enter(p, rs.c);
    const boss = { bossId: `${rs.t3.matchId}#n7`, kind: "warden" as const, tier: 3 as const, dmgBps: 10_000 };
    // The Warden falls on T3 in leg 1; leg 2 (D) lists the same life again (a room counting the session's damage by its
    // entry would): one boss life.
    await route4(p, e, rs, [{}, { bossKills: 1, bossHits: [boss] }, { bossHits: [boss] }]);
    const x = await applyExit(db, exit(p, rs.c.matchId, e, { legNo: 3, bossHits: [] }), new Date(NOW + 4 * MIN));
    assert.equal(x.status, "applied");
    const ex = await db.execute<{ boss_kills: number }>(sql`select boss_kills from raid_exits where entry_id = ${e}`);
    assert.equal(Number(ex.rows[0]!.boss_kills), 1, "raid_exits.boss_kills: the legs' kills summed");
    const hits = await db.execute<{ leg_no: number; boss_id: string }>(sql`select leg_no, boss_id from raid_boss_hits where entry_id = ${e} order by leg_no`);
    assert.deepEqual(hits.rows.map((h) => [Number(h.leg_no), h.boss_id]), [[1, boss.bossId], [2, boss.bossId]], "rows by (entry, leg, boss)");
    const rows = await bossRows(p.userId);
    assert.equal(rows.length, 1, "one boss row a session");
    assert.deepEqual(rows[0], { raw: 45, points: 45, tier: 3, legNo: 2 }, "BOSS_POINTS T3 × 1 — once, on the leg that met it");
  });

  test("an older room that reports boss kills but no hits: each kill is a share-1 hit on the leg's tier", async () => {
    await season();
    const rs = await rooms();
    const p = await player();
    const e = await enter(p, rs.c);
    await route4(p, e, rs, [{}, { bossKills: 1 }, {}]);
    await applyExit(db, exit(p, rs.c.matchId, e, { legNo: 3 }), new Date(NOW + 4 * MIN));
    const ex = await db.execute<{ boss_kills: number }>(sql`select boss_kills from raid_exits where entry_id = ${e}`);
    assert.equal(Number(ex.rows[0]!.boss_kills), 1);
    assert.deepEqual(await bossRows(p.userId), [{ raw: 45, points: 45, tier: 3, legNo: 2 }]);
    // A single-leg hex session killing a boss on T2 counts too (the host sends bossHits: [], stats.bossKills 1).
    const q = await player();
    const eq = await enter(q, rs.d);
    await applyExit(db, exit(q, rs.d.matchId, eq, { stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 1, npcKills: 0, guardKills: 0 }, bossHits: [] }), new Date(NOW + 9 * MIN));
    assert.deepEqual(await bossRows(q.userId), [{ raw: 30, points: 30, tier: 2, legNo: 1 }]);
  });

  test("a kill in leg 2 is journaled on leg 2 (pvp_kills.leg_no, the season row's leg), on that leg's tier", async () => {
    await season();
    const rs = await rooms();
    const p = await player();
    const v = await player();
    const ev = await enter(v, rs.d);
    const e = await enter(p, rs.c);
    const kill = { victimUserId: v.userId, victimEntryId: ev, atMs: 3 * MIN, tier: 2 as const, victimStakeCents: 900, victimOnMapMs: 2 * MIN, victimDmgDealt: 5 };
    await route4(p, e, rs, [{}, {}, { kills: [kill], victims: [v.userId] }]);
    await applyExit(db, exit(p, rs.c.matchId, e, { legNo: 3 }), new Date(NOW + 4 * MIN));
    const k = await db.execute<{ leg_no: number; tier: number }>(sql`select leg_no, tier from pvp_kills where killer_id = ${p.userId}`);
    assert.deepEqual(k.rows.map((x) => [Number(x.leg_no), Number(x.tier)]), [[2, 2]]);
    const sp = await db.execute<{ leg_no: number; tier: number }>(sql`select leg_no, tier from season_points where source = 'pvp' and user_id = ${p.userId}`);
    assert.deepEqual(sp.rows.map((x) => [Number(x.leg_no), Number(x.tier)]), [[3, 2]], "season rows count legs from 1");
  });
});

describe("a snapshot that does not add up (HW §7.6 step 8)", () => {
  async function flagsOf(hopId: string) {
    const r = await db.execute<{ rule: string; evidence: Record<string, { severity?: number; by?: string; kind?: string; voided?: boolean }> }>(sql`
      select rule, evidence from integrity_flags where subject_id like ${"%@" + hopId}`);
    return r.rows.map((x) => ({ rule: x.rule, ...x.evidence.transit_conservation }));
  }

  test("B refuses it and tells W: the A-13 flag of severity 3, the session voided — gear back, the hop closed; a repeat is ignored", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId } = await hop(p, e, a, b, 0);
    const r = await corruptHop(db, { hopId, matchId: b.matchId, reason: "items_hash", got: "00000000", want: "11111111" }, NOW + 5_000);
    assert.deepEqual(r, { status: "voided" });
    assert.equal((await entryRow(e)).status, "voided");
    for (const id of [p.rifle, p.armor, p.bp]) assert.equal((await itemRow(id)).state, "in_stash", "nothing lost to it");
    const h = await db.execute<{ state: string; reason: string }>(sql`select state, reason from raid_hops where hop_id = ${hopId}`);
    assert.deepEqual({ ...h.rows[0] }, { state: "arrived", reason: "corrupt" });
    const f = await flagsOf(hopId);
    assert.equal(f.length, 1);
    assert.equal(f[0]!.rule, "A-13");
    assert.equal(f[0]!.severity, 3);
    assert.equal(f[0]!.by, "B");
    assert.deepEqual(await corruptHop(db, { hopId, matchId: b.matchId, reason: "items_hash" }, NOW + 6_000), { status: "ignored" });
    // B's end later: the voided session is neither MIA nor settled again.
    const end = await applyEnd(db, endOf(b, { entries: [] }));
    assert.equal(end.status, "applied");
    assert.equal((await db.execute(sql`select 1 from raid_exits where entry_id = ${e}`)).rows.length, 0);
    assert.equal((await itemRow(p.rifle)).state, "in_stash");
  });

  test("W finds it at the arrive (the stored snapshot lost an item): refused, never handed out, settled the same way", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const { hopId } = await hop(p, e, a, b, 0, undefined, NOW, false);
    await db.execute(sql`
      update raid_hops set snapshot = jsonb_set(snapshot, '{items}', (snapshot->'items') - 0) where hop_id = ${hopId}`);
    const r = await arriveHopChecked(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 4_000);
    assert.equal(r.status, 409);
    assert.deepEqual(r.res, { status: "refused", reason: "hash_mismatch" });
    assert.equal((await entryRow(e)).status, "voided");
    for (const id of [p.rifle, p.armor, p.bp]) assert.equal((await itemRow(id)).state, "in_stash");
    const f = await flagsOf(hopId);
    assert.equal(f.length, 1);
    assert.equal(f[0]!.by, "W");
    assert.equal(f[0]!.severity, 3);
    // The client's join again: the hop is closed — no snapshot, nothing placed.
    const again = await arriveHopChecked(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 5_000);
    assert.notEqual(again.res.status, "arrived");
  });
});

describe("lock order (plan §5 decision 541)", () => {
  test("a late reserve racing the commit of the same session, and two reserves into one room, never deadlock", async () => {
    const { a, b } = await world();
    for (let i = 0; i < 12; i++) {
      const p = await player();
      const q = await player();
      const e = await enter(p, a);
      const eq = await enter(q, a);
      const t = NOW + i * 1_000;
      const r = await reserve(p, e, a, B, 0, {}, t);
      assert.equal(r.res.status, "reserved");
      const s = snap(p, { hopId: r.hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B) });
      // The same session's second reserve (a new hop id), its commit, and another raider's reserve into B, at once.
      const [c, late, other] = await Promise.all([
        commitHop(db, { hopId: r.hopId, snapshot: s }, t + 500),
        reserve(p, e, a, B, 0, {}, t + 500),
        reserve(q, eq, a, B, 0, {}, t + 500),
      ]);
      assert.equal(c.status, 200);
      assert.equal(late.res.status, "denied", "one open hop a session");
      assert.equal(other.res.status, "reserved");
      void b;
    }
  });

  test("two rooms with crossing committed hops (A→B and B→A, neither arrived) end at the same moment: both ends apply, never a deadlock (plan §5 п. 571)", async () => {
    for (let i = 0; i < 3; i++) {
      await resetDb(db);
      const { a, b } = await world();
      const p = await player();
      const q = await player();
      const ep = await enter(p, a);
      const eq = await enter(q, b);
      const x = await hop(p, ep, a, b, 0, undefined, NOW, false);
      const y = await hop(q, eq, b, a, 0, undefined, NOW, false);
      // The worst interleaving, forced: a third session holds both hops while the two ends start, so each end is parked on
      // its first hop lock; then both go at once. Locking «into me» first and «out of me» after it (the order before п. 571),
      // each end then holds the hop the other one waits for — Postgres kills one with «deadlock detected».
      const blocker = await pool.connect();
      try {
        await blocker.query("begin");
        await blocker.query("select hop_id from raid_hops where hop_id = any($1::uuid[]) for update", [[x.hopId, y.hopId]]);
        const ends = Promise.allSettled([applyEnd(db, endOf(a, { entries: [] })), applyEnd(db, endOf(b, { entries: [] }))]);
        for (let k = 0; k < 500; k++) {
          // Both ends parked on a lock the blocker holds (pg_locks: a waiting request of each backend).
          const w = await blocker.query<{ n: number }>(`
            select count(distinct l.pid)::int as n from pg_locks l join pg_stat_activity s on s.pid = l.pid
            where not l.granted and l.locktype in ('transactionid', 'tuple') and s.datname = current_database() and l.pid <> pg_backend_pid()`);
          if (Number(w.rows[0]!.n) >= 2) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        await blocker.query("commit");
        const [ra, rb] = await ends;
        assert.equal(ra.status, "fulfilled", ra.status === "rejected" ? String(ra.reason) : "");
        assert.equal(rb.status, "fulfilled", rb.status === "rejected" ? String(rb.reason) : "");
        const endA = (ra as PromiseFulfilledResult<Awaited<ReturnType<typeof applyEnd>>>).value;
        const endB = (rb as PromiseFulfilledResult<Awaited<ReturnType<typeof applyEnd>>>).value;
        assert.deepEqual([endA.status, endB.status], ["applied", "applied"]);
      } finally {
        blocker.release();
      }
      // Each session was committed into the other room and never arrived: MIA there; both hops closed with it.
      assert.equal((await entryRow(ep)).status, "exited");
      assert.equal((await entryRow(eq)).status, "exited");
      for (const h of [x, y]) assert.equal(await hopState(h.hopId), "arrived");
      for (const id of [p.rifle, p.armor, p.bp, q.rifle, q.armor, q.bp]) assert.equal((await itemRow(id)).state, "destroyed");
    }
  });
});

describe("the world feed at the exit (HW §11.1)", () => {
  test("a hex session's exit posts boss_killed (the leg's tile and tier) and legendary_extracted", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const legendary = await makeItem(db, { def: "smg", rarity: 3, ownerId: p.userId });
    await db.execute(sql`update items set state = 'in_raid', match_id = ${a.matchId}, owner_id = null where id = ${legendary}`);
    // The boss falls in leg A (its trophy rides in the leg), the legendary comes out of B.
    const { hopId } = await reserve(p, e, a, B);
    const s = snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B), items: [...gear(p), { key: "b0", uid: legendary, def: "smg", qty: 1, rarity: 3, dur: 100, origin: "loadout" }] });
    s.leg.bossTrophies = ["warden"];
    s.leg.stats.bossKills = 1;
    assert.equal((await commitHop(db, { hopId, snapshot: s }, NOW + 3_000)).status, 200);
    await arriveHop(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 4_000);
    await applyExit(db, exit(p, b.matchId, e, { legNo: 1, extracted: [{ uid: legendary, def: "smg", qty: 1, rarity: 3, dur: 100 }] }));
    const lines = await db.execute<{ body: string }>(sql`select body from chat_messages where channel like 'sys:%' order by id`);
    const text = lines.rows.map((x) => x.body).join(" | ");
    assert.match(text, /killed the Warden on .+ \(T1\)/);
    assert.match(text, /extracted a legendary/);
  });
});

describe("the integrity hints read gate arrivals (GS §8.2, weak.ts)", () => {
  test("two accounts arriving through gates into the same rooms within a minute count as tile co-entries", async () => {
    const a = await makeUser(db);
    const b = await makeUser(db);
    const ea = randomUUID();
    const eb = randomUUID();
    for (const [u, e] of [[a, ea], [b, eb]] as const) {
      await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, status, created_at, leg_no)
        values (${e}, ${randomUUID()}, 1, ${u}, 'exited', ${new Date(NOW - 3_600_000)}, ${INTEGRITY.WEAK.TILE_ENTRIES})`);
    }
    for (let i = 0; i < INTEGRITY.WEAK.TILE_ENTRIES; i++) {
      const m = randomUUID();
      const at = NOW - 3_000_000 + i * 60_000;
      await db.execute(sql`insert into raid_legs (entry_id, leg_no, match_id, entered_at) values (${ea}, ${i + 1}, ${m}, ${new Date(at)}), (${eb}, ${i + 1}, ${m}, ${new Date(at + 20_000)})`);
    }
    const pairs = await tileCoEntries(db, [a], new Date(NOW));
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0]!.tiles, INTEGRITY.WEAK.TILE_ENTRIES);
  });
});

describe("assignment and the sweeper", () => {
  test("open hops into the host's rooms are in the assignment; a stale reserve is expired by the world minute", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const r = await reserve(p, e, a, B);
    const asg = await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW + 1_000);
    assert.ok(asg.ok);
    if (asg.ok) assert.deepEqual(asg.body.hops.map((h) => [h.hopId, h.state, h.toMatch]), [[r.hopId, "reserved", b.matchId]]);
    assert.equal(await expireStaleHops(db, NOW + HOP.RESERVE_TTL_MS), 1);
    assert.equal(await hopState(r.hopId), "expired");
  });
});

describe("soak: random hops with lost answers, repeats and aborts (no uid duplicated or lost)", () => {
  test("30 sessions × random hops between four tiles; every uid ends in exactly one place, the transit check is clean", async () => {
    await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW);
    const rooms = new Map<string, Room>();
    for (const k of [A, B, C, D]) rooms.set(k, await room(k, 40 * MIN));
    const nbr: Record<string, string[]> = { [A]: [B, C], [B]: [A], [C]: [A, D], [D]: [C] };
    let seed = 12345;
    const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
    const players: Array<{ p: Player; e: string; at: string; leg: number; t: number }> = [];
    for (let i = 0; i < 30; i++) {
      const p = await player();
      const start = rnd() < 0.5 ? A : C;
      players.push({ p, e: await enter(p, rooms.get(start)!), at: start, leg: 0, t: NOW });
    }
    const all = players.flatMap((x) => [x.p.rifle, x.p.armor, x.p.bp]);
    for (let round = 0; round < 6; round++) {
      for (const s of players) {
        const from = rooms.get(s.at)!;
        const to = nbr[s.at]![Math.floor(rnd() * nbr[s.at]!.length)]!;
        s.t += 70_000;
        for (const r of rooms.values()) await beat(r.matchId, r.key, r.cycle, s.t);
        const rs = await reserve(s.p, s.e, from, to, s.leg, {}, s.t);
        if (rs.res.status !== "reserved") continue;
        const roll = rnd();
        const sn = snap(s.p, { hopId: rs.hopId, entryId: s.e, legNo: s.leg, from, fromSlot: slot(s.at, to) });
        if (roll < 0.15) {
          // A gave up before the commit: abort.
          await abortHop(db, { hopId: rs.hopId, entryId: s.e, fromMatch: from.matchId }, s.t + 1_000);
          continue;
        }
        if (roll < 0.25) {
          // The reserve's TTL ran out before the commit.
          await commitHop(db, { hopId: rs.hopId, snapshot: sn }, s.t + HOP.RESERVE_TTL_MS);
          continue;
        }
        const c = await commitHop(db, { hopId: rs.hopId, snapshot: sn }, s.t + 1_000);
        assert.equal(c.status, 200);
        if (roll < 0.45) {
          // The commit's answer was lost: a repeat and an abort both answer the commit.
          assert.equal((await commitHop(db, { hopId: rs.hopId, snapshot: sn }, s.t + 1_500)).status, 200);
          assert.equal((await abortHop(db, { hopId: rs.hopId, entryId: s.e, fromMatch: from.matchId }, s.t + 9_000)).status, "committed");
        }
        if (roll < 0.9) await arriveHop(db, { hopId: rs.hopId, matchId: rooms.get(to)!.matchId, by: roll < 0.6 ? "client" : "server" }, s.t + 2_000);
        s.at = to;
        s.leg++;
      }
    }
    // Every session ends: half extract, half die.
    for (const s of players) {
      const r = rooms.get(s.at)!;
      const ex = rnd() < 0.5;
      const items = [p0(s.p.rifle, "rifle", 1), p0(s.p.armor, "armor_2", 1), p0(s.p.bp, "backpack_1", 0)];
      const res = await applyExit(db, exit(s.p, r.matchId, s.e, { exit: ex ? "extract" : "dead", legNo: s.leg, extracted: ex ? items : [], lost: ex ? [] : items }));
      assert.equal(res.status, "applied", `${s.e} in ${s.at}`);
    }
    for (const r of rooms.values()) await applyEnd(db, endOf(r, { entries: [] }));
    const places = await db.execute<{ id: string; state: string; n: number }>(sql`
      select id::text as id, state, (select count(*)::int from items j where j.id = i.id) as n from items i
      where id in (${sql.join(all.map((x) => sql`${x}::uuid`), sql`, `)})`);
    assert.equal(places.rows.length, all.length, "no uid lost");
    for (const x of places.rows) assert.ok(x.state === "in_stash" || x.state === "destroyed", `${x.id} ends in one place (${x.state})`);
    assert.equal((await transitMismatches(db, new Date(0))).length, 0, "transit_conservation");
    const open = await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_entries where status = 'active'`);
    assert.equal(open.rows[0]!.n, 0);
    const lm = await db.transaction((tx) => loadoutMatchCheck.run(tx));
    assert.equal(lm.count, 0);
  });
});

function p0(uid: string, def: string, rarity: number) {
  return { uid, def, qty: 1, rarity, dur: 50 };
}

describe("the snapshot's wire shape (report-schemas)", () => {
  test("the party drop and the HUD's XP estimate cross the gate (plan §5 п. 565); a malformed XP is refused", async () => {
    const p = await player();
    const room0: Room = { key: A, matchId: randomUUID(), cycle: 0 };
    const s0 = snap(p, { hopId: randomUUID(), entryId: randomUUID(), legNo: 0, from: room0, fromSlot: slot(A, B) });
    const s1 = { ...s0, partyId: randomUUID(), dropId: randomUUID(), xp: { raidXp: 120, containers: 9, objectives: 1, victims: [randomUUID()] } };
    const ok = transitSnapshotSchema.safeParse(s1);
    assert.ok(ok.success, JSON.stringify(ok.error?.issues));
    assert.deepEqual((ok.data as TransitSnapshot).xp, s1.xp);
    assert.equal((ok.data as TransitSnapshot).dropId, s1.dropId);
    assert.equal(transitSnapshotSchema.safeParse({ ...s1, xp: { ...s1.xp, raidXp: -1 } }).success, false);
    assert.equal(transitSnapshotSchema.safeParse({ ...s1, xp: { ...s1.xp, extra: 1 } }).success, false);
  });

  test("a tile key's ref and the junk find marks cross as they are (plan WP-8 «От WP-7», HW §7.5); a malformed ref or foundQty above qty is refused", async () => {
    const { a, b } = await world();
    const p = await player();
    const e = await enter(p, a);
    const ref = `${B}@${b.cycle}#0`;
    const items: TransitItem[] = [
      ...gear(p),
      { key: "p1", def: "key_t2", qty: 1, rarity: 1, dur: 0, origin: "store", ref },
      { key: "p2", def: "junk_bolts", qty: 4, rarity: 0, dur: 0, origin: "store", foundQty: 3 },
    ];
    const { hopId } = await reserve(p, e, a, B);
    const s = snap(p, { hopId, entryId: e, legNo: 0, from: a, fromSlot: slot(A, B), items });
    assert.ok(transitSnapshotSchema.safeParse(s).success);
    for (const bad of [{ ...items[4]!, ref: "1,0@x#0" }, { ...items[4]!, ref: "a".repeat(40) }, { ...items[5]!, foundQty: 5 }]) {
      assert.equal(transitSnapshotSchema.safeParse({ ...s, items: [...gear(p), bad] }).success, false, JSON.stringify(bad));
    }
    assert.equal((await commitHop(db, { hopId, snapshot: s }, NOW + 3_000)).status, 200);
    const got = await arriveHop(db, { hopId, matchId: b.matchId, by: "client" }, NOW + 4_000);
    assert.equal(got.res.status, "arrived");
    const back = got.res.status === "arrived" ? got.res.snapshot.items : [];
    assert.equal(back.find((i) => i.def === "key_t2")?.ref, ref);
    assert.equal(back.find((i) => i.def === "junk_bolts")?.foundQty, 3);
  });
});
