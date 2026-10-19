/**
 * WP-10 on the web against the package's own test database (docs/HEX_WORLD.md §9, docs/GUILD_SEASON_RULES.md P-4, P-5,
 * B-2): the planner (determinism, the window, the commitment), the resource book (mint, hop, exit, death, the room's
 * end and crash), DONE with `contested`, donations with every P-4 condition, trophies and their daily cap, the
 * resource-score job, the GS §9.4 example as journal rows, the integrity loaders and the nightly invariants.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_10_events \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/world/resource-events.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "hex-world-test-secret-0123456789";
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.SESSION_SECRET ??= "hex-world-test-session-secret-0123456789";
process.env.WORLD_HOSTS_PER_SERVER = "1";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  INTEGRITY,
  PROTOCOL_V,
  RES_PLAN,
  SEASON_RULES,
  TILE,
  decidePlan,
  donateDeadline,
  eventCapUnits,
  hexLayout,
  planDrawOf,
  planWindow,
  sideQuotaUnits,
  tileCycleNow,
  tileCycleOf,
  worldMetaFile,
  xpToNext,
  type DeepTier,
  type EventSummaryRequest,
  type PlayerExitReport,
  type ResStack,
  type ShardOpenRequest,
} from "@extract/shared";
import { applyEnd, applyExit, voidOrphans } from "../inventory/raids";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { openTileRoom } from "../inventory/world";
import { resetSeasonCache, seasonAt } from "../season/config";
import { hostAssignment } from "./assignment";
import { recordLevelChange } from "./open-level";
import { cyclePlan, planQueueAlerts, planSeed, planServer, plansForHost, queueAlertDue, seedHashOf } from "./event-planner";
import { recordHeartbeat } from "./heartbeat";
import {
  breakResources,
  endRoomResources,
  eventResult,
  eventState,
  extractResources,
  finishEvent,
  hopResources,
  mintResources,
  resourceStash,
  stashResources,
  voidRoomResources,
} from "./resource-events";
import { unitHistory } from "./resource-journal";
import { createResourceLot, reserveResourceLot } from "../p2p/resource-lots";
import { P2P_RES_REASON, grantResourceLot, p2pRefId } from "../p2p/grant";
import type { SpoilsPayConfig } from "../spoils-pay/config";
import { Keypair } from "@solana/web3.js";
import { worldServer } from "./world-state";
import { donate, donateState, donateWindow } from "../guild/donate";
import { resourceScore, scoreEvent } from "../season/resource-score";
import { eventStatsByServer } from "../season/public-log";
import { resourceChecks } from "../admin/invariants/resources";
import { EVENT_LOADERS } from "../integrity/detectors/loaders";
import { coexistDetector, afkHoldDetector, feederDetector, uncontestedDetector, groundPickupDetector, sparringDetector } from "../integrity/detectors/events";
import { RESOURCE_UNIT_CHECKS } from "../season/review-hints";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds, season_guild_weeks, account_links, integrity_flags, user_sanctions, analytics_exclude, chat_messages, chat_channel_settings restart identity cascade`);
  await db.execute(sql`insert into economy_params (key, value) values ('released_resources', '["oil", "water", "provisions"]'::jsonb) on conflict (key) do update set value = excluded.value`);
  resetSeasonCache();
});

const L = hexLayout();
const META = worldMetaFile("s1a")!;
const W = "eu1";
const HOST = "eu1-h1";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const NOW = Date.now();
const T2 = L.tiles.find((t) => t.tier === 2)!;
const T3 = L.tiles.find((t) => t.tier === 3)!;

const xpFor = (level: number) => Array.from({ length: level - 1 }, (_, i) => xpToNext(i + 1)).reduce((a, b) => a + b, 0);

async function user(level = 10): Promise<string> {
  const id = await makeUser(db);
  await db.execute(sql`update users set xp = ${xpFor(level)}, level = ${level}, created_at = ${new Date(NOW - 30 * DAY)} where id = ${id}::uuid`);
  return id;
}

async function guild(tag: string, members: readonly string[], founded = new Date(NOW - 60 * DAY)): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${members[0] ?? null}::uuid, ${founded})`);
  for (const [i, m] of members.entries()) {
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${m}::uuid, ${id}::uuid, ${i === 0 ? "leader" : "member"}, ${founded})`);
  }
  return id;
}

/** Season 1, started 3 weeks ago (00:00 UTC), live. */
async function season(): Promise<void> {
  const start = Math.floor(NOW / DAY) * DAY - 3 * WEEK;
  await db.execute(sql`
    insert into seasons (id, name, starts_at, ends_at, rules_version, status)
    values ('ts1', 'Season ts1', ${new Date(start)}, ${new Date(start + SEASON_RULES.LENGTH_DAYS * DAY)}, '1.0-draft', 'live')`);
  resetSeasonCache();
}

/** The world server (its tiles) opened at level 3 a day ago. */
async function world(): Promise<void> {
  const r = await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW);
  assert.ok(r.ok);
  await recordLevelChange(db, { worldId: W, at: NOW - DAY, level: 3, source: "override", reason: "test" });
  await db.execute(sql`update world_servers set status = 'open' where id = ${W}`);
}

function openReq(key: string, now: number, matchId = randomUUID()): ShardOpenRequest {
  const t = L.byKey.get(key)!;
  const c = tileCycleNow(t.phase, now);
  return {
    matchId, cycleId: c.cycle, shard: 0, roomId: `room-${key}-${c.cycle}`, mode: "live", mapId: t.mapId as ShardOpenRequest["mapId"], matchSeed: 7,
    startsAt: c.startsAt, entryClosesAt: c.gateCloseAt, endsAt: c.wipeAt, boss: null, nextBoss: null, serverId: HOST, instanceId: "inst-1",
    tile: { worldId: W, tileKey: key, tileCycle: c.cycle, layoutId: "s1a", mapHash: META.tiles.find((m) => m.key === key)!.hash, siteKind: "oilfield", reopen: 0, reopenEmpty: false, protocolV: PROTOCOL_V, hostPath: "/h1" },
  };
}

/** A running tile room of the current cycle. */
async function room(key: string, now = NOW): Promise<string> {
  const req = openReq(key, now);
  const r = await openTileRoom(db, req, new Date(now));
  assert.ok(r.ok, JSON.stringify(r));
  return req.matchId;
}

/** A plan row of a tile's current cycle (the planner's product, written directly). */
async function eventRow(key: string, kind: "oil" | "water" | "foreman" = "oil", now = NOW): Promise<string> {
  const t = L.byKey.get(key)!;
  const c = tileCycleNow(t.phase, now);
  const id = randomUUID();
  const w = planWindow(kind, c.startsAt, c.wipeAt);
  const cap = kind === "foreman" ? 0 : eventCapUnits(kind, t.tier as DeepTier);
  await db.execute(sql`
    insert into world_events (id, world_id, tile_key, tile_cycle, tier, kind, state, starts_at, ends_at, cap, seed_hash)
    values (${id}::uuid, ${W}, ${key}, ${c.cycle}, ${t.tier}, ${kind}, 'PLANNED', ${new Date(w.startsAt)}, ${new Date(w.endsAt)}, ${cap}, ${"0".repeat(64)})`);
  return id;
}

let cycleSeq = 990_000;
async function entry(u: string, matchId: string, guildId: string | null, key: string): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`
    insert into raid_entries (entry_id, match_id, cycle_id, user_id, free_kit, status, at_ms, guild_id, created_at, world_id, tile_key)
    values (${id}::uuid, ${matchId}::uuid, ${cycleSeq++}, ${u}::uuid, false, 'active', 0, ${guildId}::uuid, ${new Date(NOW - HOUR)}, ${W}, ${key})`);
  return id;
}

/** Mint `n` units (seqs from `from`) to a user of an event in a room. */
async function mint(eventId: string, matchId: string, u: { id: string; entry: string; guild: string | null }, from: number, n: number): Promise<number[]> {
  const seqs = Array.from({ length: n }, (_, k) => from + k);
  const r = await mintResources(db, { eventId, matchId, atMs: 0, units: seqs.map((seq) => ({ seq, userId: u.id, entryId: u.entry, guildId: u.guild })) }, NOW);
  assert.equal(r.status, "ok");
  return seqs;
}

const stack = (ev: string, seqs: number[], mu: string, mg: string | null, o: Partial<ResStack> = {}): ResStack => ({ ev, seqs, def: "res_oil", mu, mg, acq: ["mint"], ...o });

function exitReport(matchId: string, u: string, entryId: string, o: Partial<PlayerExitReport> = {}): PlayerExitReport {
  return {
    matchId, userId: u, exit: "extract", atMs: 20 * MIN, kills: 0, level: 10, extracted: [], lost: [], destroyed: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 }, entryId, enteredAtMs: 0, ...o,
  };
}

async function units(eventId: string): Promise<Record<string, number>> {
  const r = await db.execute<{ state: string; n: number }>(sql`select state, count(*)::int as n from resource_units where event_id = ${eventId}::uuid group by state`);
  return Object.fromEntries(r.rows.map((x) => [x.state, Number(x.n)]));
}

function summaryOf(eventId: string, matchId: string, sides: EventSummaryRequest["sides"], hits: EventSummaryRequest["hits"] = [], pairs: EventSummaryRequest["pairs"] = []): EventSummaryRequest {
  return { eventId, matchId, end: "DEPLETED", startedAtMs: 5 * MIN, endedAtMs: 17 * MIN, minted: sides.reduce((s, x) => s + x.units, 0), sides, hits, pairs, rounds: [] };
}
const side = (g: string, units: number, holders: string[] = []) => ({ side: g, guildId: g, units, holders, quotaAtMs: null, firstUnitAtMs: null, lastInZoneAtMs: null });

async function points(u: string): Promise<Array<{ source: string; raw: number; points: number; reason: string | null; ref: string }>> {
  const r = await db.execute<{ source: string; raw_points: number; points: number; zero_reason: string | null; ref_id: string }>(sql`
    select source, raw_points, points, zero_reason, ref_id from season_points where user_id = ${u}::uuid and source in ('donate', 'trophy') order by id`);
  return r.rows.map((x) => ({ source: x.source, raw: Number(x.raw_points), points: Number(x.points), reason: x.zero_reason, ref: x.ref_id }));
}

const rid = () => randomUUID().replace(/-/g, "");

// ---------------------------------------------------------------- the planner

describe("planner (HW §9.2)", () => {
  test("writes the plan of an open tile's next cycle once, as decidePlan decides with the secret draw; the commitment checks", async () => {
    await world();
    const t = T2;
    const cur = tileCycleNow(t.phase, NOW);
    // The first next cycle whose draw gives a resource event at H = 0, Gd = 0 (the hour floor lets one T2 event in).
    let found: { cycle: number; kind: string } | null = null;
    for (let c = cur.cycle + 1; c < cur.cycle + 400 && !found; c++) {
      const tc = tileCycleOf(t.phase, c);
      const d = decidePlan(
        { now: tc.startsAt - 10 * MIN, tile: { key: t.key, tier: 2, biome: t.biome, cycle: c, cycleStartsAt: tc.startsAt, cycleEndsAt: tc.wipeAt }, h: 0, gd: 0, density: 1, released: ["oil", "water", "provisions"], existing: [], lastByKind: {} },
        planDrawOf(planSeed(W, t.key, c)),
      );
      if (d.kind && d.kind !== "warden") found = { cycle: c, kind: d.kind };
    }
    assert.ok(found, "some cycle draws an event");
    const tc = tileCycleOf(t.phase, found!.cycle);
    const at = tc.startsAt - 10 * MIN;
    const server = (await worldServer(db, W))!;
    const wrote = await planServer(db, server, at);
    const mine = wrote.find((p) => p.tileKey === t.key);
    assert.ok(mine);
    assert.equal(mine!.kind, found!.kind);
    assert.equal(mine!.cycle, found!.cycle);
    // A second minute writes nothing more for it (on conflict do nothing).
    assert.equal((await planServer(db, server, at + MIN)).filter((p) => p.tileKey === t.key).length, 0);
    const r = await db.execute<{ seed_hash: string; summary: { plan: Record<string, unknown> } }>(sql`select seed_hash, summary from world_events where id = ${mine!.id}::uuid`);
    assert.equal(r.rows[0]!.seed_hash, seedHashOf(planSeed(W, t.key, found!.cycle)));
    assert.equal(r.rows[0]!.summary.plan.h, 0);
    // cyclePlan gives the yard set; the host's plans list it.
    const cp = await cyclePlan(db, W, t.key, found!.cycle);
    assert.equal(cp.plan?.id, mine!.id);
    const hp = await plansForHost(db, W, HOST, at);
    assert.ok(hp.some((p) => p.id === mine!.id && p.state === "planned"));
    // Outside the window (more than LEAD before T0): nothing.
    const early = await planServer(db, server, tileCycleOf(t.phase, found!.cycle + 1).startsAt - RES_PLAN.LEAD_MS - MIN);
    assert.equal(early.filter((p) => p.tileKey === t.key).length, 0);
  });

  test("a void plan stays in the host's list (to cancel) but runs nothing; a skipped plan is voided", async () => {
    await world();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const c = tileCycleNow(T3.phase, NOW).cycle;
    assert.equal((await cyclePlan(db, W, T3.key, c)).siteKind, "oilfield");
    assert.equal((await eventState(db, { kind: "res_state", eventId: ev, matchId: m, state: "skipped" }, NOW)).status, "ok");
    const cp = await cyclePlan(db, W, T3.key, c);
    assert.equal(cp.plan, null);
    assert.equal(cp.siteKind, "idle");
    // Listed while its window is ahead (the host still waits with its ticker lines), at the cycle's first minute.
    assert.ok((await plansForHost(db, W, HOST, tileCycleNow(T3.phase, NOW).startsAt + MIN)).some((p) => p.id === ev && p.state === "void"));
  });
});

// ---------------------------------------------------------------- the book

describe("resource book (HW §9.9)", () => {
  test("mint upserts in_raid once; a seq over the cap and another world's room are refused", async () => {
    await world();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const u = await user();
    const e = await entry(u, m, null, T3.key);
    await mint(ev, m, { id: u, entry: e, guild: null }, 1, 12);
    assert.deepEqual(await units(ev), { in_raid: 12 });
    const again = await mintResources(db, { eventId: ev, matchId: m, atMs: 0, units: [{ seq: 1, userId: u, entryId: e, guildId: null }] }, NOW);
    assert.equal(again.written, 0);
    const over = await mintResources(db, { eventId: ev, matchId: m, atMs: 0, units: [{ seq: 301, userId: u, entryId: e, guildId: null }] }, NOW);
    assert.equal(over.written, 0);
    const other = await mintResources(db, { eventId: ev, matchId: randomUUID(), atMs: 0, units: [{ seq: 13, userId: u, entryId: e, guildId: null }] }, NOW);
    assert.equal(other.status, "unknown_event");
    const st = await db.execute<{ state: string; match_id: string }>(sql`select state, match_id::text as match_id from world_events where id = ${ev}::uuid`);
    assert.equal(st.rows[0]!.state, "ACTIVE");
    assert.equal(st.rows[0]!.match_id, m);
  });

  test("hop A → B moves the units; a unit without a row is written in B; a seq not in A is dropped", async () => {
    await world();
    const a = await room(T3.key);
    const t2 = T2;
    const b = await room(t2.key);
    const ev = await eventRow(T3.key);
    const u = await user();
    const e = await entry(u, a, null, T3.key);
    await mint(ev, a, { id: u, entry: e, guild: null }, 1, 10);
    // seqs 1..10 are in A; 11, 12 have no row yet (their mint is buffered); 5 is claimed twice (once by another stack).
    const r = await db.transaction((tx) => hopResources(tx, { fromMatch: a, toMatch: b, worldId: W, hopId: randomUUID() }, [stack(ev, [1, 2, 3, 4, 5, 11, 12], u, null)], new Date(NOW)));
    assert.equal(r.moved, 7);
    const twice = await db.transaction((tx) => hopResources(tx, { fromMatch: a, toMatch: b, worldId: W, hopId: randomUUID() }, [stack(ev, [5], u, null)], new Date(NOW)));
    assert.equal(twice.moved, 0);
    assert.deepEqual(twice.dropped, [{ ev, seq: 5 }]);
    const inB = await db.execute<{ n: number }>(sql`select count(*)::int as n from resource_units where match_id = ${b}::uuid and state = 'in_raid'`);
    assert.equal(Number(inB.rows[0]!.n), 7);
  });

  test("extract stashes the stacks with their provenance; death breaks; the room's end destroys the rest (expire / mia); a crash voids", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const [a, b] = [await user(), await user()];
    const g = await guild("IW", [a, b]);
    const ea = await entry(a, m, g, T3.key);
    const eb = await entry(b, m, g, T3.key);
    await mint(ev, m, { id: a, entry: ea, guild: g }, 1, 20);
    await mint(ev, m, { id: b, entry: eb, guild: g }, 21, 10);
    // a carries out 8 of his and 2 passed to him by b.
    const ra = await applyExit(db, exitReport(m, a, ea, { resources: [stack(ev, [1, 2, 3, 4, 5, 6, 7, 8], a, g), stack(ev, [21, 22], b, g, { acq: ["mint", "pass"], ground: true })] }), new Date(NOW));
    assert.equal(ra.status, "applied");
    assert.deepEqual(await resourceStash(db, a), [{ def: "res_oil", units: 10, bp: 10 }]);
    const row = await db.execute<{ extracted_by: string; extracted_guild_id: string; acq: string[]; ground: boolean }>(sql`
      select extracted_by::text as extracted_by, extracted_guild_id::text as extracted_guild_id, acq, ground from resource_units where event_id = ${ev}::uuid and seq = 21`);
    assert.equal(row.rows[0]!.extracted_by, a);
    assert.equal(row.rows[0]!.extracted_guild_id, g);
    assert.deepEqual(row.rows[0]!.acq, ["mint", "pass"]);
    assert.equal(row.rows[0]!.ground, true);
    // b dies: 2 of his units break, the rest stay in the body.
    await applyExit(db, exitReport(m, b, eb, { exit: "dead", resBroken: [{ ev, seqs: [23, 24] }] }), new Date(NOW));
    assert.deepEqual(await units(ev), { in_stash: 10, destroyed: 2, in_raid: 18 });
    // The end: 3 expired on the ground, the other 15 are MIA.
    await applyEnd(db, { matchId: m, mapId: L.byKey.get(T3.key)!.mapId as never, matchSeed: 7, startedAt: NOW - HOUR, endedAt: NOW, participants: [], leftOnMap: [], minted: [], entries: [ea, eb], resExpired: [{ ev, seqs: [25, 26, 27] }] }, new Date(NOW));
    const reasons = await db.execute<{ end_reason: string; n: number }>(sql`select end_reason, count(*)::int as n from resource_units where event_id = ${ev}::uuid and state = 'destroyed' group by end_reason order by 1`);
    assert.deepEqual(reasons.rows.map((x) => [x.end_reason, Number(x.n)]), [["break", 2], ["expire", 3], ["mia", 15]]);
    // A crashed room: its units void, its event VOID; the stash stays.
    const m2 = await room(T2.key);
    const ev2 = await eventRow(T2.key);
    const e2 = await entry(a, m2, g, T2.key);
    await mint(ev2, m2, { id: a, entry: e2, guild: g }, 1, 5);
    await db.execute(sql`update raids set server_id = 'eu1-h9', instance_id = 'old', started = true where match_id = ${m2}::uuid`);
    await voidOrphans(db, { serverId: "eu1-h9", instanceId: "new", bootedAt: NOW }, new Date(NOW + MIN));
    assert.deepEqual(await units(ev2), { void: 5 });
    const st = await db.execute<{ state: string }>(sql`select state from world_events where id = ${ev2}::uuid`);
    assert.equal(st.rows[0]!.state, "VOID");
    assert.deepEqual(await resourceStash(db, a), [{ def: "res_oil", units: 10, bp: 10 }]);
    for (const c of resourceChecks) assert.equal((await db.transaction((tx) => c.run(tx))).count, 0, c.key);
  });
});

describe("the events W gives up on (WP-10, HEX_WORLD_PLAN §5)", () => {
  test("the room's end voids its plan that never ran; the sweep voids an event without its summary, reveals r, its units score uncontested", async () => {
    await world();
    await season();
    // A room that ended before its plan started: VOID `never_ran` at the end.
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    await db.execute(sql`update world_events set match_id = ${m}::uuid where id = ${ev}::uuid`);
    await applyEnd(db, { matchId: m, mapId: L.byKey.get(T3.key)!.mapId as never, matchSeed: 7, startedAt: NOW - HOUR, endedAt: NOW, participants: [], leftOnMap: [], minted: [], entries: [] }, new Date(NOW));
    const a = await db.execute<{ state: string; end_state: string }>(sql`select state, end_state from world_events where id = ${ev}::uuid`);
    assert.deepEqual([a.rows[0]!.state, a.rows[0]!.end_state], ["VOID", "never_ran"]);
    // An event that ran (units minted, carried out, donated) and whose summary was lost past the host's buffer.
    const k2 = L.tiles.filter((x) => x.tier === 3)[2]!.key;
    const m2 = await room(k2);
    const ev2 = await eventRow(k2);
    await db.execute(sql`update world_events set match_id = ${m2}::uuid, state = 'ACTIVE' where id = ${ev2}::uuid`);
    const c = await crew("LOST", 1, m2, k2);
    const seqs = Array.from({ length: 30 }, (_, i) => i + 1);
    await mint(ev2, m2, { id: c.members[0]!, entry: c.entries[0]!, guild: c.g }, 1, 30);
    assert.equal((await applyExit(db, exitReport(m2, c.members[0]!, c.entries[0]!, { resources: [stack(ev2, seqs, c.members[0]!, c.g)] }), new Date(NOW))).status, "applied");
    const d = await donate(db, c.members[0]!, { requestId: rid(), resource: "oil", units: 30 }, NOW + MIN);
    assert.ok(d.ok && d.points === 0, "points wait for the event's end");
    // The room's end does not void a plan that minted units.
    await applyEnd(db, { matchId: m2, mapId: L.byKey.get(k2)!.mapId as never, matchSeed: 7, startedAt: NOW - HOUR, endedAt: NOW, participants: [], leftOnMap: [], minted: [], entries: c.entries }, new Date(NOW + 2 * MIN));
    const ends = await db.execute<{ ms: string }>(sql`select (extract(epoch from ends_at) * 1000)::bigint::text as ms from world_events where id = ${ev2}::uuid`);
    const endsAt = Number(ends.rows[0]!.ms);
    assert.equal((await resourceScore(db, endsAt + RES_PLAN.STUCK_AFTER_MS - 1)).voided, 0, "not before STUCK_AFTER_MS");
    const r = await resourceScore(db, endsAt + RES_PLAN.STUCK_AFTER_MS + 1);
    assert.equal(r.voided, 1);
    const b = await db.execute<{ state: string; end_state: string; seed: string }>(sql`select state, end_state, seed from world_events where id = ${ev2}::uuid`);
    assert.deepEqual([b.rows[0]!.state, b.rows[0]!.end_state], ["VOID", "no_summary"]);
    const t = L.byKey.get(k2)!;
    assert.equal(b.rows[0]!.seed, planSeed(W, k2, tileCycleNow(t.phase, NOW).cycle).toString("hex"));
    const rows = await points(c.members[0]!);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.reason, "uncontested");
    assert.ok(rows[0]!.points > 0);
    assert.equal((await resourceScore(db, endsAt + RES_PLAN.STUCK_AFTER_MS + 2)).pairs, 0, "scored once");
    for (const x of resourceChecks) assert.equal((await db.transaction((tx) => x.run(tx))).count, 0, x.key);
  });

  test("GET /api/world/events/<id> reveals r of a VOID event — a crash, a skipped plan, one that never ran — at once, and sha256(r) = seed_hash", async () => {
    await world();
    const cycleOf = (key: string) => tileCycleNow(L.byKey.get(key)!.phase, NOW).cycle;
    const commit = async (ev: string, key: string) => {
      await db.execute(sql`update world_events set seed_hash = ${seedHashOf(planSeed(W, key, cycleOf(key)))} where id = ${ev}::uuid`);
    };
    const t3 = L.tiles.filter((x) => x.tier === 3);
    // A crash: the room's event goes VOID with its units (void-orphans).
    const k1 = t3[0]!.key;
    const m1 = await room(k1);
    const e1 = await eventRow(k1);
    await commit(e1, k1);
    await db.execute(sql`update world_events set match_id = ${m1}::uuid, state = 'ACTIVE' where id = ${e1}::uuid`);
    const u1 = await user();
    const en1 = await entry(u1, m1, null, k1);
    await mint(e1, m1, { id: u1, entry: en1, guild: null }, 1, 4);
    const before = (await eventResult(db, e1))!;
    assert.equal(before.seed, null, "not while the event runs");
    await db.transaction((tx) => voidRoomResources(tx, m1, new Date(NOW)));
    // A plan the room skipped (it came too late).
    const k2 = t3[1]!.key;
    const m2 = await room(k2);
    const e2 = await eventRow(k2);
    await commit(e2, k2);
    assert.equal((await eventState(db, { kind: "res_state", eventId: e2, matchId: m2, state: "skipped" }, NOW)).status, "ok");
    // A plan whose room ended before it started.
    const k3 = t3[2]!.key;
    const m3 = await room(k3);
    const e3 = await eventRow(k3);
    await commit(e3, k3);
    await db.execute(sql`update world_events set match_id = ${m3}::uuid where id = ${e3}::uuid`);
    await applyEnd(db, { matchId: m3, mapId: L.byKey.get(k3)!.mapId as never, matchSeed: 7, startedAt: NOW - HOUR, endedAt: NOW, participants: [], leftOnMap: [], minted: [], entries: [] }, new Date(NOW));
    for (const [ev, key, why] of [[e1, k1, "crash"], [e2, k2, "skipped"], [e3, k3, "never_ran"]] as const) {
      const r = (await eventResult(db, ev))!;
      assert.equal(r.state, "VOID", why);
      assert.equal(r.endState, why);
      assert.ok(r.seed, `${why}: r is revealed`);
      assert.equal(createHash("sha256").update(Buffer.from(r.seed!, "hex")).digest("hex"), r.seedHash, `${why}: sha256(r) = seed_hash`);
      const col = await db.execute<{ seed: string | null }>(sql`select seed from world_events where id = ${ev}::uuid`);
      assert.equal(col.rows[0]!.seed, r.seed, `${why}: written at the VOID, not left for the sweep`);
    }
    // An older VOID row without r (written before this change) is revealed on read.
    await db.execute(sql`update world_events set seed = null where id = ${e2}::uuid`);
    assert.equal((await eventResult(db, e2))!.seed, planSeed(W, k2, cycleOf(k2)).toString("hex"));
    // A planned event keeps it secret.
    const k4 = t3[3]!.key;
    const e4 = await eventRow(k4);
    assert.equal((await eventResult(db, e4))!.seed, null);
  });
});

// ---------------------------------------------------------------- DONE, donations, points

interface Crew {
  g: string;
  members: string[];
  entries: string[];
}

async function crew(tag: string, n: number, m: string, key: string, founded?: Date): Promise<Crew> {
  const members: string[] = [];
  for (let k = 0; k < n; k++) members.push(await user());
  const g = await guild(tag, members, founded);
  const entries: string[] = [];
  for (const u of members) entries.push(await entry(u, m, g, key));
  return { g, members, entries };
}

/** Mint `n` to member k of a crew and carry them out with that member. */
async function carry(ev: string, m: string, c: Crew, k: number, from: number, n: number, o: Partial<ResStack> = {}): Promise<number[]> {
  const seqs = await mint(ev, m, { id: c.members[k]!, entry: c.entries[k]!, guild: c.g }, from, n);
  const r = await applyExit(db, exitReport(m, c.members[k]!, c.entries[k]!, { resources: [stack(ev, seqs, c.members[k]!, c.g, o)] }), new Date(NOW));
  assert.equal(r.status, "applied");
  return seqs;
}

describe("DONE, donations and their points (GS P-4, P-5, B-2)", () => {
  test("DONE decides contested per side: ≥ CONTEST_DMG with a qualified rival only; r is revealed; a repeat is `already`", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const iw = await crew("IW", 3, m, T3.key);
    const dust = await crew("DUST", 3, m, T3.key);
    const young = await crew("NEW", 3, m, T3.key, new Date(NOW - HOUR)); // < 72 h: not a qualified rival
    const r = await finishEvent(db, summaryOf(ev, m, [side(iw.g, 0), side(dust.g, 0), side(young.g, 0)], [
      { from: iw.g, to: dust.g, dmg: 120, fromCanContest: true },
      { from: dust.g, to: iw.g, dmg: 90, fromCanContest: true },
      { from: young.g, to: iw.g, dmg: 500, fromCanContest: true },
      { from: dust.g, to: iw.g, dmg: 500, fromCanContest: false },
    ]), NOW);
    assert.equal(r.status, "done");
    const p = await db.execute<{ guild_id: string; contest_dmg: number; contested: boolean }>(sql`
      select guild_id::text as guild_id, contest_dmg, contested from world_event_participants where event_id = ${ev}::uuid order by contest_dmg desc`);
    const by = new Map(p.rows.map((x) => [x.guild_id, x]));
    // [IW]: 120 dealt + 90 taken with [DUST]; the young guild's 500 is not a qualified rival's, [DUST]'s 500 came from a
    // shooter who could not contest.
    assert.equal(Number(by.get(iw.g)!.contest_dmg), 210);
    assert.equal(by.get(iw.g)!.contested, true);
    assert.equal(by.get(dust.g)!.contested, true);
    // Qualification is the rival's: for the young guild [IW] is a qualified rival, so its own 500 counts for it.
    assert.equal(Number(by.get(young.g)!.contest_dmg), 500);
    assert.equal(by.get(young.g)!.contested, true);
    const res = (await eventResult(db, ev))!;
    assert.equal(res.state, "DONE");
    assert.equal(createHash("sha256").update(Buffer.from(res.seed!, "hex")).digest("hex"), seedHashOf(planSeed(W, T3.key, tileCycleNow(T3.phase, NOW).cycle)));
    assert.equal((await finishEvent(db, summaryOf(ev, m, []), NOW)).status, "already");
  });

  test("GS §9.4 in journal rows: contested 120 barrels → 360, 90 → 270, trophies 24 → 36; uncontested 150 → 225", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const iw = await crew("IW", 5, m, T3.key);
    const dust = await crew("DUST", 4, m, T3.key);
    // [IW] carries 4 × 30 (the fifth carrier died on T2 to [DUST]); [DUST] carries 3 × 30 and the 24 from the body.
    for (let k = 0; k < 4; k++) await carry(ev, m, iw, k, 1 + k * 30, 30);
    for (let k = 0; k < 3; k++) await carry(ev, m, dust, k, 151 + k * 30, 30);
    const corpse = await mint(ev, m, { id: iw.members[4]!, entry: iw.entries[4]!, guild: iw.g }, 121, 24);
    // The kill passes P-7 for the victim: [IW] is a legit guild (≥ 1 000 non-PvP points this week), ranked, staked.
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('ts1', ${iw.g}::uuid, ${iw.members[0]!}::uuid, 'extract', 'legit', 1500, 1500, ${new Date(Math.floor(NOW / DAY) * DAY - 3 * WEEK).toISOString().slice(0, 10)}::date, ${new Date(NOW - DAY)})`);
    await db.execute(sql`
      insert into pvp_kills (killer_id, victim_id, match_id, entry_id, ranked, at, killer_guild_id, victim_guild_id, victim_entry_id, victim_stake_cents, victim_dmg, tier, killed_at)
      values (${dust.members[3]!}::uuid, ${iw.members[4]!}::uuid, ${m}::uuid, ${dust.entries[3]!}::uuid, true, ${new Date(NOW)}, ${dust.g}::uuid, ${iw.g}::uuid,
        ${iw.entries[4]!}::uuid, 1140, 40, 2, ${new Date(NOW)})`);
    await applyExit(db, exitReport(m, dust.members[3]!, dust.entries[3]!, {
      resources: [stack(ev, corpse, iw.members[4]!, iw.g, { acq: ["mint", "corpse_kill"], tk: dust.members[3]!, tv: iw.members[4]!, tg: dust.g, kid: iw.entries[4]! })],
    }), new Date(NOW));
    // Donations before DONE: the base grows at once, the points wait.
    for (let k = 0; k < 4; k++) {
      const d = await donate(db, iw.members[k]!, { requestId: rid(), resource: "oil", units: 30 }, NOW + MIN);
      assert.ok(d.ok);
      assert.equal(d.points, 0);
      assert.equal(d.scoredUnits, 30);
    }
    const store = await db.execute<{ bp: string }>(sql`select bp from guild_base_store where guild_id = ${iw.g}::uuid and resource = 'oil'`);
    assert.equal(Number(store.rows[0]!.bp), 120);
    // DONE: [IW] and [DUST] exchanged > 200 — contested for both; the waiting rows are written now, once.
    await finishEvent(db, summaryOf(ev, m, [side(iw.g, 150), side(dust.g, 90)], [
      { from: iw.g, to: dust.g, dmg: 150, fromCanContest: true },
      { from: dust.g, to: iw.g, dmg: 120, fromCanContest: true },
    ]), NOW + 2 * MIN);
    let iwPts = 0;
    for (const u of iw.members.slice(0, 4)) for (const r of await points(u)) iwPts += r.points;
    assert.equal(iwPts, 360);
    assert.equal((await resourceScore(db, NOW + 3 * MIN)).pairs, 0, "nothing left for the sweep");
    // [DUST] donates after DONE: written at once.
    let dustPts = 0;
    for (let k = 0; k < 3; k++) {
      const d = await donate(db, dust.members[k]!, { requestId: rid(), resource: "oil", units: 30 }, NOW + 4 * MIN);
      assert.ok(d.ok);
      dustPts += d.ok ? d.points : 0;
    }
    assert.equal(dustPts, 270);
    const t = await donate(db, dust.members[3]!, { requestId: rid(), resource: "oil", units: 24 }, NOW + 5 * MIN);
    assert.ok(t.ok);
    const rows = await points(dust.members[3]!);
    assert.deepEqual(rows.map((r) => [r.source, r.points, r.reason]), [["trophy", 36, null]]);
    // Had [DUST] not come (another T3 oil): [IW] takes its 150 uncontested — 150 × 1 × 3 × 0.5 = 225 instead of 450.
    const k2 = L.tiles.filter((x) => x.tier === 3)[1]!.key;
    const m2 = await room(k2);
    const ev2 = await eventRow(k2);
    const solo = await crew("SOLO", 5, m2, k2);
    for (let k = 0; k < 5; k++) await carry(ev2, m2, solo, k, 1 + k * 30, 30);
    await finishEvent(db, summaryOf(ev2, m2, [side(solo.g, 150)]), NOW + 6 * MIN);
    let soloPts = 0;
    for (let k = 0; k < 5; k++) {
      const d = await donate(db, solo.members[k]!, { requestId: rid(), resource: "oil", units: 30 }, NOW + 7 * MIN);
      soloPts += d.ok ? d.points : 0;
      const rs = await points(solo.members[k]!);
      assert.equal(rs[0]!.reason, "uncontested");
    }
    assert.equal(soloPts, 225);
    // The season changelog's events per server (WP-15, lib/season/public-log.ts) reads 036: 2 events, 1 contested.
    const stats = await eventStatsByServer(db, { startsAt: NOW - DAY, endsAt: null });
    assert.equal(stats.available, true);
    assert.deepEqual(stats.servers.map((x) => [x.server, x.planned, x.contested, x.minted]), [[W, 2, 1, 234 + 150]]);
    for (const c of resourceChecks) assert.equal((await db.transaction((tx) => c.run(tx))).count, 0, c.key);
  });

  test("P-4 p. 4: one donation's units of one event extracted on either side of a week boundary — a row set per week", async () => {
    await world();
    await season();
    const m = await room(T2.key);
    const ev = await eventRow(T2.key);
    const c = await crew("WKS", 3, m, T2.key);
    const donor = c.members[0]!;
    const seqs = await carry(ev, m, c, 0, 1, 8);
    // The season started 3 weeks before today 00:00 UTC: week 3 ends and week 4 starts at B. Two sessions of the donor:
    // 4 units out at B − 5 min (week 3), 4 at B (week 4). The donation (now) is inside week 3's deadline (B + grace).
    const B = Math.floor(NOW / DAY) * DAY;
    await db.execute(sql`update resource_units set extracted_at = ${new Date(B - 5 * MIN)} where event_id = ${ev}::uuid and seq = any(${`{${seqs.slice(0, 4).join(",")}}`}::int[])`);
    await db.execute(sql`update resource_units set extracted_at = ${new Date(B)} where event_id = ${ev}::uuid and seq = any(${`{${seqs.slice(4).join(",")}}`}::int[])`);
    await finishEvent(db, summaryOf(ev, m, [side(c.g, 8)]), NOW);
    const d = await donate(db, donor, { requestId: rid(), resource: "oil", units: 8 }, NOW);
    assert.ok(d.ok);
    // Uncontested: 4 × 1 × 3 × 0.5 = 6 a week.
    assert.equal(d.points, 12);
    assert.equal(d.scoredUnits, 8);
    const r = await db.execute<{ ref_id: string; week: string; at: Date | string; raw_points: number; points: number; zero_reason: string | null }>(sql`
      select ref_id, to_char(week, 'YYYY-MM-DD') as week, at, raw_points, points, zero_reason from season_points
      where user_id = ${donor}::uuid and source = 'donate' order by at`);
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const did = (await db.execute<{ id: number }>(sql`select id from guild_donations where user_id = ${donor}::uuid`)).rows[0]!.id;
    assert.deepEqual(
      r.rows.map((x) => [x.ref_id, x.week, new Date(x.at).getTime(), Number(x.raw_points), Number(x.points), x.zero_reason]),
      [
        [`${did}:${ev}`, day(B - WEEK), B - 5 * MIN, 12, 6, "uncontested"],
        [`${did}:${ev}:2`, day(B), B, 12, 6, "uncontested"],
      ],
    );
    // Once: the sweep finds the pair scored, a second scoring writes nothing; the review counts the 8 units once.
    assert.equal((await resourceScore(db, NOW + MIN)).pairs, 0);
    assert.equal(await scoreEvent(db, ev, NOW + MIN), 0);
    assert.equal((await db.execute(sql`select 1 from season_points where source = 'donate' and user_id = ${donor}::uuid`)).rows.length, 2);
    assert.match(await RESOURCE_UNIT_CHECKS[0]!.run(db, await seasonAt(db, NOW), c.g), /^единиц засчитано 8, проходят P-4 8$/);
  });

  test("each P-4 condition alone gives its zero_reason; storage-dirty units and the market score 0", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const g1 = await crew("AAA", 4, m, T3.key);
    const g2 = await crew("BBB", 3, m, T3.key);
    // Contested for AAA (so the full rows are ×1). The donor carries out his own 2 and four foreign units: a ground gift
    // of BBB, a body BBB's own side did not kill, a unit of a guildless holder (mg null) and one that went through the
    // guild storage (clean = false).
    const donor = g1.members[0]!;
    const own = await mint(ev, m, { id: donor, entry: g1.entries[0]!, guild: g1.g }, 1, 2);
    const gift = await mint(ev, m, { id: g2.members[0]!, entry: g2.entries[0]!, guild: g2.g }, 10, 1);
    const free = await mint(ev, m, { id: g2.members[1]!, entry: g2.entries[1]!, guild: g2.g }, 11, 1);
    const solo = await mint(ev, m, { id: g1.members[1]!, entry: g1.entries[1]!, guild: null }, 12, 1);
    const dirty = await mint(ev, m, { id: donor, entry: g1.entries[0]!, guild: g1.g }, 13, 1);
    await applyExit(db, exitReport(m, donor, g1.entries[0]!, {
      resources: [
        stack(ev, own, donor, g1.g),
        stack(ev, gift, g2.members[0]!, g2.g, { acq: ["mint", "ground_gift"], ground: true }),
        stack(ev, free, g2.members[1]!, g2.g, { acq: ["mint", "corpse_free"] }),
        stack(ev, solo, g1.members[1]!, null, { acq: ["mint", "pass"] }),
        stack(ev, dirty, donor, g1.g),
      ],
    }), new Date(NOW));
    await db.execute(sql`update resource_units set clean = false where event_id = ${ev}::uuid and seq = ${dirty[0]!}`);
    await finishEvent(db, summaryOf(ev, m, [side(g1.g, 6), side(g2.g, 2)], [
      { from: g1.g, to: g2.g, dmg: 150, fromCanContest: true },
      { from: g2.g, to: g1.g, dmg: 150, fromCanContest: true },
    ]), NOW + MIN);
    const view = await donateState(db, donor, g1.g, NOW + MIN);
    assert.equal(view.rows[0]!.counted, 2);
    assert.equal(view.rows[0]!.baseOnly, 4);
    assert.match(view.pending!, /^Pending: 6 pts · donate by /);
    const d = await donate(db, donor, { requestId: rid(), resource: "oil", units: 6 }, NOW + 2 * MIN);
    assert.ok(d.ok && d.units === 6 && d.scoredUnits === 2 && d.points === 6);
    const rows = await points(donor);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.raw, 18);
    assert.equal(rows[0]!.points, 6);
    assert.equal(rows[0]!.reason, "foreign_resource");
    // late_donation: an extract of week 1 donated in week 3.
    const m2 = await room(T2.key);
    const ev2 = await eventRow(T2.key);
    const late = await crew("LATE", 3, m2, T2.key);
    await carry(ev2, m2, late, 0, 1, 3);
    await db.execute(sql`update resource_units set extracted_at = ${new Date(Math.floor(NOW / DAY) * DAY - 3 * WEEK + DAY)} where event_id = ${ev2}::uuid`);
    await finishEvent(db, summaryOf(ev2, m2, [side(late.g, 3)]), NOW);
    await donate(db, late.members[0]!, { requestId: rid(), resource: "oil", units: 3 }, NOW + MIN);
    assert.equal((await points(late.members[0]!))[0]!.reason, "late_donation");
    // home_server: the guild's home is another server.
    const m3 = await room(L.tiles.filter((x) => x.tier === 2)[1]!.key);
    const k3 = L.tiles.filter((x) => x.tier === 2)[1]!.key;
    const ev3 = await eventRow(k3);
    const away = await crew("AWAY", 3, m3, k3);
    await db.execute(sql`update guilds set home_server_id = 'eu2' where id = ${away.g}::uuid`);
    await carry(ev3, m3, away, 0, 1, 2);
    await finishEvent(db, summaryOf(ev3, m3, [side(away.g, 2)]), NOW);
    await donate(db, away.members[0]!, { requestId: rid(), resource: "oil", units: 2 }, NOW + MIN);
    assert.equal((await points(away.members[0]!))[0]!.reason, "home_server");
    // The P-4 per-unit review check reads the counted row back: its 6 units, 2 of them pass (the row counts only those).
    assert.match(await RESOURCE_UNIT_CHECKS[0]!.run(db, await seasonAt(db, NOW), g1.g), /единиц засчитано 6, проходят P-4 2; не проходят: foreign_resource ×4/);
  });

  test("a double click with one requestId donates once; a unit is donated once; an empty stash is refused", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const c = await crew("DBL", 3, m, T3.key);
    await carry(ev, m, c, 0, 1, 5);
    // The window reads its own state (GET /api/guild/base/donate): the member's 5 barrels, all counting for points.
    const win = (await donateWindow(db, c.members[0]!, NOW))!;
    assert.deepEqual(win.rows.map((r) => [r.resource, r.units, r.counted, r.baseOnly]), [["oil", 5, 5, 0]]);
    assert.ok(win.pending);
    assert.equal(await donateWindow(db, await user(), NOW), null, "no guild: no window");
    const req = rid();
    const [a, b] = await Promise.all([
      donate(db, c.members[0]!, { requestId: req, resource: "oil", units: 5 }, NOW),
      donate(db, c.members[0]!, { requestId: req, resource: "oil", units: 5 }, NOW),
    ]);
    assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
    assert.deepEqual({ units: a.units, bp: a.bp }, { units: b.units, bp: b.bp });
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from guild_donations where user_id = ${c.members[0]!}::uuid`);
    assert.equal(Number(n.rows[0]!.n), 1);
    const again = await donate(db, c.members[0]!, { requestId: rid(), resource: "oil", units: 5 }, NOW);
    assert.equal(again.ok, false);
    assert.equal(!again.ok && again.code, "nothing_to_donate");
    assert.deepEqual(await units(ev), { donated: 5 });
    assert.deepEqual((await donateWindow(db, c.members[0]!, NOW))!.rows, [], "nothing left to donate");
  });

  test("trophies: half of P-4, no contest multiplier, ≤ TROPHY_DAILY_MAX a guild a UTC day", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const vic = await crew("VIC", 3, m, T3.key);
    const kil = await crew("KIL", 3, m, T3.key);
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('ts1', ${vic.g}::uuid, ${vic.members[0]!}::uuid, 'extract', 'legit2', 1500, 1500, ${new Date(Math.floor(NOW / DAY) * DAY - 3 * WEEK).toISOString().slice(0, 10)}::date, ${new Date(NOW - DAY)})`);
    await db.execute(sql`
      insert into pvp_kills (killer_id, victim_id, match_id, entry_id, ranked, at, killer_guild_id, victim_guild_id, victim_entry_id, victim_stake_cents, tier, killed_at)
      values (${kil.members[0]!}::uuid, ${vic.members[0]!}::uuid, ${m}::uuid, ${kil.entries[0]!}::uuid, true, ${new Date(NOW)}, ${kil.g}::uuid, ${vic.g}::uuid,
        ${vic.entries[0]!}::uuid, 5000, 3, ${new Date(NOW)})`);
    const body = await mint(ev, m, { id: vic.members[0]!, entry: vic.entries[0]!, guild: vic.g }, 1, 100);
    await applyExit(db, exitReport(m, kil.members[0]!, kil.entries[0]!, {
      resources: [stack(ev, body, vic.members[0]!, vic.g, { acq: ["mint", "corpse_kill"], tk: kil.members[0]!, tv: vic.members[0]!, tg: kil.g, kid: vic.entries[0]! })],
    }), new Date(NOW));
    await finishEvent(db, summaryOf(ev, m, [side(vic.g, 100), side(kil.g, 0)]), NOW);
    const d = await donate(db, kil.members[0]!, { requestId: rid(), resource: "oil", units: 100 }, NOW + MIN);
    assert.ok(d.ok);
    const rows = await points(kil.members[0]!);
    assert.equal(rows[0]!.source, "trophy");
    assert.equal(rows[0]!.raw, 150);
    assert.equal(rows[0]!.points, SEASON_RULES.TROPHY_DAILY_MAX);
    assert.equal(rows[0]!.reason, "trophy_daily");
  });

  test("the nightly run shows every event rule ok — no loader_missing — and the loaders read the ledgers", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const a = await crew("AA", 3, m, T3.key);
    const b = await crew("BB", 3, m, T3.key);
    await carry(ev, m, a, 0, 1, 10, { ground: true, acq: ["mint", "pass"] });
    const s = summaryOf(ev, m, [
      { ...side(a.g, 150), quotaAtMs: 6 * MIN, lastInZoneAtMs: 7 * MIN, firstUnitAtMs: 5 * MIN },
      { ...side(b.g, 150), firstUnitAtMs: 7 * MIN + 30_000, quotaAtMs: 14 * MIN, lastInZoneAtMs: 15 * MIN },
    ], [], [{ a: a.g, b: b.g, togetherMs: 90_000, dmgBetween: 0, firstHitAtMs: null, lastHitAtMs: null, deathsBetween: 0, mixedSquadHeld: false }]);
    s.rounds = Array.from({ length: 6 }, (_, n) => ({ n, atMs: (5 + n * 0.5) * MIN, ctl: 1, side: a.g, granted: 12, holders: [{ u: a.members[0]!, side: a.g, presenceMs: 30_000, shots: 0, movedPx: 10 }] }));
    await finishEvent(db, s, NOW);
    const ctx = { db, now: new Date(NOW + MIN), seasonId: "ts1", seasonEndsAt: null, rosterLockAt: null };
    for (const d of [coexistDetector, afkHoldDetector, feederDetector, uncontestedDetector, groundPickupDetector, sparringDetector]) {
      const r = await d.run(ctx);
      const status = Array.isArray(r) ? "ok" : (r.status ?? "ok");
      assert.equal(status, "ok", d.name);
    }
    for (const k of ["coexist", "afk_hold", "feeder", "uncontested_share", "ground_pickup", "sparring"] as const) assert.ok(EVENT_LOADERS[k], k);
    const coexist = await EVENT_LOADERS.coexist!(ctx);
    assert.equal(coexist.length, 1);
    assert.equal(coexist[0]!.followMs, 30_000);
    const afk = await afkHoldDetector.run(ctx);
    assert.equal((Array.isArray(afk) ? afk : afk.drafts).length, 1, "6 idle rounds in a row");
    const ground = await EVENT_LOADERS.ground_pickup!(ctx);
    assert.deepEqual(ground, [{ userId: a.members[0]!, units: 10, ground: 10 }]);
    const spar = await EVENT_LOADERS.sparring!(ctx);
    assert.equal(spar.length, 1);
    assert.equal(spar[0]!.quotaShareA, 150 / sideQuotaUnits(300));
  });
});

// ---------------------------------------------------------------- WP-10 continued: what the first pass left untested

describe("P-4 one condition at a time, A-15 at DONE, the book's equation, the planner's alert, the season's stats", () => {
  test("guild_changed: left the guild mid-session (rejoined later); foreign_resource — a ground gift, a free corpse, mg = null — each alone", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const a = await crew("AAA", 5, m, T3.key);
    const b = await crew("BBB", 3, m, T3.key);
    // Each donor carries out exactly one kind of unit.
    const gift = await mint(ev, m, { id: b.members[0]!, entry: b.entries[0]!, guild: b.g }, 1, 1);
    const free = await mint(ev, m, { id: b.members[1]!, entry: b.entries[1]!, guild: b.g }, 2, 1);
    const solo = await mint(ev, m, { id: a.members[3]!, entry: a.entries[3]!, guild: null }, 3, 1);
    const own = await mint(ev, m, { id: a.members[3]!, entry: a.entries[3]!, guild: a.g }, 4, 2);
    const out = (k: number, s: ResStack) => applyExit(db, exitReport(m, a.members[k]!, a.entries[k]!, { resources: [s] }), new Date(NOW));
    await out(0, stack(ev, gift, b.members[0]!, b.g, { acq: ["mint", "ground_gift"], ground: true }));
    await out(1, stack(ev, free, b.members[1]!, b.g, { acq: ["mint", "corpse_free"] }));
    await out(2, stack(ev, solo, a.members[3]!, null, { acq: ["mint", "pass"] }));
    // a.members[4] leaves AAA before his exit (HW §9.4: a solo side for the rest of the session), carries his own two,
    // and rejoins after: a new membership.
    await db.execute(sql`delete from guild_members where user_id = ${a.members[4]!}::uuid`);
    await applyExit(db, exitReport(m, a.members[4]!, a.entries[4]!, { resources: [stack(ev, own, a.members[3]!, a.g, { acq: ["mint", "pass"] })] }), new Date(NOW));
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${a.members[4]!}::uuid, ${a.g}::uuid, 'member', ${new Date(NOW + MIN)})`);
    const ex = await db.execute<{ g: string | null }>(sql`select extracted_guild_id::text as g from resource_units where event_id = ${ev}::uuid and seq = 4`);
    assert.equal(ex.rows[0]!.g, null, "no guild at the exit (extractGuildOf)");
    // Contested for AAA: only the condition under test can zero the row.
    await finishEvent(db, summaryOf(ev, m, [side(a.g, 5), side(b.g, 2)], [
      { from: a.g, to: b.g, dmg: 150, fromCanContest: true },
      { from: b.g, to: a.g, dmg: 150, fromCanContest: true },
    ]), NOW + 2 * MIN);
    const cases: Array<[number, number, string]> = [[0, 1, "foreign_resource"], [1, 1, "foreign_resource"], [2, 1, "foreign_resource"], [4, 2, "guild_changed"]];
    for (const [k, n, reason] of cases) {
      const d = await donate(db, a.members[k]!, { requestId: rid(), resource: "oil", units: n }, NOW + 3 * MIN);
      assert.ok(d.ok && d.units === n && d.points === 0 && d.scoredUnits === 0, `member ${k}: ${JSON.stringify(d)}`);
      const rows = await points(a.members[k]!);
      assert.deepEqual(rows.map((r) => [r.points, r.reason]), [[0, reason]], `member ${k}`);
      assert.equal(rows[0]!.raw, n * SEASON_RULES.DONATE_PTS_PER_BP);
    }
    // The base got every unit's BP all the same (GS B-2: the base takes BP without the multipliers).
    const store = await db.execute<{ bp: string }>(sql`select bp from guild_base_store where guild_id = ${a.g}::uuid and resource = 'oil'`);
    assert.equal(Number(store.rows[0]!.bp), 5);
  });

  test("A-15 on a synthetic sparring: the third look-alike event of a qualified pair raises the flag at its DONE, not before", async () => {
    await world();
    await season();
    const t3 = L.tiles.filter((x) => x.tier === 3).slice(0, 3);
    assert.equal(t3.length, 3);
    let a: Crew | null = null;
    let b: Crew | null = null;
    const flags = async () => (await db.execute<{ n: number }>(sql`select count(*)::int as n from integrity_flags where detector = 'sparring'`)).rows[0]!.n;
    for (const [i, t] of t3.entries()) {
      const m = await room(t.key);
      const ev = await eventRow(t.key);
      if (!a || !b) {
        a = await crew("SPA", 3, m, t.key);
        b = await crew("SPB", 3, m, t.key);
      }
      const quota = sideQuotaUnits(eventCapUnits("oil", 3));
      // Both carry ≥ A15.QUOTA_SHARE of the quota, trade a little over CONTEST_DMG within 30 s, nobody dies.
      const dmg = SEASON_RULES.CONTEST_DMG + 20;
      const s = summaryOf(ev, m, [side(a.g, quota), side(b.g, quota)], [
        { from: a.g, to: b.g, dmg: dmg / 2, fromCanContest: true },
        { from: b.g, to: a.g, dmg: dmg / 2, fromCanContest: true },
      ], [{ a: a.g < b.g ? a.g : b.g, b: a.g < b.g ? b.g : a.g, togetherMs: 300_000, dmgBetween: dmg, firstHitAtMs: 6 * MIN, lastHitAtMs: 6 * MIN + 30_000, deathsBetween: 0, mixedSquadHeld: false }]);
      assert.equal((await finishEvent(db, s, NOW + i * MIN)).status, "done");
      assert.equal(await flags(), i < INTEGRITY.A15.PER_PAIR - 1 ? 0 : 1, `after event ${i + 1}`);
    }
    // Both sides were contested (×1.0) — the flag is what the admin confirms into ×0.5 compensating rows (GS P-4 p. 5).
    const p = await db.execute<{ n: number }>(sql`select count(*)::int as n from world_event_participants where contested`);
    assert.equal(Number(p.rows[0]!.n), 6);
    const f = await db.execute<{ subject_id: string; evidence: { sparring: { events: string[] } } }>(sql`select subject_id, evidence from integrity_flags where detector = 'sparring'`);
    assert.equal(f.rows[0]!.evidence.sparring.events.length, INTEGRITY.A15.PER_PAIR);
    // The nightly run finds it raised (idempotent).
    const r = await sparringDetector.run({ db, now: new Date(NOW + 5 * MIN), seasonId: "ts1", seasonEndsAt: null, rosterLockAt: null });
    assert.equal((Array.isArray(r) ? r : r.drafts).length, 1);
  });

  test("the book's equation over random mints, hops between three rooms, buffered posts, deaths, extracts, a wipe and a crash", async () => {
    await world();
    const keys = [T3.key, T2.key, L.tiles.filter((x) => x.tier === 2)[1]!.key];
    const rooms = [] as string[];
    for (const k of keys) rooms.push(await room(k));
    const ev = await eventRow(T3.key);
    const cap = eventCapUnits("oil", 3);
    const u = await user();
    const e = await entry(u, rooms[0]!, null, T3.key);
    const rnd = (() => {
      let x = 2_025_10;
      return () => ((x = (x * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    })();
    /** The model: each seq's state and room (null outside a room). */
    const model = new Map<number, { state: string; room: string | null }>();
    const ended = new Set<string>();
    /** Seqs granted in a room whose mint post has not landed (the host's buffer, HW §9.12). */
    const buffered = new Map<string, number[]>();
    let next = 1;
    const inRoom = (r: string) => [...model].filter(([, v]) => v.state === "in_raid" && v.room === r).map(([q]) => q);
    const pick = (xs: number[], n: number) => xs.filter(() => rnd() < n);
    const check = async (step: number | string) => {
      const rows = await db.execute<{ seq: number; state: string; match_id: string | null }>(sql`select seq, state, match_id::text as match_id from resource_units where event_id = ${ev}::uuid order by seq`);
      assert.equal(rows.rows.length, model.size, `step ${step}: count(*) = minted`);
      for (const r of rows.rows) {
        const want = model.get(Number(r.seq));
        assert.ok(want, `step ${step}: seq ${r.seq} unknown`);
        assert.deepEqual([r.state, r.match_id], [want!.state, want!.room], `step ${step}: seq ${r.seq}`);
      }
      assert.ok(model.size <= cap);
      for (const x of resourceChecks) assert.equal((await db.transaction((tx) => x.run(tx))).count, 0, `step ${step}: ${x.key}`);
    };
    for (let step = 0; step < 60; step++) {
      const live = rooms.filter((r) => !ended.has(r));
      const r = rnd();
      const at = new Date(NOW + step * 1_000);
      if (r < 0.25 && !ended.has(rooms[0]!) && next <= cap - 8) {
        // A round's grant in the event room (sometimes still buffered: written later by a hop or an extract).
        const n = 1 + Math.floor(rnd() * 6);
        const seqs = Array.from({ length: n }, () => next++);
        if (rnd() < 0.7) {
          await mintResources(db, { eventId: ev, matchId: rooms[0]!, atMs: 0, units: seqs.map((seq) => ({ seq, userId: u, entryId: e, guildId: null })) }, at.getTime());
          for (const q of seqs) model.set(q, { state: "in_raid", room: rooms[0]! });
        } else (buffered.get(rooms[0]!) ?? buffered.set(rooms[0]!, []).get(rooms[0]!)!).push(...seqs);
      } else if (r < 0.55 && live.length >= 2) {
        // A hop of everything one carrier holds in a room (with that room's buffered seqs) to another live room.
        const from = live[Math.floor(rnd() * live.length)]!;
        const to = live.filter((x) => x !== from)[Math.floor(rnd() * (live.length - 1))]!;
        const held = pick(inRoom(from), 0.6);
        const buf = buffered.get(from) ?? [];
        buffered.set(from, []);
        // Now and then a seq that is not in `from` (a duplicated seq): dropped.
        const dup = rnd() < 0.2 ? [...model].find(([, v]) => v.state !== "in_raid" || v.room !== from)?.[0] : undefined;
        const seqs = [...held, ...buf, ...(dup !== undefined ? [dup] : [])];
        if (seqs.length === 0) continue;
        const res = await db.transaction((tx) => hopResources(tx, { fromMatch: from, toMatch: to, worldId: W, hopId: randomUUID() }, [stack(ev, seqs, u, null)], at));
        for (const q of [...held, ...buf]) model.set(q, { state: "in_raid", room: to });
        assert.equal(res.moved, held.length + buf.length, `step ${step}: moved`);
        assert.deepEqual(res.dropped.map((d) => d.seq), dup !== undefined ? [dup] : []);
      } else if (r < 0.7) {
        const where = live[Math.floor(rnd() * live.length)];
        if (!where) continue;
        const out = pick(inRoom(where), 0.5);
        const buf = buffered.get(where) ?? [];
        buffered.set(where, []);
        if (out.length + buf.length === 0) continue;
        await db.transaction((tx) => extractResources(tx, { matchId: where, userId: u, entryId: e, resources: [stack(ev, [...out, ...buf], u, null)] }, at));
        for (const q of [...out, ...buf]) model.set(q, { state: "in_stash", room: null });
      } else if (r < 0.82) {
        const where = live[Math.floor(rnd() * live.length)];
        if (!where) continue;
        const broke = pick(inRoom(where), 0.2);
        if (broke.length === 0) continue;
        await db.transaction((tx) => breakResources(tx, where, [{ ev, seqs: broke }], at));
        for (const q of broke) model.set(q, { state: "destroyed", room: null });
      }
      await check(step);
      if (step === 30) {
        // The second room is wiped (a few expired on the ground, the rest MIA); the third crashes (void).
        const [wiped, crashed] = [rooms[1]!, rooms[2]!];
        const exp = pick(inRoom(wiped), 0.3);
        await db.transaction((tx) => endRoomResources(tx, wiped, [{ ev, seqs: exp }], at));
        for (const q of inRoom(wiped)) model.set(q, { state: "destroyed", room: null });
        await db.transaction((tx) => voidRoomResources(tx, crashed, at));
        for (const q of inRoom(crashed)) model.set(q, { state: "void", room: null });
        // Their buffered posts are lost with them (never written: the seq stays unminted).
        buffered.set(wiped, []);
        buffered.set(crashed, []);
        ended.add(wiped);
        ended.add(crashed);
        await check("wipe + crash");
      }
    }
    assert.ok(model.size > 20, `${model.size} units minted`);
    const states = new Set([...model.values()].map((v) => v.state));
    for (const s of ["in_raid", "in_stash", "destroyed"]) assert.ok(states.has(s), `some unit is ${s}`);
  });

  test("HW §9.12: a server in prime time without a plan for QUIET_MS alerts once an hour (the resource-score run in the hour's first EVERY_MS)", async () => {
    await world();
    const q = RES_PLAN.QUEUE_ALERT;
    // Prime time: the rooms' heartbeats count ≥ MIN_H humans in active sessions.
    const m = await room(T2.key);
    const c = tileCycleNow(T2.phase, NOW);
    await recordHeartbeat(db, {
      serverId: HOST, instanceId: "inst-1", worldId: W, at: NOW,
      rooms: [{ matchId: m, tileKey: T2.key, tileCycle: c.cycle, seatHolders: q.MIN_H, humans: q.MIN_H, bodies: 0, runtimesLeft: 300, stepP99: 3, bySide: {}, active: q.MIN_H, asleep: false, evacLeft: 1 }],
    }, NOW);
    const sent: string[] = [];
    const alert = async (t: string) => void sent.push(t);
    const hourStart = Math.floor(NOW / HOUR) * HOUR;
    assert.equal(queueAlertDue(hourStart + MIN), true);
    assert.equal(queueAlertDue(hourStart + q.EVERY_MS + MIN), false);
    assert.deepEqual(await planQueueAlerts(db, NOW, alert, () => true), [W]);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /no plan on eu1/);
    assert.deepEqual(await planQueueAlerts(db, NOW + 1_000, alert, () => false), [W], "still quiet");
    assert.equal(sent.length, 1, "not again within the hour");
    // A plan written: quiet no more.
    await eventRow(T2.key);
    assert.deepEqual(await planQueueAlerts(db, NOW + 2_000, alert, () => true), []);
    // Few humans: no prime time, no alert even without plans.
    await db.execute(sql`delete from world_events`);
    await recordHeartbeat(db, {
      serverId: HOST, instanceId: "inst-1", worldId: W, at: NOW + 3_000,
      rooms: [{ matchId: m, tileKey: T2.key, tileCycle: c.cycle, seatHolders: 2, humans: 2, bodies: 0, runtimesLeft: 300, stepP99: 3, bySide: {}, active: 2, asleep: false, evacLeft: 1 }],
    }, NOW + 3_000);
    assert.deepEqual(await planQueueAlerts(db, NOW + 4_000, alert, () => true), []);
  });

  test("the season's event stats: VOID and running events count their book, event bosses are no resource events", async () => {
    await world();
    await season();
    const crashKey = L.tiles.filter((x) => x.tier === 2)[1]!.key;
    const m1 = await room(T3.key);
    const ev1 = await eventRow(T3.key);
    const m2 = await room(crashKey);
    const ev2 = await eventRow(crashKey);
    const bossKey = L.tiles.filter((x) => x.tier === 3)[1]!.key;
    await eventRow(bossKey, "foreman");
    const c1 = await crew("RUN", 1, m1, T3.key);
    const c2 = await crew("VOD", 1, m2, crashKey);
    // A running event: 10 minted, 6 carried out. A crashed one: 8 minted, 3 carried out before the crash.
    const s1 = await mint(ev1, m1, { id: c1.members[0]!, entry: c1.entries[0]!, guild: c1.g }, 1, 10);
    await applyExit(db, exitReport(m1, c1.members[0]!, c1.entries[0]!, { resources: [stack(ev1, s1.slice(0, 6), c1.members[0]!, c1.g)] }), new Date(NOW));
    const s2 = await mint(ev2, m2, { id: c2.members[0]!, entry: c2.entries[0]!, guild: c2.g }, 1, 8);
    await applyExit(db, exitReport(m2, c2.members[0]!, c2.entries[0]!, { resources: [stack(ev2, s2.slice(0, 3), c2.members[0]!, c2.g)] }), new Date(NOW));
    await db.transaction((tx) => voidRoomResources(tx, m2, new Date(NOW + MIN)));
    const v = await db.execute<{ state: string; minted: number }>(sql`select state, minted from world_events where id = ${ev2}::uuid`);
    assert.deepEqual([v.rows[0]!.state, Number(v.rows[0]!.minted)], ["VOID", 8], "VOID keeps the book's minted");
    const st = await eventStatsByServer(db, { startsAt: NOW - DAY, endsAt: null });
    assert.deepEqual(st.servers.map((x) => [x.server, x.planned, x.minted]), [[W, 1, 18]], "the boss row and the VOID one are not planned resource events; 10 + 8 minted");
    assert.equal(st.servers[0]!.extractedShare, 9 / 18);
  });
});

// ---------------------------------------------------------------- third pass (20.10): the market at the donation, the journal, the deadline

describe("P-4 p. 1 through the market, the book's journal (HW §9.11), resource_stash_v's deadline (HW §9.9)", () => {
  const CFG: SpoilsPayConfig = {
    mint: "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos", decimals: 6, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    rpcUrl: "http://fake", seasonId: "ts1", wallets: { owner: Keypair.generate().publicKey.toBase58(), pool: Keypair.generate().publicKey.toBase58() },
  };

  /** Seller lists `n` oil, buyer reserves the lot, the `p2p_res` grant moves them (the payment itself is resource-lots.test.ts's). */
  async function buyLot(seller: string, buyer: string, n: number, at: Date): Promise<string> {
    for (const id of [seller, buyer]) await db.execute(sql`update users set wallet_pubkey = ${Keypair.generate().publicKey.toBase58()} where id = ${id}::uuid`);
    const lot = await createResourceLot(db, seller, { resource: "oil", units: n, price: n * 10 }, { sellUnlockLevel: 1, now: at });
    assert.ok(lot.ok, JSON.stringify(lot));
    const rs = await reserveResourceLot(db, buyer, lot.listingId, { cfg: CFG, now: () => at });
    assert.ok(rs.ok, JSON.stringify(rs));
    const row = await db.execute<{ reserve_n: number }>(sql`select reserve_n from resource_listings where id = ${lot.listingId}::uuid`);
    await db.transaction((tx) =>
      grantResourceLot(tx, { id: rs.intent.id, userId: buyer, reason: P2P_RES_REASON, refId: p2pRefId(lot.listingId, Number(row.rows[0]!.reserve_n)), seasonId: "ts1", amountBase: 0n }),
    );
    return lot.listingId;
  }

  test("P-4 p. 1: units the donor bought on the market — never carried out by him — build the base and score 0 (foreign_resource), the seller's own score", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const sel = await crew("SEL", 3, m, T3.key);
    const buy = await crew("BUY", 3, m, T3.key);
    // The seller carries out 15 of his own; the event is contested for both guilds (both are qualified rivals).
    await carry(ev, m, sel, 0, 1, 15);
    await finishEvent(db, summaryOf(ev, m, [side(sel.g, 15), side(buy.g, 0)], [
      { from: sel.g, to: buy.g, dmg: 150, fromCanContest: true },
      { from: buy.g, to: sel.g, dmg: 120, fromCanContest: true },
    ]), NOW);
    // The buyer — in a guild, contested for it too — buys 10 of them and donates all 10.
    const lot = await buyLot(sel.members[0]!, buy.members[0]!, 10, new Date(NOW + MIN));
    const w = (await donateWindow(db, buy.members[0]!, NOW + 2 * MIN))!;
    assert.deepEqual(w.rows.map((r) => [r.resource, r.units, r.counted, r.baseOnly]), [["oil", 10, 0, 10]], "the window: Base only");
    const d = await donate(db, buy.members[0]!, { requestId: rid(), resource: "oil", units: 10 }, NOW + 2 * MIN);
    assert.ok(d.ok);
    assert.deepEqual([d.units, d.bp, d.scoredUnits, d.points], [10, 10, 0, 0]);
    const rows = await points(buy.members[0]!);
    assert.ok(rows.every((r) => r.points === 0 && r.reason === "foreign_resource"), JSON.stringify(rows));
    const store = await db.execute<{ bp: string }>(sql`select bp from guild_base_store where guild_id = ${buy.g}::uuid and resource = 'oil'`);
    assert.equal(Number(store.rows[0]!.bp), 10, "the base still gets the BP");
    // The same rule on the seller's side: his own 5 left in the stash score in full (5 × 1 × 3 × 1.0).
    const s = await donate(db, sel.members[0]!, { requestId: rid(), resource: "oil", units: 5 }, NOW + 3 * MIN);
    assert.ok(s.ok);
    assert.equal(s.points, 15);
    // The bought unit's journal: mint → extract (by the seller, with its acq) → list → buy → donate.
    const bought = await db.execute<{ seq: number }>(sql`select seq from resource_unit_events where event_id = ${ev}::uuid and reason = 'buy' order by seq limit 1`);
    const h = await unitHistory(db, ev, Number(bought.rows[0]!.seq));
    assert.deepEqual(h.map((x) => `${x.reason}:${x.from ?? "-"}>${x.to}`), ["mint:->in_raid", "extract:in_raid>in_stash", "list:in_stash>listed", "buy:listed>in_stash", "donate:in_stash>donated"]);
    assert.deepEqual([h[3]!.ref, h[3]!.userId, h[4]!.userId], [lot, buy.members[0]!, buy.members[0]!]);
    assert.deepEqual([h[1]!.userId, h[1]!.acq], [sel.members[0]!, ["mint"]]);
    for (const c of resourceChecks) assert.equal((await db.transaction((tx) => c.run(tx))).count, 0, c.key);
  });

  test("the journal follows every move — mint, hop A → B, extract, break, the room's end, a crash, a late mint — once each, and the nightly check finds a gap", async () => {
    await world();
    const t3 = L.tiles.filter((x) => x.tier === 3);
    const a = await room(t3[0]!.key);
    const b = await room(t3[1]!.key);
    const ev = await eventRow(t3[0]!.key);
    const u = await user();
    const en = await entry(u, a, null, t3[0]!.key);
    const seqs = await mint(ev, a, { id: u, entry: en, guild: null }, 1, 6);
    // A replayed mint journals nothing more.
    await mint(ev, a, { id: u, entry: en, guild: null }, 1, 6);
    const hopId = randomUUID();
    await db.transaction((tx) => hopResources(tx, { fromMatch: a, toMatch: b, worldId: W, hopId }, [stack(ev, [...seqs, 7], u, null)], new Date(NOW)));
    // seq 7 had no row (its mint still buffered): written in B as mint_late.
    await db.transaction((tx) => breakResources(tx, b, [{ ev, seqs: [1] }], new Date(NOW)));
    assert.equal((await db.transaction((tx) => extractResources(tx, exitReport(b, u, en, { resources: [stack(ev, [2, 3], u, null)] }), new Date(NOW)))).refused, 0);
    await db.transaction((tx) => endRoomResources(tx, b, [{ ev, seqs: [4] }], new Date(NOW)));
    const h = async (q: number) => (await unitHistory(db, ev, q)).map((x) => `${x.reason}:${x.to}`);
    assert.deepEqual(await h(1), ["mint:in_raid", "hop:in_raid", "break:destroyed"]);
    assert.deepEqual(await h(2), ["mint:in_raid", "hop:in_raid", "extract:in_stash"]);
    assert.deepEqual(await h(4), ["mint:in_raid", "hop:in_raid", "expire:destroyed"]);
    assert.deepEqual(await h(5), ["mint:in_raid", "hop:in_raid", "mia:destroyed"]);
    assert.deepEqual(await h(7), ["mint_late:in_raid", "mia:destroyed"]);
    const hop = (await unitHistory(db, ev, 2)).find((x) => x.reason === "hop")!;
    assert.deepEqual([hop.matchId, hop.ref], [b, hopId]);
    // A crash of another room voids its units.
    const c = await room(t3[2]!.key);
    const ev2 = await eventRow(t3[2]!.key);
    await mint(ev2, c, { id: u, entry: en, guild: null }, 1, 2);
    await db.transaction((tx) => voidRoomResources(tx, c, new Date(NOW)));
    assert.deepEqual(await h(1), ["mint:in_raid", "hop:in_raid", "break:destroyed"], "untouched");
    assert.deepEqual((await unitHistory(db, ev2, 1)).map((x) => `${x.reason}:${x.to}`), ["mint:in_raid", "void:void"]);
    const check = resourceChecks.find((x) => x.key === "resource_journal")!;
    assert.equal((await db.transaction((tx) => check.run(tx))).count, 0);
    // A move written without its journal row is caught.
    await db.execute(sql`update resource_units set state = 'void', end_reason = 'void', owner = null where event_id = ${ev}::uuid and seq = 3`);
    const bad = await db.transaction((tx) => check.run(tx));
    assert.equal(bad.count, 1);
    assert.deepEqual(bad.sample, [`${ev}:3`]);
  });

  test("resource_stash_v groups by the donate deadline (HW §9.9) and its deadline_at is donateDeadline's, week by week", async () => {
    await season();
    const s = await seasonAt(db, NOW);
    const owner = await user();
    const ev = randomUUID();
    const start = s.startsAt!;
    // Extracts in week 1, week 2 (twice), week 3, before the season and after its end.
    const at = [start + DAY, start + WEEK + HOUR, start + WEEK + 5 * DAY, start + 2 * WEEK + 3 * HOUR, start - DAY, start + SEASON_RULES.LENGTH_DAYS * DAY + HOUR];
    for (const [k, x] of at.entries()) {
      await db.execute(sql`
        insert into resource_units (event_id, seq, world_id, def, w, state, minted_to, mint_guild, acq, owner, extracted_by, extracted_guild_id, extracted_at, clean)
        values (${ev}::uuid, ${k + 1}, ${W}, 'res_oil', 1, 'in_stash', ${owner}::uuid, ${owner}::uuid, '{mint}'::text[], ${owner}::uuid, ${owner}::uuid, ${owner}::uuid, ${new Date(x)}, true)`);
    }
    const r = await db.execute<{ units: number; deadline_at: Date | string | null }>(sql`
      select units, deadline_at from resource_stash_v where owner = ${owner}::uuid order by deadline_at`);
    const want = new Map<number, number>();
    for (const x of at) want.set(donateDeadline(start, x), (want.get(donateDeadline(start, x)) ?? 0) + 1);
    assert.deepEqual(
      r.rows.map((x) => [new Date(x.deadline_at!).getTime(), Number(x.units)]),
      [...want].sort((p, q) => p[0] - q[0]),
      "one row per deadline, the deadline of the rules book",
    );
    // The stash's row: the nearest deadline of the own units.
    const st = (await resourceStash(db, owner))[0]!;
    assert.equal(st.units, at.length);
    assert.equal((await stashResources(db, owner))[0]!.donateBy, Math.min(...want.keys()));
  });
});

// ---------------------------------------------------------------- the adversarial review of WP-10 (19.10)

describe("review: late mints, a leave racing a donation, a trophy before the killer's exit, the stash's index", () => {
  const endOf = (matchId: string, key: string, entries: string[] = []) =>
    ({ matchId, mapId: L.byKey.get(key)!.mapId as never, matchSeed: 7, startedAt: NOW - HOUR, endedAt: NOW, participants: [], leftOnMap: [], minted: [], entries });

  test("a mint that lands after its room's end report (W was away, the end won the race) writes its units mia — never in_raid in a settled room", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const a = await user();
    const g = await guild("LATE", [a]);
    const ea = await entry(a, m, g, T3.key);
    await mint(ev, m, { id: a, entry: ea, guild: g }, 1, 3);
    // a walks out with 1, 2 and 4 (seq 4's mint still on its way: the exit writes its row).
    const ex = await applyExit(db, exitReport(m, a, ea, { resources: [stack(ev, [1, 2, 4], a, g)] }), new Date(NOW));
    assert.equal(ex.status, "applied");
    await applyEnd(db, endOf(m, T3.key, [ea]), new Date(NOW + MIN));
    // The host's mint lane catches up: 4 is the exit's already, 5 and 6 stayed in the room to its end.
    const r = await mintResources(db, { eventId: ev, matchId: m, atMs: 0, units: [4, 5, 6].map((seq) => ({ seq, userId: a, entryId: ea, guildId: g })) }, NOW + 2 * MIN);
    assert.deepEqual(r, { status: "ok", written: 2 });
    assert.deepEqual(await units(ev), { in_stash: 3, destroyed: 3 });
    const why = await db.execute<{ seq: number; end_reason: string }>(sql`select seq, end_reason from resource_units where event_id = ${ev}::uuid and state = 'destroyed' order by seq`);
    assert.deepEqual(why.rows.map((x) => [Number(x.seq), x.end_reason]), [[3, "mia"], [5, "mia"], [6, "mia"]]);
    assert.deepEqual((await unitHistory(db, ev, 5)).map((x) => `${x.reason}:${x.to}`), ["mint:in_raid", "mia:destroyed"]);
    for (const c of resourceChecks) assert.equal((await db.transaction((tx) => c.run(tx))).count, 0, c.key);
  });

  test("a unit whose mint post was dropped reaches the book through the exit after DONE: minted follows the book (resource_event_equation)", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const a = await user();
    const g = await guild("DROP", [a]);
    const ea = await entry(a, m, g, T3.key);
    await mint(ev, m, { id: a, entry: ea, guild: g }, 1, 5);
    assert.equal((await finishEvent(db, summaryOf(ev, m, [side(g, 7, [a])]), NOW)).status, "done");
    const ex = await applyExit(db, exitReport(m, a, ea, { resources: [stack(ev, [1, 2, 6, 7], a, g)] }), new Date(NOW + MIN));
    assert.equal(ex.status, "applied");
    const e = await db.execute<{ minted: number }>(sql`select minted from world_events where id = ${ev}::uuid`);
    assert.equal(Number(e.rows[0]!.minted), 7);
    const eq = resourceChecks.find((x) => x.key === "resource_event_equation")!;
    assert.equal((await db.transaction((tx) => eq.run(tx))).count, 0);
  });

  test("a donation racing a leave: the member who left (committed) while his donation waited gives nothing to the guild", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const c = await crew("RACE", 3, m, T3.key);
    await carry(ev, m, c, 0, 1, 6);
    await finishEvent(db, summaryOf(ev, m, [side(c.g, 6)]), NOW);
    const a = c.members[0]!;
    // The donation passes its first membership read, then waits for the member's donation lock (held here) …
    const hold = await pool.connect();
    try {
      await hold.query("begin");
      await hold.query("select pg_advisory_xact_lock(727111, hashtext($1))", [a]);
      const p = donate(db, a, { requestId: rid(), resource: "oil", units: 6 }, NOW + MIN);
      for (let k = 0; k < 100; k++) {
        const w = await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`);
        if (Number(w.rows[0]!.n) > 0) break;
        await new Promise((res) => setTimeout(res, 20));
      }
      // … the member leaves meanwhile (committed), then the lock goes.
      await db.execute(sql`delete from guild_members where user_id = ${a}::uuid`);
      await hold.query("commit");
      const r = await p;
      assert.deepEqual(r, { ok: false, code: "no_guild" });
    } finally {
      hold.release();
    }
    assert.deepEqual(await units(ev), { in_stash: 6 });
    const d = await db.execute<{ n: number }>(sql`select count(*)::int as n from guild_donations`);
    assert.equal(Number(d.rows[0]!.n), 0);
  });

  test("P-5: a trophy donated before the killer's exit waits for the kill's row (no 0 for good); a killer whose session ended without one — 0", async () => {
    await world();
    await season();
    const m = await room(T3.key);
    const ev = await eventRow(T3.key);
    const vic = await crew("VICT", 3, m, T3.key);
    const kil = await crew("KILR", 3, m, T3.key);
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('ts1', ${vic.g}::uuid, ${vic.members[0]!}::uuid, 'extract', 'legit3', 1500, 1500, ${new Date(Math.floor(NOW / DAY) * DAY - 3 * WEEK).toISOString().slice(0, 10)}::date, ${new Date(NOW - DAY)})`);
    // kil 0 shot vic 0 and vic 1; kil 1 carried both bodies' oil out at once — kil 0 fights on.
    const b0 = await mint(ev, m, { id: vic.members[0]!, entry: vic.entries[0]!, guild: vic.g }, 1, 10);
    const b1 = await mint(ev, m, { id: vic.members[1]!, entry: vic.entries[1]!, guild: vic.g }, 11, 10);
    const trophy = (seqs: number[], k: number) =>
      stack(ev, seqs, vic.members[k]!, vic.g, { acq: ["mint", "corpse_kill"], tk: kil.members[0]!, tv: vic.members[k]!, tg: kil.g, kid: vic.entries[k]! });
    const ex = await applyExit(db, exitReport(m, kil.members[1]!, kil.entries[1]!, { resources: [trophy(b0, 0)] }), new Date(NOW));
    assert.equal(ex.status, "applied");
    await finishEvent(db, summaryOf(ev, m, [side(vic.g, 20), side(kil.g, 0)]), NOW);
    const carrier = kil.members[1]!;
    const w = (await donateWindow(db, carrier, NOW + MIN))!;
    assert.deepEqual(w.rows.map((r) => [r.units, r.counted]), [[10, 10]], "shown as counting until the kill is known");
    const d = await donate(db, carrier, { requestId: rid(), resource: "oil", units: 10 }, NOW + MIN);
    assert.ok(d.ok);
    assert.deepEqual([d.units, d.points], [10, 0]);
    assert.deepEqual(await points(carrier), [], "nothing written while the killer is still in his session");
    assert.equal((await resourceScore(db, NOW + 5 * MIN)).points, 0, "the sweep waits too");
    // The killer's exit writes the kill (raids.ts recordPvpKills): the next sweep scores the trophy, half of P-4.
    await db.execute(sql`update raid_entries set status = 'exited' where entry_id = ${kil.entries[0]!}::uuid`);
    await db.execute(sql`
      insert into pvp_kills (killer_id, victim_id, match_id, entry_id, ranked, at, killer_guild_id, victim_guild_id, victim_entry_id, victim_stake_cents, tier, killed_at)
      values (${kil.members[0]!}::uuid, ${vic.members[0]!}::uuid, ${m}::uuid, ${kil.entries[0]!}::uuid, true, ${new Date(NOW + 2 * MIN)}, ${kil.g}::uuid, ${vic.g}::uuid,
        ${vic.entries[0]!}::uuid, 5000, 3, ${new Date(NOW - 10 * MIN)})`);
    await resourceScore(db, NOW + 10 * MIN);
    assert.deepEqual((await points(carrier)).map((r) => [r.source, r.raw, r.points, r.reason]), [["trophy", 15, 15, null]]);
    // The second body: the killer's session is over (exited above) and no kill row names vic 1 — 0 at once.
    const ex2 = await applyExit(db, exitReport(m, kil.members[2]!, kil.entries[2]!, { resources: [trophy(b1, 1)] }), new Date(NOW + 3 * MIN));
    assert.equal(ex2.status, "applied");
    const d2 = await donate(db, kil.members[2]!, { requestId: rid(), resource: "oil", units: 10 }, NOW + 11 * MIN);
    assert.ok(d2.ok);
    assert.deepEqual((await points(kil.members[2]!)).map((r) => [r.source, r.points, r.reason]), [["donate", 0, "foreign_resource"]]);
  });

  test("an event's state report from another room of the world is refused; its own room's skip voids it", async () => {
    await world();
    const t3 = L.tiles.filter((x) => x.tier === 3);
    const a = await room(t3[0]!.key);
    const b = await room(t3[1]!.key);
    const ev = await eventRow(t3[0]!.key);
    await db.execute(sql`update world_events set match_id = ${a}::uuid where id = ${ev}::uuid`);
    assert.deepEqual(await eventState(db, { kind: "res_state", eventId: ev, matchId: b, state: "skipped" }, NOW), { status: "unknown_event" });
    assert.deepEqual(await eventState(db, { kind: "res_state", eventId: ev, matchId: b, state: "active" }, NOW), { status: "unknown_event" });
    const s0 = await db.execute<{ state: string }>(sql`select state from world_events where id = ${ev}::uuid`);
    assert.equal(s0.rows[0]!.state, "PLANNED");
    assert.deepEqual(await eventState(db, { kind: "res_state", eventId: ev, matchId: a, state: "skipped" }, NOW), { status: "ok" });
    const s1 = await db.execute<{ state: string }>(sql`select state from world_events where id = ${ev}::uuid`);
    assert.equal(s1.rows[0]!.state, "VOID");
  });

  test("GET /api/stash reads the book by index (resource_stash_v: in_stash and listed), not by a scan of every unit", async () => {
    const owner = await user();
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const r = await tx.execute<{ "QUERY PLAN": string }>(sql`explain select def, state, own, units, bp, deadline_at from resource_stash_v where owner = ${owner}::uuid`);
      return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
    });
    assert.match(plan, /resource_units_holder_idx/);
    assert.doesNotMatch(plan, /Seq Scan on resource_units/);
  });
});

describe("review: the reads that run often stay off a scan of the whole book", () => {
  test("A-5 at every DONE reads the trophies by the killer's guild (resource_units_trophy_idx), not the whole book", async () => {
    const g = randomUUID();
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const r = await tx.execute<{ "QUERY PLAN": string }>(sql`
        explain select u.tg, u.tv, min(u.extracted_at) from resource_units u
        where 'corpse_kill' = any(u.acq) and u.tg is not null and u.tv is not null and u.extracted_at >= ${new Date(NOW - WEEK)} and u.extracted_at <= ${new Date(NOW)}
          and u.tg in (${g}::uuid) group by u.tg, u.tv, u.kid`);
      return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
    });
    assert.match(plan, /resource_units_trophy_idx/);
    assert.doesNotMatch(plan, /Seq Scan on resource_units/);
  });

  test("/season's changelog is read once a minute per instance (its event stats count the season's whole book)", async () => {
    await world();
    const { seasonChangelog, CHANGELOG_MEMO_MS } = await import("../season/public-log");
    const s = { startsAt: NOW - DAY - Math.floor(Math.random() * 1_000), endsAt: null };
    const t2 = L.tiles.filter((x) => x.tier === 2);
    await eventRow(t2[0]!.key);
    const first = await seasonChangelog(db, s, NOW);
    assert.equal(first.events.servers[0]!.planned, 1);
    await eventRow(t2[1]!.key);
    assert.equal((await seasonChangelog(db, s, NOW + 1_000)).events.servers[0]!.planned, 1, "the same minute: the memo");
    assert.equal((await seasonChangelog(db, s, NOW + CHANGELOG_MEMO_MS + 1)).events.servers[0]!.planned, 2, "a minute later: read again");
  });
});
