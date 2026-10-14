/**
 * Season pass and season points (lib/season) against the isolated `extract_test` database (see
 * inventory/test-db.ts; needs migration 030): the pass is paid through the SPOILS payment rails and
 * granted once (one per player per season, a second paid one stays on record for a refund, no sale
 * after the season), the verified marks in guild views, every points source through applyExit
 * (extract + loot value, bosses, ranked kills of other guilds' players with the PvP anti-farm rules,
 * +5 a day per verified member), the week's knee (GS P-13), points to the session's guild (leaving keeps
 * the contribution), the leaderboard and the account merge. The WP-1 preseason rules in detail:
 * preseason.test.ts.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/season/season.test.ts
 * No network: the iDos payer and the price are fakes.
 */
process.env.SPOILS_SEASON_ID = "tseason";
delete process.env.SPOILS_SEASON_END;
// Season 1 proper: points under the season id itself (the preseason `s0` split: preseason.test.ts).
process.env.SPOILS_PRESEASON = "0";
process.env.GAME_SERVER_HMAC_SECRET ??= "season-test-secret-0123456789abcdef";
process.env.SESSION_SECRET ??= "season-test-session-secret-0123456789";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { SEASON, WORLD, XP, preseasonWeekScore, seasonWeek, xpToNext, type EntryRequest, type PlayerExitReport, type ShardOpenRequest } from "@extract/shared";
import { executeMerge } from "../account/merge";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { applyExit } from "../inventory/raids";
import { enterRaid, openShard } from "../inventory/world";
import type { payLegs } from "../idos/store-pay";
import { getGuildState, publicGuild, searchGuilds } from "../guild/guild";
import { createIntent, payIntentWithIdos } from "../spoils-pay/ledger";
import { currentSeason } from "./config";
import { startPassPurchase } from "./pass";
import { awardSeasonPointsForExit, guildSeasonStanding, seasonLeaderboard, weekScoreSql, type ExitPointsInput } from "./points";
import { seasonMe, seasonPublic } from "./season";
import { hasPass } from "./verified";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds, season_guild_weeks, spoils_season_pool restart identity cascade`);
});

const SID = "tseason";
const PRICE = async () => ({ usd: 0.00001, at: Date.now() }); // $5 → 500 000 SPOILS
const PLAYER = { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) };
const paidOk = (async (_p, _orderId, legs) => {
  const total = legs.reduce((a, l) => a + l.spoils, 0);
  return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
}) as typeof payLegs;

async function buyPass(userId: string) {
  const r = await startPassPurchase(db, userId, { price: PRICE, samples: null });
  assert.ok(r.ok, JSON.stringify(r));
  if (!r.ok) throw new Error("no intent");
  return payIntentWithIdos(db, userId, PLAYER, r.intent.id, { pay: paidOk });
}

/**
 * A guild with `leader` and `members` (plain rows; the founding itself is guild.test.ts's business),
 * founded and joined 4 days ago: old enough for the PvP victim guild rule (72 h) and the verified
 * bonus tenure (24 h).
 */
const OLD = new Date(Date.now() - 4 * 86_400_000);
async function guild(tag: string, leader: string, ...members: string[]): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${leader}::uuid, ${OLD})`);
  await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${leader}::uuid, ${id}::uuid, 'leader', ${OLD})`);
  for (const m of members) await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${m}::uuid, ${id}::uuid, 'member', ${OLD})`);
  return id;
}
const givePass = (userId: string) => db.execute(sql`insert into season_passes (season_id, user_id, created_at) values (${SID}, ${userId}::uuid, ${OLD})`);

/** XP of level 5 (a ranked PvP victim needs it) and an account older than 72 h. */
const XP_L5 = Array.from({ length: XP.PVP_VICTIM_MIN_LEVEL - 1 }, (_, i) => xpToNext(i + 1)).reduce((a, b) => a + b, 0);
async function rankable(): Promise<string> {
  const id = await makeUser(db);
  await db.execute(sql`update users set xp = ${XP_L5}, created_at = ${new Date(Date.now() - XP.PVP_VICTIM_MIN_AGE_MS - 3_600_000)} where id = ${id}::uuid`);
  return id;
}

const W_CYCLE = 640_200;
function shardReq(): ShardOpenRequest {
  const startsAt = W_CYCLE * WORLD.CYCLE_MS;
  return {
    matchId: randomUUID(),
    cycleId: W_CYCLE,
    shard: 0,
    roomId: "room-season",
    mode: "live",
    mapId: "steppe",
    matchSeed: 7,
    startsAt,
    entryClosesAt: startsAt + WORLD.CYCLE_MS - WORLD.ENTRY_CLOSE_MS,
    endsAt: startsAt + WORLD.CYCLE_MS,
    boss: null,
    nextBoss: null,
    serverId: "eu-1",
    instanceId: "inst-1",
  };
}

/** One raid of `userId` ending with `over` after `onMapMin` minutes on the map (free kit). `present`: users already in that shard. */
async function raid(userId: string, onMapMin: number, over: Partial<PlayerExitReport> = {}, present: readonly string[] = []) {
  const s = shardReq();
  await openShard(db, s);
  for (const p of present) {
    const pe = await enterRaid(db, { matchId: s.matchId, entryId: randomUUID(), userId: p, loadoutId: "", atMs: 60_000, targets: 30, bossAlive: true });
    assert.equal(pe.status, "accepted", pe.reason);
  }
  const e: EntryRequest = { matchId: s.matchId, entryId: randomUUID(), userId, loadoutId: "", atMs: 60_000, targets: 30, bossAlive: true };
  const r = await enterRaid(db, e);
  assert.equal(r.status, "accepted", r.reason);
  const report: PlayerExitReport = {
    matchId: s.matchId,
    userId,
    entryId: e.entryId,
    exit: "extract",
    enteredAtMs: e.atMs,
    atMs: e.atMs + onMapMin * 60_000,
    kills: 0,
    level: 1,
    extracted: [],
    lost: [],
    destroyed: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 },
    ...over,
  };
  const out = await applyExit(db, report);
  // The others in the shard died there (their entries end, so they can enter the next raid).
  for (const p of present) await db.execute(sql`update raid_entries set status = 'exited' where user_id = ${p}::uuid and match_id = ${s.matchId}::uuid`);
  return { report, out };
}

type Row = { user_id: string; guild_id: string; source: string; raw_points: number; points: number };
async function rows(userId?: string): Promise<Row[]> {
  const r = await db.execute<Row>(
    userId
      ? sql`select user_id, guild_id, source, raw_points, points from season_points where user_id = ${userId}::uuid order by id`
      : sql`select user_id, guild_id, source, raw_points, points from season_points order by id`,
  );
  return r.rows.map((x) => ({ ...x, user_id: String(x.user_id), guild_id: String(x.guild_id), raw_points: Number(x.raw_points), points: Number(x.points) }));
}
const bySource = (rs: Row[], src: string) => rs.filter((r) => r.source === src).reduce((a, r) => a + r.points, 0);

/** A direct awardSeasonPointsForExit input: a dead-on-entry session of `userId` in guild `guildId` (no points of its own). */
function direct(userId: string, guildId: string): ExitPointsInput {
  const now = new Date();
  return { userId, entryId: randomUUID(), matchId: randomUUID(), sessionGuildId: guildId, enteredAt: now, exit: "dead", onMapMs: 0, lootCr: 0, bossKills: 0, rankedKills: [], now };
}

// ---------------------------------------------------------------------------- pass

describe("season pass", () => {
  test("paid in SPOILS ($5, 50/50), granted once; a second purchase is refused", async () => {
    const u = await makeUser(db);
    const first = await startPassPurchase(db, u, { price: PRICE, samples: null });
    assert.ok(first.ok);
    if (!first.ok) return;
    assert.equal(first.intent.reason, "season_pass");
    assert.equal(first.intent.seasonId, SID);
    assert.equal(first.intent.usdCents, SEASON.PASS_USD_CENTS);
    assert.equal(first.intent.spoils, "500000");
    assert.deepEqual(first.intent.splits.map((s) => [s.kind, s.bps]), [["owner", 5000], ["pool", 5000]]);
    // Not verified before the payment; the same intent while it can be paid.
    assert.equal(await hasPass(db, u, SID), false);
    const again = await startPassPurchase(db, u, { price: PRICE, samples: null });
    assert.ok(again.ok && again.intent.id === first.intent.id);
    const paid = await payIntentWithIdos(db, u, PLAYER, first.intent.id, { pay: paidOk });
    assert.equal(paid.status, "granted");
    assert.equal(await hasPass(db, u, SID), true);
    // Replays grant nothing more.
    assert.equal((await payIntentWithIdos(db, u, PLAYER, first.intent.id, { pay: paidOk })).status, "granted");
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_passes where user_id = ${u}::uuid`);
    assert.equal(n.rows[0]!.n, 1);
    assert.deepEqual(await startPassPurchase(db, u, { price: PRICE, samples: null }), { ok: false, code: "has_pass" });
    // The pool got its half.
    const me = await seasonMe(db, u, Date.now());
    assert.equal(me.pass.has, true);
    assert.equal((await seasonPublic(db, null, Date.now())).pool.total, "250000");
  });

  test("a second paid pass intent (an old one paid late) is not granted twice: paid, already_has_pass", async () => {
    const u = await makeUser(db);
    assert.equal((await buyPass(u)).status, "granted");
    const late = await createIntent(db, { userId: u, reason: "season_pass", refId: `${SID}:${u}:late`, usdCents: 500, seasonId: SID }, { price: PRICE, samples: null });
    const r = await payIntentWithIdos(db, u, PLAYER, late.id, { pay: paidOk });
    assert.equal(r.status, "paid");
    assert.equal(r.intent.grantError, "already_has_pass");
  });

  test("an expired unpaid intent is replaced; no sale after the season", async () => {
    const u = await makeUser(db);
    const a = await startPassPurchase(db, u, { price: PRICE, samples: null });
    assert.ok(a.ok);
    const later = new Date(Date.now() + 16 * 60_000);
    const b = await startPassPurchase(db, u, { price: PRICE, samples: null, now: () => later });
    assert.ok(b.ok && a.ok && b.intent.id !== a.intent.id);
    if (a.ok) {
      const st = await db.execute<{ status: string }>(sql`select status from spoils_intents where id = ${a.intent.id}::uuid`);
      assert.equal(st.rows[0]!.status, "cancelled");
    }
    const over = { ...currentSeason(), endsAt: Date.now() - 1 };
    assert.deepEqual(await startPassPurchase(db, u, { price: PRICE, samples: null, season: over }), { ok: false, code: "season_over" });
  });

  test("verified marks: guild members, requests and invites, search counts, the public roster", async () => {
    const [lead, mate, asker, invitee] = [await makeUser(db, "Lead"), await makeUser(db, "Mate"), await makeUser(db, "Asker"), await makeUser(db, "Invitee")];
    const g = await guild("VER", lead, mate);
    await givePass(lead);
    await givePass(asker);
    await db.execute(sql`insert into guild_requests (guild_id, user_id) values (${g}::uuid, ${asker}::uuid)`);
    await db.execute(sql`insert into guild_invites (guild_id, to_id, from_id, expires_at) values (${g}::uuid, ${invitee}::uuid, ${lead}::uuid, ${new Date(Date.now() + 3_600_000)})`);
    const st = await getGuildState(db, lead, Date.now());
    assert.equal(st.verified, true);
    assert.deepEqual(
      st.guild!.members.map((m) => [m.nickname, m.verified]).sort(),
      [["Lead", true], ["Mate", false]],
    );
    assert.deepEqual(st.guild!.requests.map((r) => [r.nickname, r.verified]), [["Asker", true]]);
    assert.deepEqual(st.guild!.invited.map((r) => [r.nickname, r.verified]), [["Invitee", false]]);
    assert.equal((await getGuildState(db, mate, Date.now())).verified, false);
    assert.equal((await searchGuilds(db, "VER"))[0]!.verified, 1);
    const pub = await publicGuild(db, "VER");
    assert.equal(pub!.verified, 1);
    assert.deepEqual(pub!.roster.map((m) => [m.nickname, m.role, m.verified]), [["Lead", "leader", true], ["Mate", "member", false]]);
  });
});

// ---------------------------------------------------------------------------- points

describe("season points", () => {
  test("extract: flat + loot value (capped per raid), only when the extract qualifies; no guild → nothing", async () => {
    const a = await makeUser(db);
    const g = await guild("EXT", a);
    const { out } = await raid(a, 12, { extracted: [{ uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 }] });
    const haul = out.sold.reduce((s, l) => s + l.cr, 0);
    assert.ok(haul > 0);
    const want = SEASON.EXTRACT_POINTS + Math.min(SEASON.LOOT_MAX_POINTS, Math.floor(haul / SEASON.LOOT_CR_PER_POINT));
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.points, r.guild_id]), [["extract", want, g]]);
    // Too short on the map, or dead: no extract points.
    await raid(a, 3);
    await raid(a, 12, { exit: "dead" });
    assert.equal((await rows(a)).length, 1);
    // A player without a guild earns nothing.
    const solo = await makeUser(db);
    await raid(solo, 12, { extracted: [{ uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 }] });
    assert.equal((await rows(solo)).length, 0);
  });

  test("extract (GS P-2): junk the extractor did not find here (foundQty) adds no loot value; a partly found stack counts its found units", async () => {
    const a = await makeUser(db);
    const g = await guild("FND", a);
    const gpu = { uid: "", def: "junk_gpu", qty: 2, rarity: 3, dur: 0 };
    // Taken from a body / another raider's drop: sold as usual, but only the flat extract points.
    const { out } = await raid(a, 12, { extracted: [{ ...gpu, foundQty: 0 }] });
    assert.ok(out.sold.reduce((x, l) => x + l.cr, 0) > 0, "the junk still sells");
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.points, r.guild_id]), [["extract", SEASON.EXTRACT_POINTS, g]]);
    // One of two found: half the line's CR is loot value.
    const b = await makeUser(db);
    await guild("FNE", b);
    const { out: o2 } = await raid(b, 12, { extracted: [{ ...gpu, foundQty: 1 }] });
    const half = Math.floor(o2.sold.reduce((x, l) => x + l.cr, 0) / 2);
    const want = SEASON.EXTRACT_POINTS + Math.min(SEASON.LOOT_MAX_POINTS, Math.floor(half / SEASON.LOOT_CR_PER_POINT));
    assert.deepEqual((await rows(b)).map((r) => [r.source, r.points]), [["extract", want]]);
  });

  test("boss kills pay per boss on an extract (any time on the map); dying with the kill pays nothing; an exit replay pays nothing twice", async () => {
    const a = await makeUser(db);
    await guild("BOS", a);
    const { report } = await raid(a, 3, { stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 2 } });
    assert.equal(bySource(await rows(a), "boss"), 2 * SEASON.BOSS_POINTS);
    assert.equal((await applyExit(db, report)).status, "duplicate");
    assert.equal(bySource(await rows(a), "boss"), 2 * SEASON.BOSS_POINTS);
    // GS P-6: the killer died (or went MIA) after the kill — no boss row at all.
    for (const exit of ["dead", "mia"] as const) await raid(a, 12, { exit, stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 1 } });
    assert.equal((await rows(a)).filter((r) => r.source === "boss").length, 1);
  });

  test("PvP: ranked kills of another guild's players only (level, account age, pair rule), one per victim a day", async () => {
    const k = await makeUser(db);
    const mate = await rankable();
    await guild("KIL", k, mate);
    const [enemy, enemy2] = [await rankable(), await rankable()];
    const lowEnemy = await makeUser(db); // level 1, fresh: never ranked
    await guild("ENE", enemy, enemy2, lowEnemy);
    const loner = await rankable(); // ranked, but in no guild
    const inShard = [enemy, enemy2, mate, loner, lowEnemy];
    await raid(k, 3, { victims: [enemy, enemy, enemy, enemy2, mate, loner, lowEnemy] }, inShard);
    // enemy ×3 → 2 ranked (pair rule) but one counted death a day (GS P-7); enemy2 counts; mate (own
    // guild), loner (no guild), lowEnemy (not ranked) pay nothing. One row per counted kill.
    assert.deepEqual((await rows(k)).filter((r) => r.source === "pvp").map((r) => r.points), [SEASON.PVP_POINTS, SEASON.PVP_POINTS]);
    // The same day: both victims are spent.
    await raid(k, 3, { victims: [enemy2] }, [enemy2]);
    assert.equal(bySource(await rows(k), "pvp"), 2 * SEASON.PVP_POINTS);
  });

  test("+5 a UTC day for a verified member who played an 8-min raid; none without the pass", async () => {
    const [v, n] = [await makeUser(db), await makeUser(db)];
    const g = await guild("DAY", v, n);
    await givePass(v);
    await raid(v, 9, { exit: "dead" });
    await raid(v, 9, { exit: "dead" });
    await raid(n, 9, { exit: "dead" });
    assert.deepEqual((await rows(v)).map((r) => [r.source, r.points]), [["verified_daily", SEASON.VERIFIED_DAILY_POINTS]], "once a day");
    assert.equal((await rows(n)).length, 0);
    // Directly: the next UTC day pays again.
    const tomorrow = new Date(Date.now() + 86_400_000);
    await db.transaction((tx) =>
      awardSeasonPointsForExit(tx, { ...direct(v, g), exit: "dead", onMapMs: XP.MIN_ONMAP_MS, enteredAt: new Date(tomorrow.getTime() - XP.MIN_ONMAP_MS), now: tomorrow }),
    );
    assert.equal(bySource(await rows(v), "verified_daily"), 2 * SEASON.VERIFIED_DAILY_POINTS);
  });

  test("the week's knee (GS P-13, gaps 1 and 6): no hard cap, past K points count at the knee rate, members share it", async () => {
    const [a, b] = [await makeUser(db, "Ada"), await makeUser(db, "Bo")];
    const g = await guild("KNE", a, b);
    await givePass(a);
    const week = seasonWeek(Date.now());
    const K = SEASON.KNEE_K;
    // The week so far: b raided K − 10 points (the journal row and the week row agree).
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values (${SID}, ${g}::uuid, ${b}::uuid, 'extract', ${randomUUID()}, ${K - 10}, ${K - 10}, ${week}, now())`);
    await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points) values (${SID}, ${g}::uuid, ${week}, ${K - 10})`);
    const boss1 = { stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 1 } };
    await raid(a, 3, boss1);
    await raid(a, 9, { exit: "dead" });
    await raid(a, 3, boss1);
    // Every row is written whole: no row is cut by a cap any more.
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.raw_points, r.points]), [
      ["boss", SEASON.BOSS_POINTS, SEASON.BOSS_POINTS],
      ["verified_daily", 5, 5],
      ["boss", SEASON.BOSS_POINTS, SEASON.BOSS_POINTS],
    ]);
    const S = K - 10 + 2 * SEASON.BOSS_POINTS + 5;
    const w = await db.execute<{ points: number; bonus: number }>(sql`select points, bonus from season_guild_weeks where guild_id = ${g}::uuid and week = ${week}`);
    assert.deepEqual([Number(w.rows[0]!.points), Number(w.rows[0]!.bonus)], [S - 5, 5]);
    // The board counts the week through the knee: K in full, the rest at KNEE_RATE (the verified bonus too).
    const W = preseasonWeekScore(S);
    assert.equal(W, K + Math.floor((S - K) * SEASON.KNEE_RATE));
    assert.ok(W > K && W < S);
    const board = await seasonLeaderboard(db, currentSeason(), a);
    assert.deepEqual(board.rows.map((r) => [r.tag, r.points]), [["KNE", W]]);
    // Members share the counted week by their points (c × W / S, rounded down), whoever raided first.
    const st = await guildSeasonStanding(db, currentSeason(), g, a, Date.now());
    const share = (c: number) => Math.floor((c * W) / S);
    assert.equal(st.points, W);
    assert.deepEqual(st.members.map((m) => [m.nickname, m.points]), [["Bo", share(K - 10)], ["Ada", share(2 * SEASON.BOSS_POINTS + 5)]]);
    assert.ok(st.members.reduce((x, m) => x + m.points, 0) <= W);
    const me = await seasonMe(db, a, Date.now());
    assert.deepEqual(me.guild?.week && [me.guild.week.points, me.guild.week.bonus, me.guild.week.counted, me.guild.week.knee], [S - 5, 5, W, K]);
    assert.equal(me.myPoints, share(2 * SEASON.BOSS_POINTS + 5));
    assert.deepEqual([(await seasonPublic(db, null, Date.now())).rules.weekKnee, (await seasonPublic(db, null, Date.now())).rules.weekKneePct], [K, 30]);
    // A new week starts below the knee again: full value.
    const next = new Date(Date.parse(`${week}T00:00:00Z`) + 7 * 86_400_000 + 1_000);
    await db.transaction((tx) => awardSeasonPointsForExit(tx, { ...direct(a, g), exit: "extract", bossKills: 1, now: next }));
    assert.equal((await seasonLeaderboard(db, currentSeason(), null)).rows[0]!.points, W + SEASON.BOSS_POINTS);
  });

  test("the SQL knee and the shared one agree", async () => {
    const K = SEASON.KNEE_K;
    for (const s of [0, 1, K - 1, K, K + 1, K + 3, K + 4, K + 10, 2 * K, 5 * K + 7]) {
      const r = await db.execute<{ w: number }>(sql`select ${weekScoreSql(sql`${s}::int`)}::int as w`);
      assert.equal(Number(r.rows[0]!.w), preseasonWeekScore(s), `S = ${s}`);
    }
  });

  test("points go to the session's guild; leaving keeps the personal contribution; leaderboard", async () => {
    const [a, b, c] = [await makeUser(db, "Ann"), await makeUser(db, "Ben"), await makeUser(db, "Cid")];
    const g1 = await guild("ONE", a, b);
    const g2 = await guild("TWO", c);
    const boss = (n: number) => ({ stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: n } });
    await raid(a, 3, boss(1));
    await raid(b, 3, boss(2));
    await raid(c, 3, boss(1));
    // Ben leaves ONE and joins TWO between raids: his ONE points stay with ONE (and with him in ONE's list).
    await db.execute(sql`update guild_members set guild_id = ${g2}::uuid where user_id = ${b}::uuid`);
    await raid(b, 3, boss(1));
    const s1 = await guildSeasonStanding(db, currentSeason(), g1, a, Date.now());
    assert.equal(s1.points, 3 * SEASON.BOSS_POINTS);
    assert.deepEqual(s1.members.map((m) => [m.nickname, m.points, m.member]), [["Ben", 60, false], ["Ann", 30, true]]);
    const s2 = await guildSeasonStanding(db, currentSeason(), g2, b, Date.now());
    assert.deepEqual(s2.members.map((m) => [m.nickname, m.points, m.member, m.you]), [["Ben", 30, true, true], ["Cid", 30, true, false]]);
    const board = await seasonLeaderboard(db, currentSeason(), c);
    assert.deepEqual(board.rows.map((r) => [r.rank, r.tag, r.points]), [[1, "ONE", 90], [2, "TWO", 60]]);
    assert.deepEqual([board.mine?.tag, board.mine?.rank], ["TWO", 2]);
    const me = await seasonMe(db, b, Date.now());
    assert.deepEqual([me.guild?.tag, me.guild?.rank, me.myPoints, me.guild?.week.knee], ["TWO", 2, 30, SEASON.KNEE_K]);
    // A disbanded guild leaves the board; a guild with no points is only the caller's own row.
    await db.execute(sql`update guilds set disbanded_at = now() where id = ${g1}::uuid`);
    await guild("NEW", await makeUser(db));
    assert.deepEqual((await seasonLeaderboard(db, currentSeason(), null)).rows.map((r) => r.tag), ["TWO"]);
  });

  test("no points after the season's end", async () => {
    const a = await makeUser(db);
    const g = await guild("END", a);
    await givePass(a);
    // An exit that scores every source but PvP while the season runs: a qualifying extract with loot,
    // boss kills and a verified member's 8+ min raid. Only the season-end check can turn it into {}.
    const now = new Date();
    const exit: ExitPointsInput = {
      ...direct(a, g),
      enteredAt: new Date(now.getTime() - XP.MIN_ONMAP_MS),
      exit: "extract",
      onMapMs: XP.MIN_ONMAP_MS,
      lootCr: 10 * SEASON.LOOT_CR_PER_POINT,
      bossKills: 3,
      now,
    };
    const over = { ...currentSeason(), endsAt: now.getTime() - 1 };
    assert.deepEqual(await db.transaction((tx) => awardSeasonPointsForExit(tx, exit, over)), {});
    assert.equal((await rows(a)).length, 0);
    // The same exit before the end scores all three.
    const open = { ...currentSeason(), endsAt: now.getTime() + 1 };
    const got = await db.transaction((tx) => awardSeasonPointsForExit(tx, exit, open));
    assert.deepEqual(Object.keys(got).sort(), ["boss", "extract", "verified_daily"]);
    assert.ok(Object.values(got).every((n) => (n ?? 0) > 0), JSON.stringify(got));
  });

  test("account merge carries the pass and the season points", async () => {
    const p = await makeUser(db, "Prim");
    const s = await makeUser(db, "Seco");
    await db.execute(sql`update users set xp = 100 where id = ${p}::uuid`);
    await guild("MRG", s);
    assert.equal((await buyPass(s)).status, "granted");
    await raid(s, 3, { stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 1 } });
    await raid(s, 9, { exit: "dead" });
    await db.execute(sql`update users set xp = 1000000 where id = ${p}::uuid`); // the primary: more XP
    const r = await executeMerge(db, p, s);
    assert.equal(r.primaryId, p);
    assert.equal(await hasPass(db, p, SID), true);
    assert.equal(await hasPass(db, s, SID), false);
    assert.equal((await rows(s)).length, 0);
    assert.deepEqual((await rows(p)).map((x) => x.source).sort(), ["boss", "verified_daily"]);
    assert.equal((await seasonMe(db, p, Date.now())).myPoints, SEASON.BOSS_POINTS + SEASON.VERIFIED_DAILY_POINTS);
  });
});

