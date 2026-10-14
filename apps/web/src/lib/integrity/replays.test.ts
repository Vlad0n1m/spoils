/**
 * Replays on disk and as evidence (WP-13, HEX_WORLD.md §13, GS §8.5): with REPLAY_DIR a chunk is a file
 * and its row the index; the 60-day retention and the emergency purge at DISK_PURGE never touch a
 * pinned replay; each emergency deletion is an admin_audit row and an alert line; the purge runs only on
 * REPLAY_DISK_BUDGET_GB (never on the share of a shared volume) and stops when deleting does not help;
 * weekly pins take the best sessions of the week's top guilds.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_13_integrity \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/integrity/replays.test.ts
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { sql } from "drizzle-orm";
import { INTEGRITY, REPLAY, decodeReplayChunk, encodeReplayChunk } from "@extract/shared";
import { closeTestDb, lockTestDb, makeUser, openTestDb } from "../inventory/test-db";
import { readReplayChunks, storeReplayChunk, type ReplayChunkUploadParsed } from "../admin/replay";
import { chunkPath } from "../admin/replay-disk";
import { adminPin, alertMessages, emergencyPurge, flagPinUntil, pinReplay, pinWeeklyTop, runReplayRetention, seasonEndOf } from "./replay-pins";

const { db, pool } = openTestDb();
let dir = "";
before(async () => {
  await lockTestDb(pool);
  dir = await mkdtemp(path.join(tmpdir(), "spoils-replays-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
  await closeTestDb(pool);
});
beforeEach(async () => {
  await db.execute(sql`truncate table replays, replay_chunks, replay_pins, admin_audit, season_points, season_guild_weeks, raid_entries, guild_members, guilds restart identity cascade`);
});

const NOW = new Date("2026-10-14T12:00:00Z");
const DAY = 86_400_000;

function upload(matchId: string, seq: number, startedAt: number): { u: ReplayChunkUploadParsed; data: Buffer } {
  const raw = encodeReplayChunk({ v: REPLAY.VERSION, seq, startMs: seq * 60_000, endMs: (seq + 1) * 60_000, final: false, roster: [], frames: [], events: [{ t: seq * 60_000, type: "wipe" }] });
  const data = deflateRawSync(raw);
  return {
    u: { v: REPLAY.VERSION, matchId, cycleId: 1, shard: 0, mapId: "steppe", cycleStartsAt: startedAt, seq, startMs: seq * 60_000, endMs: (seq + 1) * 60_000, frames: 0, events: 1, entries: 1, final: false, rawBytes: raw.length, data: data.toString("base64") },
    data,
  };
}

async function stored(matchId: string, startedAt: number, chunks = 1): Promise<void> {
  for (let s = 0; s < chunks; s++) {
    const { u, data } = upload(matchId, s, startedAt);
    assert.equal((await storeReplayChunk(db, u, data, dir)).status, "stored");
  }
}

test("REPLAY_DIR: the chunk is a file, the row its index; reads come from the file; a repeat writes nothing", async () => {
  const id = randomUUID();
  await stored(id, NOW.getTime(), 2);
  const rows = await db.execute<{ seq: number; has: boolean }>(sql`select seq, data is not null as has from replay_chunks where match_id = ${id} order by seq`);
  assert.deepEqual(rows.rows.map((r) => r.has), [false, false]);
  assert.ok(existsSync(chunkPath(dir, id, 0)) && existsSync(chunkPath(dir, id, 1)));
  const { u, data } = upload(id, 1, NOW.getTime());
  assert.equal((await storeReplayChunk(db, u, data, dir)).status, "exists");
  const prev = process.env.REPLAY_DIR;
  process.env.REPLAY_DIR = dir;
  try {
    const r = await readReplayChunks(db, id, 0, 5);
    assert.deepEqual(r!.chunks.map((c) => c.seq), [0, 1]);
    assert.equal(decodeReplayChunk(inflateRawSync(Buffer.from(r!.chunks[1]!.data, "base64"))).seq, 1);
  } finally {
    if (prev === undefined) delete process.env.REPLAY_DIR;
    else process.env.REPLAY_DIR = prev;
  }
  assert.throws(() => chunkPath(dir, "../etc", 0), /bad id/);
});

test("retention: unpinned replays older than RETENTION_DAYS go with their files; pinned ones stay; expired pins are dropped", async () => {
  const old = randomUUID();
  const pinned = randomUUID();
  const expired = randomUUID();
  const fresh = randomUUID();
  const long = NOW.getTime() - (INTEGRITY.REPLAYS.RETENTION_DAYS + 1) * DAY;
  await stored(old, long);
  await stored(pinned, long);
  await stored(expired, long);
  await stored(fresh, NOW.getTime() - DAY);
  await pinReplay(db, { matchId: pinned, reason: "flag", ref: "7", until: new Date(NOW.getTime() + DAY) }, NOW);
  await pinReplay(db, { matchId: expired, reason: "flag", ref: "8", until: new Date(NOW.getTime() - 1) }, NOW);
  const alerts: string[] = [];
  // A budget far above the use: no emergency purge (without one the REPLAY_DIR volume itself is the budget).
  const r = await runReplayRetention(db, { now: NOW, dir, budget: 10 ** 12, alert: async (t) => void alerts.push(t) });
  assert.equal(r.expiredPins, 1);
  assert.equal(r.deleted, 2);
  const left = await db.execute<{ match_id: string }>(sql`select match_id::text as match_id from replays order by started_at, match_id`);
  assert.deepEqual(left.rows.map((x) => x.match_id).sort(), [pinned, fresh].sort());
  assert.ok(!existsSync(path.join(dir, old)) && !existsSync(path.join(dir, expired)));
  assert.ok(existsSync(chunkPath(dir, pinned, 0)), "a pinned replay keeps its files");
  assert.deepEqual(alerts, []);
});

test("a later pin keeps the later end; no end wins", async () => {
  const id = randomUUID();
  await stored(id, NOW.getTime());
  await pinReplay(db, { matchId: id, reason: "flag", ref: "1", until: new Date(NOW.getTime() + DAY) }, NOW);
  await pinReplay(db, { matchId: id, reason: "flag", ref: "1", until: new Date(NOW.getTime() + 5 * DAY) }, NOW);
  await pinReplay(db, { matchId: id, reason: "flag", ref: "1", until: new Date(NOW.getTime() + 2 * DAY) }, NOW);
  let r = await db.execute<{ until: Date | null }>(sql`select until from replay_pins`);
  assert.equal(new Date(r.rows[0]!.until!).getTime(), NOW.getTime() + 5 * DAY);
  await pinReplay(db, { matchId: id, reason: "flag", ref: "1", until: null }, NOW);
  r = await db.execute<{ until: Date | null }>(sql`select until from replay_pins`);
  assert.equal(r.rows[0]!.until, null);
});

test("emergency purge from DISK_PURGE: the oldest unpinned replays go one by one, in age order, and stop once below the line; each audited; pinned never", async () => {
  // Eight replays of the same size (one identical chunk each), started a day apart; the oldest is pinned.
  const ids = Array.from({ length: 8 }, () => randomUUID());
  for (const [i, id] of ids.entries()) await stored(id, NOW.getTime() - (20 - i) * DAY);
  await pinReplay(db, { matchId: ids[0]!, reason: "admin", ref: "", until: null }, NOW);
  const sizes = await db.execute<{ b: string }>(sql`select bytes::text as b from replays`);
  assert.equal(new Set(sizes.rows.map((r) => r.b)).size, 1, "equal sizes");
  const total = sizes.rows.reduce((a, r) => a + Number(r.b), 0);
  // A budget the eight fill to 100 %: 7/8 = 87.5 % is still over 85 %, 6/8 = 75 % is below — exactly the two
  // oldest unpinned (ids[1], ids[2]) go, in that order, and ids[3] (next in age) stays.
  const alerts: string[] = [];
  const r = await emergencyPurge(db, { now: NOW, dir, budget: total, alert: async (t) => void alerts.push(t) });
  assert.deepEqual(r.deleted, [ids[1], ids[2]]);
  assert.equal(r.share, 6 / 8);
  const left = await db.execute<{ match_id: string }>(sql`select match_id::text as match_id from replays order by started_at`);
  assert.deepEqual(left.rows.map((x) => x.match_id), [ids[0], ...ids.slice(3)]);
  assert.ok(!existsSync(path.join(dir, ids[1]!)) && !existsSync(path.join(dir, ids[2]!)), "their files go too");
  const audit = await db.execute<{ action: string; target: string; admin_nickname: string }>(sql`select action, target, admin_nickname from admin_audit order by id`);
  assert.deepEqual(audit.rows.map((a) => a.target), [`replay:${ids[1]}`, `replay:${ids[2]}`]);
  assert.ok(audit.rows.every((a) => a.action === "replay_emergency_delete" && a.admin_nickname === "system"));
  assert.equal(alerts.length, 1);
  assert.equal(r.stop, "below");
  for (const id of [ids[1]!, ids[2]!]) assert.match(alerts[0]!, new RegExp(`deleted replay ${id}`), "a line per deletion");
  // Below the line: a second run deletes nothing.
  const again = await emergencyPurge(db, { now: NOW, dir, budget: total, alert: async () => {} });
  assert.deepEqual(again.deleted, []);
  // Only pinned left over the line: nothing more is deleted, ever.
  const r2 = await emergencyPurge(db, { now: NOW, dir, budget: 1, alert: async () => {} });
  assert.deepEqual(r2.deleted, ids.slice(3));
  const rest = await db.execute<{ match_id: string }>(sql`select match_id::text as match_id from replays`);
  assert.deepEqual(rest.rows.map((x) => x.match_id), [ids[0]]);
  assert.ok(r2.share! >= INTEGRITY.REPLAYS.DISK_PURGE, "the pinned replay keeps the disk over the line; it is never deleted");
});

test("emergency purge: without REPLAY_DISK_BUDGET_GB the volume's share deletes nothing (other data may keep it over); no progress stops", async () => {
  const ids = Array.from({ length: 25 }, () => randomUUID());
  for (const [i, id] of ids.entries()) await stored(id, NOW.getTime() - (30 - i) * DAY);
  const alerts: string[] = [];
  const vol = await emergencyPurge(db, {
    now: NOW,
    dir,
    alert: async (t) => void alerts.push(t),
    status: async () => ({ share: 0.97, source: "volume", usedBytes: 0, budgetBytes: null }),
  });
  assert.deepEqual([vol.deleted, vol.stop, alerts], [[], "no_budget", []]);
  assert.equal((await db.execute(sql`select 1 from replays`)).rows.length, 25);
  // A budget whose share does not move (a wrong budget, zero-byte rows): EMERGENCY_NO_PROGRESS deletions, then stop.
  const stuck = await emergencyPurge(db, {
    now: NOW,
    dir,
    alert: async (t) => void alerts.push(t),
    status: async () => ({ share: 0.9, source: "budget", usedBytes: 0, budgetBytes: 1 }),
  });
  assert.equal(stuck.stop, "no_progress");
  assert.equal(stuck.deleted.length, 20);
  assert.deepEqual(stuck.deleted, ids.slice(0, 20), "oldest first");
  assert.ok(alerts.length >= 1 && alerts.every((a) => a.length <= 1900));
  assert.match(alerts[0]!, /did not lower the use/);
  for (const id of stuck.deleted) assert.ok(alerts.some((a) => a.includes(`deleted replay ${id}`)), "every deletion has its alert line");
});

test("alert messages: every line in some message, none over the limit", () => {
  const lines = Array.from({ length: 60 }, (_, i) => `deleted replay ${randomUUID()} line ${i}`);
  const m = alertMessages("[SPOILS] head", lines, 400);
  assert.ok(m.length > 1 && m.every((x) => x.length <= 400));
  assert.ok(m[0]!.startsWith("[SPOILS] head"));
  assert.deepEqual(m.join("\n").split("\n").slice(1), lines);
});

test("emergency purge: a replay pinned after it was read as a candidate stays", async () => {
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  for (const [i, id] of ids.entries()) await stored(id, NOW.getTime() - (10 - i) * DAY);
  let calls = 0;
  // The status hook runs before each pick: on the first re-read, pin the next candidate (a flag landing mid-run).
  const r = await emergencyPurge(db, {
    now: NOW,
    dir,
    alert: async () => {},
    status: async () => {
      calls++;
      if (calls === 2) await pinReplay(db, { matchId: ids[1]!, reason: "flag", ref: "9", until: null }, NOW);
      return { share: calls < 3 ? 1 : 0.5, source: "budget", usedBytes: 0, budgetBytes: 1 };
    },
  });
  assert.deepEqual(r.deleted, [ids[0], ids[2]]);
});

test("an admin pin is review evidence with an end (the season end + FLAG_PIN_DAYS), audited; unpin removes it", async () => {
  const id = randomUUID();
  await stored(id, NOW.getTime());
  const admin = { id: await makeUser(db), nickname: "vlad" };
  const end = NOW.getTime() + 10 * DAY;
  assert.equal(await adminPin(db, admin, id, true, "look at 12:40", NOW, flagPinUntil(seasonEndOf({ endsAt: end, preseason: false }), NOW.getTime())), true);
  const p = await db.execute<{ reason: string; until: Date | null }>(sql`select reason, until from replay_pins`);
  assert.equal(p.rows[0]!.reason, "admin");
  assert.equal(new Date(p.rows[0]!.until!).getTime(), end + INTEGRITY.REPLAYS.FLAG_PIN_DAYS * DAY, "never endless (app/privacy)");
  assert.equal(seasonEndOf({ endsAt: end, preseason: true }), null, "the preseason has no season end: the replay's life + FLAG_PIN_DAYS");
  assert.equal(await adminPin(db, admin, id, false, null, NOW), true);
  assert.equal((await db.execute(sql`select 1 from replay_pins`)).rows.length, 0);
  assert.equal(await adminPin(db, admin, randomUUID(), true, null, NOW), false, "no such replay");
  const audit = await db.execute<{ action: string }>(sql`select action from admin_audit order by id`);
  assert.deepEqual(audit.rows.map((r) => r.action), ["replay_pin", "replay_unpin"]);
});

test("the disk alert from DISK_ALERT without a purge", async () => {
  const id = randomUUID();
  await stored(id, NOW.getTime());
  const b = Number((await db.execute<{ b: string }>(sql`select sum(bytes)::text as b from replays`)).rows[0]!.b);
  const alerts: string[] = [];
  const budget = Math.ceil(b / ((INTEGRITY.REPLAYS.DISK_ALERT + INTEGRITY.REPLAYS.DISK_PURGE) / 2));
  const r = await runReplayRetention(db, { now: NOW, dir, budget, alert: async (t) => void alerts.push(t) });
  assert.equal(r.emergency, 0);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!, /replay disk at/);
});

test("weekly pins: the best sessions of every member of the week's top guilds", async () => {
  const g = randomUUID();
  const u = await makeUser(db);
  await db.execute(sql`insert into guilds (id, name, tag) values (${g}, 'Pinned', 'PIN')`);
  await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points) values ('s1', ${g}, '2026-10-05', 100)`);
  const matches: string[] = [];
  for (let i = 0; i < INTEGRITY.REPLAYS.WEEKLY_PINS + 1; i++) {
    const m = randomUUID();
    const e = randomUUID();
    matches.push(m);
    await stored(m, NOW.getTime() - 5 * DAY);
    await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, status) values (${e}, ${m}, 1, ${u}, 'exited')`);
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week) values ('s1', ${g}, ${u}, 'extract', ${e}, ${10 + i}, ${10 + i}, '2026-10-05')`);
  }
  assert.equal(await pinWeeklyTop(db, "s1", "2026-10-05", null, NOW), INTEGRITY.REPLAYS.WEEKLY_PINS);
  const pins = await db.execute<{ match_id: string }>(sql`select match_id::text as match_id from replay_pins where reason = 'weekly'`);
  assert.deepEqual(pins.rows.map((r) => r.match_id).sort(), matches.slice(1).sort(), "the lowest-scoring session is not pinned");
  assert.equal(await pinWeeklyTop(db, "s1", "2026-10-05", null, NOW), INTEGRITY.REPLAYS.WEEKLY_PINS, "idempotent");
  const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from replay_pins`);
  assert.equal(Number(n.rows[0]!.n), INTEGRITY.REPLAYS.WEEKLY_PINS);
});
