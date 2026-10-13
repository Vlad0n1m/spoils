/**
 * WP-1 preseason points fixes (docs/HEX_WORLD_PLAN.md §1, docs/GUILD_SEASON_RULES.md) against the
 * isolated test database (inventory/test-db.ts; needs migration 032 — `raid_entries.guild_id`):
 *   - P-1  the session's guild is the snapshot taken at raid entry (joined / left / disbanded mid-raid);
 *   - P-2  loot points only for uniques the game minted in this raid — gear handed over between
 *          guildmates (a loadout item) gives 0;
 *   - P-8  verified daily only for an 8-min raid, with the pass at entry, 24 h tenure, ≤ 20 a guild;
 *   - P-7  PvP: ≤ 10 counted kills a killer a day, one counted death a victim a day, the victim's
 *          session guild founded ≥ 72 h ago;
 *   - P-15 every board place is unique at equal points, with the tie step;
 *   - the retry-grants cron (retryGrants) grants a stuck season pass once.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/season/preseason.test.ts
 */
process.env.SPOILS_SEASON_ID = "tseason";
delete process.env.SPOILS_SEASON_END;
delete process.env.SPOILS_PRESEASON;
process.env.GAME_SERVER_HMAC_SECRET ??= "season-test-secret-0123456789abcdef";
process.env.SESSION_SECRET ??= "season-test-session-secret-0123456789";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  PRESEASON_NOTE,
  SEASON,
  SEASON_TIE_LABEL,
  WORLD,
  XP,
  seasonBoardCompare,
  xpToNext,
  type EntryRequest,
  type EntryResponse,
  type PlayerExitReport,
  type SettledItem,
  type ShardOpenRequest,
} from "@extract/shared";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { applyExit } from "../inventory/raids";
import { enterRaid, openShard } from "../inventory/world";
import { lockLoadout } from "../inventory/loadout";
import { fromRaidDur, itemRefValueCr } from "../economy/value";
import type { payLegs } from "../idos/store-pay";
import { payIntentWithIdos, retryGrants } from "../spoils-pay/ledger";
import { currentSeason, preseasonOn } from "./config";
import { startPassPurchase } from "./pass";
import { seasonLeaderboard } from "./points";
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
const DAY = 86_400_000;
const HOUR = 3_600_000;
const OLD = new Date(Date.now() - 4 * DAY);

/** A guild founded `foundedAt` (default 4 days ago) whose members joined then. */
async function guild(tag: string, members: readonly string[], foundedAt: Date = OLD): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${members[0] ?? null}::uuid, ${foundedAt})`);
  for (const [i, m] of members.entries()) {
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${m}::uuid, ${id}::uuid, ${i === 0 ? "leader" : "member"}, ${foundedAt})`);
  }
  return id;
}
const join = (userId: string, guildId: string, at: Date = new Date()) =>
  db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${userId}::uuid, ${guildId}::uuid, 'member', ${at})`);
const leave = (userId: string) => db.execute(sql`delete from guild_members where user_id = ${userId}::uuid`);
const givePass = (userId: string, at: Date = OLD) => db.execute(sql`insert into season_passes (season_id, user_id, created_at) values (${SID}, ${userId}::uuid, ${at})`);

/** Level 5 and an account older than 72 h: a ranked PvP victim. */
const XP_L5 = Array.from({ length: XP.PVP_VICTIM_MIN_LEVEL - 1 }, (_, i) => xpToNext(i + 1)).reduce((a, b) => a + b, 0);
async function rankable(): Promise<string> {
  const id = await makeUser(db);
  await db.execute(sql`update users set xp = ${XP_L5}, created_at = ${new Date(Date.now() - XP.PVP_VICTIM_MIN_AGE_MS - HOUR)} where id = ${id}::uuid`);
  return id;
}

let cycleSeq = 640_400;
async function shard(): Promise<string> {
  const cycleId = cycleSeq++;
  const startsAt = cycleId * WORLD.CYCLE_MS;
  const req: ShardOpenRequest = {
    matchId: randomUUID(),
    cycleId,
    shard: 0,
    roomId: "room-preseason",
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
  await openShard(db, req);
  return req.matchId;
}

async function enter(matchId: string, userId: string, loadoutId = ""): Promise<{ e: EntryRequest; r: EntryResponse }> {
  const e: EntryRequest = { matchId, entryId: randomUUID(), userId, loadoutId, atMs: 60_000, targets: 30, bossAlive: true };
  const r = await enterRaid(db, e);
  assert.equal(r.status, "accepted", r.reason);
  return { e, r };
}

function exitOf(e: EntryRequest, onMapMin: number, over: Partial<PlayerExitReport> = {}): PlayerExitReport {
  return {
    matchId: e.matchId,
    userId: e.userId,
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
}

/** Enter a fresh shard and leave it after `onMapMin` minutes. */
async function raid(userId: string, onMapMin: number, over: Partial<PlayerExitReport> = {}) {
  const { e } = await enter(await shard(), userId);
  return applyExit(db, exitOf(e, onMapMin, over));
}

type Row = { user_id: string; guild_id: string; source: string; ref_id: string; raw_points: number; points: number };
async function rows(userId: string): Promise<Row[]> {
  const r = await db.execute<Row>(sql`select user_id, guild_id, source, ref_id, raw_points, points from season_points where user_id = ${userId}::uuid order by id`);
  return r.rows.map((x) => ({ ...x, user_id: String(x.user_id), guild_id: String(x.guild_id), raw_points: Number(x.raw_points), points: Number(x.points) }));
}
const ofSource = async (userId: string, source: string) => (await rows(userId)).filter((r) => r.source === source);
const entryGuild = async (entryId: string) =>
  (await db.execute<{ guild_id: string | null }>(sql`select guild_id from raid_entries where entry_id = ${entryId}::uuid`)).rows[0]?.guild_id ?? null;

// ---------------------------------------------------------------------------- P-1

describe("P-1: the guild snapshot at raid entry", () => {
  test("the entry stores the guild; the exit scores for it while the player stays", async () => {
    const a = await makeUser(db);
    const g = await guild("SNP", [a]);
    const { e } = await enter(await shard(), a);
    assert.equal(await entryGuild(e.entryId), g);
    await applyExit(db, exitOf(e, 9));
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.guild_id, r.points]), [["extract", g, SEASON.EXTRACT_POINTS]]);
  });

  test("joined a guild mid-raid: nothing for the new guild (no guild at entry)", async () => {
    const [lead, a] = [await makeUser(db), await makeUser(db)];
    const g = await guild("JNR", [lead]);
    const { e } = await enter(await shard(), a);
    assert.equal(await entryGuild(e.entryId), null);
    await join(a, g);
    await applyExit(db, exitOf(e, 9));
    assert.equal((await rows(a)).length, 0);
    // The next raid, entered as a member, scores.
    await raid(a, 9);
    assert.deepEqual((await rows(a)).map((r) => r.guild_id), [g]);
  });

  test("left mid-raid (and joined another), or the guild was disbanded: nothing for either guild", async () => {
    const [a, b, c] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    const g1 = await guild("LFT", [a, b]);
    const g2 = await guild("NXT", [c]);
    const m = await shard();
    const ea = (await enter(m, a)).e;
    const eb = (await enter(m, b)).e;
    await leave(a);
    await join(a, g2);
    await db.execute(sql`update guilds set disbanded_at = now() where id = ${g1}::uuid`);
    await applyExit(db, exitOf(ea, 9, { stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 1 } }));
    await applyExit(db, exitOf(eb, 9));
    assert.equal((await rows(a)).length, 0);
    assert.equal((await rows(b)).length, 0);
  });
});

// ---------------------------------------------------------------------------- P-2

describe("P-2: loot points only for raid-found uniques", () => {
  test("a guildmate's loadout gear extracted by another member gives 0 loot points; a minted find counts", async () => {
    const [a, b] = [await makeUser(db), await makeUser(db)];
    await guild("GER", [a, b]);
    const rifle = await makeItem(db, { def: "rifle", rarity: 2, ownerId: b });
    const lock = await lockLoadout(db, b, [{ key: "w1", itemId: rifle, def: "rifle", qty: 1 }]);
    assert.ok(lock.ok, JSON.stringify(lock));
    const m = await shard();
    const eb = await enter(m, b, lock.ok ? lock.loadoutId : "");
    const gun = eb.r.snapshot!.entries.find((x) => x.uid === rifle)!;
    const ea = (await enter(m, a)).e;
    // B hands the rifle over in the raid; A extracts it (it moves to A's stash, as before).
    const handed: SettledItem = { uid: rifle, def: "rifle", qty: 1, rarity: 2, dur: gun.dur };
    await applyExit(db, exitOf(ea, 9, { extracted: [handed] }));
    const own = await db.execute<{ owner_id: string; state: string }>(sql`select owner_id, state from items where id = ${rifle}::uuid`);
    assert.deepEqual([String(own.rows[0]!.owner_id), own.rows[0]!.state], [a, "in_stash"]);
    assert.deepEqual((await ofSource(a, "extract")).map((r) => r.points), [SEASON.EXTRACT_POINTS], "no loot points for handed-over gear");

    // A rifle the game minted in this raid (alpha find) is raid-found: its reference value counts.
    const minted = randomUUID();
    const find: SettledItem = { uid: minted, def: "rifle", qty: 1, rarity: 2, dur: gun.dur };
    const value = itemRefValueCr({ def: "rifle", rarity: 2, dur: fromRaidDur("rifle", gun.dur) });
    const want = SEASON.EXTRACT_POINTS + Math.min(SEASON.LOOT_MAX_POINTS, Math.floor(value / SEASON.LOOT_CR_PER_POINT));
    assert.ok(want > SEASON.EXTRACT_POINTS, "the test rifle is worth loot points");
    await raid(a, 9, { extracted: [find], alphaFound: [minted] });
    assert.deepEqual((await ofSource(a, "extract")).map((r) => r.points), [SEASON.EXTRACT_POINTS, want]);
    // A's own stash rifle (now in A's loadout) extracted again: 0 loot points.
    const relock = await lockLoadout(db, a, [{ key: "w1", itemId: rifle, def: "rifle", qty: 1 }]);
    assert.ok(relock.ok);
    const er = await enter(await shard(), a, relock.ok ? relock.loadoutId : "");
    const g2 = er.r.snapshot!.entries.find((x) => x.uid === rifle)!;
    await applyExit(db, exitOf(er.e, 9, { extracted: [{ uid: rifle, def: "rifle", qty: 1, rarity: 2, dur: g2.dur }] }));
    assert.equal((await ofSource(a, "extract")).at(-1)!.points, SEASON.EXTRACT_POINTS);
  });
});

// ---------------------------------------------------------------------------- P-8

describe("P-8: verified daily", () => {
  test("only for a raid of 8+ min (any outcome)", async () => {
    const [short, ok] = [await makeUser(db), await makeUser(db)];
    await guild("VDS", [short, ok]);
    await givePass(short);
    await givePass(ok);
    await raid(short, 7.9, { exit: "dead" });
    await raid(short, 3);
    assert.equal((await ofSource(short, "verified_daily")).length, 0, "a short raid gives no verified bonus");
    await raid(ok, XP.MIN_ONMAP_MS / 60_000, { exit: "dead" });
    assert.deepEqual((await ofSource(ok, "verified_daily")).map((r) => r.points), [SEASON.VERIFIED_DAILY_POINTS]);
  });

  test("the pass must be held at entry; 24 h in the guild at entry", async () => {
    const [lead, late, fresh, vet] = [await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db)];
    const g = await guild("VDT", [lead, late]);
    // Bought mid-raid.
    const { e } = await enter(await shard(), late);
    await givePass(late, new Date(Date.now() + 60_000));
    await applyExit(db, exitOf(e, 9));
    assert.equal((await ofSource(late, "verified_daily")).length, 0);
    // Joined 23 h ago / 25 h ago.
    await join(fresh, g, new Date(Date.now() - 23 * HOUR));
    await join(vet, g, new Date(Date.now() - 25 * HOUR));
    await givePass(fresh);
    await givePass(vet);
    await raid(fresh, 9);
    await raid(vet, 9);
    assert.equal((await ofSource(fresh, "verified_daily")).length, 0);
    assert.equal((await ofSource(vet, "verified_daily")).length, 1);
  });

  test("at most 20 verified bonuses a guild a day", async () => {
    const v = await makeUser(db);
    const g = await guild("VDM", [v]);
    await givePass(v);
    for (let i = 0; i < SEASON.VERIFIED_DAILY_MAX; i++) {
      const u = await makeUser(db);
      await db.execute(sql`
        insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
        values (${SID}, ${g}::uuid, ${u}::uuid, 'verified_daily', ${`fill:${i}`}, 5, 5, current_date, now())`);
    }
    await raid(v, 9);
    assert.equal((await ofSource(v, "verified_daily")).length, 0);
  });
});

// ---------------------------------------------------------------------------- P-7

describe("P-7: PvP day limits and the victim's guild", () => {
  /** `victims` (each entered into the killer's shard) killed in one exit of `killer`; they die there. */
  async function kills(killer: string, victims: readonly string[]) {
    const m = await shard();
    for (const v of victims) await enter(m, v);
    const { e } = await enter(m, killer);
    await applyExit(db, exitOf(e, 3, { exit: "dead", victims: [...victims] }));
    await db.execute(sql`update raid_entries set status = 'exited' where match_id = ${m}::uuid`);
  }

  test("≤ 10 counted kills a killer a day; one counted death a victim a day, from any killer", async () => {
    const [k, k2] = [await makeUser(db), await makeUser(db)];
    await guild("KGA", [k]);
    await guild("KGB", [k2]);
    const vs = [];
    for (let i = 0; i < SEASON.PVP_KILLER_DAILY_MAX + 2; i++) vs.push(await rankable());
    await guild("VGA", vs);
    await kills(k, vs);
    const counted = await ofSource(k, "pvp");
    assert.equal(counted.length, SEASON.PVP_KILLER_DAILY_MAX, "killer_daily");
    assert.ok(counted.every((r) => r.points === SEASON.PVP_POINTS && r.ref_id.startsWith("kill:")));
    // Another killer the same day: vs[0] already counted today; vs[11] did not (the first killer was capped).
    await kills(k2, [vs[0]!, vs.at(-1)!]);
    assert.equal((await ofSource(k2, "pvp")).length, 1, "victim_daily");
    // The first killer stays capped today.
    const fresh = await rankable();
    await guild("VGB", [fresh]);
    await kills(k, [fresh]);
    assert.equal((await ofSource(k, "pvp")).length, SEASON.PVP_KILLER_DAILY_MAX);
  });

  test("the victim's session guild: another guild founded ≥ 72 h ago; the snapshot, not the live guild", async () => {
    const [k, mate] = [await makeUser(db), await rankable()];
    await guild("OWN", [k, mate]);
    const young = await rankable();
    await guild("YNG", [young], new Date(Date.now() - SEASON.PVP_VICTIM_GUILD_MIN_AGE_MS + HOUR));
    const [joiner, leaver] = [await rankable(), await rankable()];
    const vg = await guild("VIC", [leaver]);
    // joiner enters without a guild and joins mid-raid; leaver enters in VIC and leaves mid-raid.
    const m = await shard();
    for (const v of [mate, young, joiner, leaver]) await enter(m, v);
    await join(joiner, vg);
    await leave(leaver);
    const { e } = await enter(m, k);
    await applyExit(db, exitOf(e, 3, { exit: "dead", victims: [mate, young, joiner, leaver] }));
    const pvp = await ofSource(k, "pvp");
    assert.equal(pvp.length, 1, "only the leaver (VIC at entry) counts");
    const kill = await db.execute<{ victim_id: string }>(sql`select victim_id from pvp_kills where 'kill:' || id::text = ${pvp[0]!.ref_id}`);
    assert.equal(String(kill.rows[0]!.victim_id), leaver);
  });
});

// ---------------------------------------------------------------------------- P-15

describe("P-15: unique places", () => {
  test("equal points: founding date, then guild id; every rank once; the tie step is named", async () => {
    const users = [await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db)];
    const sameDay = new Date(Date.now() - 2 * DAY);
    const top = await guild("TOP", [users[0]!]);
    const older = await guild("OLD", [users[1]!], new Date(Date.now() - 3 * DAY));
    const twinA = await guild("TWA", [users[2]!], sameDay);
    const twinB = await guild("TWB", [users[3]!], sameDay);
    const week = new Date().toISOString().slice(0, 10);
    for (const [g, p] of [[top, 100], [older, 50], [twinA, 50], [twinB, 50]] as const) {
      await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points) values (${SID}, ${g}::uuid, ${week}, ${p})`);
    }
    const board = await seasonLeaderboard(db, SID, users[3]!);
    assert.deepEqual(board.rows.map((r) => r.rank), [1, 2, 3, 4]);
    const twins = [twinA, twinB].sort();
    const tagOf = new Map([[top, "TOP"], [older, "OLD"], [twinA, "TWA"], [twinB, "TWB"]]);
    assert.deepEqual(board.rows.map((r) => r.tag), ["TOP", "OLD", tagOf.get(twins[0]!), tagOf.get(twins[1]!)]);
    assert.deepEqual(board.rows.map((r) => r.tie), [null, "founded", "id", "id"]);
    assert.equal(board.mine?.rank, board.rows.find((r) => r.tag === "TWB")!.rank);
    // The SQL order is the shared comparator's.
    const keys = [
      { points: 100, foundedAt: OLD.getTime(), guildId: top, tag: "TOP" },
      { points: 50, foundedAt: Date.now() - 3 * DAY, guildId: older, tag: "OLD" },
      { points: 50, foundedAt: sameDay.getTime(), guildId: twinA, tag: "TWA" },
      { points: 50, foundedAt: sameDay.getTime(), guildId: twinB, tag: "TWB" },
    ].reverse();
    assert.deepEqual(keys.sort(seasonBoardCompare).map((k) => k.tag), board.rows.map((r) => r.tag));
    assert.match(SEASON_TIE_LABEL.id, /^Tied on points/);
  });
});

// ---------------------------------------------------------------------------- banner, cron

describe("preseason banner and the retry-grants cron", () => {
  test("the season DTOs carry the preseason flag (SPOILS_PRESEASON, on by default)", async () => {
    assert.equal(preseasonOn({}), true);
    assert.equal(preseasonOn({ SPOILS_PRESEASON: "1" }), true);
    assert.equal(preseasonOn({ SPOILS_PRESEASON: "0" }), false);
    assert.equal(preseasonOn({ SPOILS_PRESEASON: " OFF " }), false);
    assert.equal(currentSeason().preseason, true);
    const pub = await seasonPublic(db, null, Date.now());
    assert.equal(pub.season.preseason, true);
    const u = await makeUser(db);
    assert.equal((await seasonMe(db, u, Date.now())).season.preseason, true);
    assert.equal((await seasonPublic(db, null, Date.now(), { ...currentSeason(), preseason: false })).season.preseason, false);
    assert.match(PRESEASON_NOTE, /^Preseason — points reset when the hex world launches/);
  });

  test("retryGrants grants a paid-but-stuck season pass exactly once; reruns change nothing", async () => {
    const u = await makeUser(db);
    const price = async () => ({ usd: 0.00001, at: Date.now() });
    const paid = (async (_p, _orderId, legs) => {
      const total = legs.reduce((a, l) => a + l.spoils, 0);
      return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
    }) as typeof payLegs;
    const r = await startPassPurchase(db, u, { price });
    assert.ok(r.ok);
    if (!r.ok) return;
    const failing = { season_pass: async () => { throw new Error("deploy in progress"); } };
    const first = await payIntentWithIdos(db, u, { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) }, r.intent.id, { pay: paid, handlers: failing });
    assert.equal(first.status, "paid");
    assert.equal(await hasPass(db, u, SID), false);
    // The cron run (default handlers) grants it; the next runs find nothing.
    assert.equal(await retryGrants(db), 1);
    assert.equal(await retryGrants(db), 0);
    assert.equal(await retryGrants(db), 0);
    assert.equal(await hasPass(db, u, SID), true);
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_passes where user_id = ${u}::uuid`);
    assert.equal(n.rows[0]!.n, 1);
    const st = await db.execute<{ status: string }>(sql`select status from spoils_intents where id = ${r.intent.id}::uuid`);
    assert.equal(st.rows[0]!.status, "granted");
  });

  test("retryGrants tries the least recently tried first: a permanently failing intent does not starve others", async () => {
    const u = await makeUser(db);
    const price = async () => ({ usd: 0.00001, at: Date.now() });
    const paid = (async (_p, _orderId, legs) => {
      const total = legs.reduce((a, l) => a + l.spoils, 0);
      return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
    }) as typeof payLegs;
    const player = { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) };
    const failing = { season_pass: async () => { throw new Error("down"); } };
    const pay = async (userId: string) => {
      const r = await startPassPurchase(db, userId, { price });
      assert.ok(r.ok);
      if (r.ok) await payIntentWithIdos(db, userId, player, r.intent.id, { pay: paid, handlers: failing });
    };
    const [x, y] = [await makeUser(db), u];
    await pay(x);
    await pay(y);
    // One slot a run, the handler still failing: each run tries the other intent.
    const seen: string[] = [];
    const spy = { season_pass: async (_tx: unknown, it: { userId: string }) => { seen.push(it.userId); throw new Error("still down"); } };
    await retryGrants(db, { handlers: spy }, 1);
    await retryGrants(db, { handlers: spy }, 1);
    assert.deepEqual(new Set(seen), new Set([x, y]));
  });
});
