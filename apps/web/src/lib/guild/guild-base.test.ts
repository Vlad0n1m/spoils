/**
 * WP-12 against the package's test database (docs/HEX_WORLD_PLAN.md WP-12; GUILD_SEASON_RULES.md §4–§5):
 * the base (gates replaced by economy_params.released_resources, a double upgrade upgrades once, the oil
 * reserve), the ration (every condition, L1 included, fuel and sleep, once a day, bound stacks), the shared
 * storage (tenure, bound items and rations refused, slots, the members' daily take, clean = false), the
 * membership history and scoreHolders before and after T−21 (leave, kick, a join elsewhere), a big kick
 * after 24 h with the officers' veto, a disband after 72 h and its lock, the recruit seats and their term,
 * the M-7 tag hold, the merge's guild exit, the guild_base invariant; the officer cap on promotion and on a
 * leader's hand-over, the top-10 delay after T−21 (kick, transfer, transfer-cancel), the M-6 lock by a top-10
 * place, a kick after the lock and a join elsewhere, the last member of a guild with season points, delayed
 * actions re-checked after role changes and run at their own time, the Join list after the first extraction,
 * the base level on the public page.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_12_guild_base \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/guild/guild-base.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "guild-base-test-secret-0123456789abcdef";
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.SESSION_SECRET ??= "guild-base-test-session-secret-0123456789";

import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { BASE, GUILD, SEASON_RULES, baseLevel, lastMemberLabel, leaveGuildLabel, rationKit } from "@extract/shared";
import { MergeRefused, executeMerge, previewMerge } from "../account/merge";
import { checkInvariants } from "../admin/invariants";
import { guildBaseCheck } from "../admin/invariants/guild-base";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import type { SeasonInfo } from "../season/config";
import { baseParams, getBasePoll, getBaseState, upgradeBase } from "./base";
import { countQueries } from "../test/count-queries";
import { foundGuild, getGuildState, guildAction, joinListFor, publicGuild, searchGuilds, type GuildAction, type GuildActionInput } from "./guild";
import { guildSpans, nonHolderPairs, prizeHoldersOf, scoreHoldersOf } from "./holders";
import { exitForAccountDeletion, holdTag, officerCapSweep, recruitTermSweep, runDuePending, topPlacesSweep } from "./members";
import { startGuildCreate } from "./create-pay";
import { guildSeasonStanding, seasonLeaderboard } from "../season/points";
import { claimRation } from "./ration";
import { depositToStorage, withdrawFromStorage } from "./storage";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));

const H = 3_600_000;
const DAY = 24 * H;
/** Season 1 runs 100 days to END; the roster lock is END − 21 days. */
const END = Date.UTC(2027, 0, 22);
const START = END - SEASON_RULES.LENGTH_DAYS * DAY;
const LOCK = END - SEASON_RULES.ROSTER_LOCK_DAYS * DAY;
const NOW = START + 40 * DAY + 12 * H;
// The env season's calendar (Monday weeks: the rows below use week 2026-11-23), its end and T−21 (lib/season/config.ts envSeason).
const SEASON: SeasonInfo = {
  id: "s1", pointsId: "s1", name: "Season 1", startsAt: null, endsAt: END, preseason: false,
  rosterLockAt: END - SEASON_RULES.ROSTER_LOCK_DAYS * DAY, status: "live", rulesVersion: "", rulesSha256: null,
};

const ENV = { end: process.env.SPOILS_SEASON_END, pre: process.env.SPOILS_PRESEASON, id: process.env.SPOILS_SEASON_ID };
beforeEach(async () => {
  // The guild actions read the season from the env (lib/season/config.ts): Season 1 with an end date.
  process.env.SPOILS_SEASON_END = new Date(END).toISOString();
  process.env.SPOILS_PRESEASON = "0";
  process.env.SPOILS_SEASON_ID = "s1";
  await resetDb(db);
  await db.execute(sql`truncate table guilds, season_points, season_guild_weeks restart identity cascade`);
});
afterEach(() => {
  for (const [k, v] of [["SPOILS_SEASON_END", ENV.end], ["SPOILS_PRESEASON", ENV.pre], ["SPOILS_SEASON_ID", ENV.id]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

interface U {
  id: string;
  nick: string;
}
async function user(o: { level?: number; ageMs?: number } = {}): Promise<U> {
  const nick = `u${randomUUID().slice(0, 8)}`;
  const id = (await makeUser(db, nick)).toLowerCase();
  await db.execute(sql`update users set level = ${o.level ?? 12}, created_at = ${new Date(NOW - (o.ageMs ?? 30 * DAY))} where id = ${id}::uuid`);
  return { id, nick };
}
const act = (u: U, action: GuildAction, input: GuildActionInput = {}, now = NOW) => guildAction(db, u.id, action, input, now);

/** Tags unique within the file (a prefix and a base-36 counter): three random hex digits collided now and then
 * (4 096 tags, a dozen guilds per test) and failed a founding with tag_taken. */
let tagSeq = 0;
const nextTag = (prefix: string): string => `${prefix}${(tagSeq++).toString(36).toUpperCase().padStart(3, "0")}`;

/** A guild founded `at` by `leader` (open to join), members joined at `at` too. */
async function guild(leader: U, members: U[] = [], at = NOW - 30 * DAY, tag = nextTag("G")): Promise<{ id: string; tag: string }> {
  const g = await db.transaction((tx) => foundGuild(tx, leader.id, `Crew ${tag}`, tag, at));
  assert.ok((await act(leader, "settings", { joinMode: "open" }, at)).ok);
  for (const m of members) assert.ok((await act(m, "join", { tag }, at)).ok);
  return { id: g.id.toLowerCase(), tag };
}
const store = (guildId: string, bp: Partial<Record<string, number>>) =>
  Promise.all(Object.entries(bp).map(([r, v]) => db.execute(sql`
    insert into guild_base_store (guild_id, resource, bp) values (${guildId}::uuid, ${r}, ${v})
    on conflict (guild_id, resource) do update set bp = excluded.bp`)));
const storeOf = async (guildId: string) => {
  const r = await db.execute<{ resource: string; bp: string }>(sql`select resource, bp from guild_base_store where guild_id = ${guildId}::uuid`);
  return Object.fromEntries(r.rows.map((x) => [x.resource, Number(x.bp)]));
};
const points = (guildId: string, u: U, pts: number) =>
  db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
    values ('s1', ${guildId}::uuid, ${u.id}::uuid, 'extract', ${randomUUID()}, ${pts}, ${pts}, '2026-11-23', ${new Date(NOW - DAY)})`);
/**
 * The guild on the live board (the v1 board reads the journal, WP-11): `pts` this season by its leader (a row of
 * another member would make them a big contributor, M-5, depending on the random user ids).
 */
const onBoard = (guildId: string, pts: number) =>
  db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
    select 's1', ${guildId}::uuid, m.user_id, 'extract', ${randomUUID()}, ${pts}, ${pts}, '2026-11-23', ${new Date(NOW - DAY)}
    from guild_members m where m.guild_id = ${guildId}::uuid and m.role = 'leader'`);
/** Points of each of the ten stronger guilds (below the week's knee: the board ranks them by these). */
const STRONG = 5_000;
/**
 * Ten guilds with STRONG points each: the v1 board ranks every guild with points (WP-11), so a test guild with
 * fewer is off the top 10 — as a guild with points was off the v0 board without a week cache row.
 */
async function strongerTen(): Promise<void> {
  for (let i = 0; i < SEASON_RULES.TOP_PLACES; i++) await onBoard((await guild(await user())).id, STRONG);
}
const roleOf = async (u: U) => (await db.execute<{ role: string }>(sql`select role from guild_members where user_id = ${u.id}::uuid`)).rows[0]?.role ?? null;
const pendingRows = async (guildId: string) =>
  (await db.execute<{ kind: string; status: string }>(sql`select kind, status from guild_pending_actions where guild_id = ${guildId}::uuid order by id`)).rows.map((x) => [x.kind, x.status]);
const session = (u: U, at = NOW - H, onMapMs = BASE.RATION.SESSION_MIN_MS) =>
  db.execute(sql`insert into raid_exits (match_id, user_id, exit, report, on_map_ms, at)
    values (${randomUUID()}::uuid, ${u.id}::uuid, 'extract', '{}'::jsonb, ${onMapMs}, ${new Date(at)})`);
const stack = async (u: U, def: string) => {
  const r = await db.execute<{ qty: number }>(sql`select qty from stash_stacks where user_id = ${u.id}::uuid and def_id = ${def}`);
  return Number(r.rows[0]?.qty ?? 0);
};

describe("base: gates, upgrade (B-1, B-3)", () => {
  test("the gate reads released_resources: before electronics is live, L4 takes any 600 BP; a double upgrade upgrades once", async () => {
    const a = await user();
    const o = await user();
    const g = await guild(a, [o]);
    assert.ok((await act(a, "promote", { nickname: o.nick })).ok);
    await db.execute(sql`update guild_bases set level = 3 where guild_id = ${g.id}::uuid`);
    // Day 41: phase 2 (electronics) came out on day 15, so it is live; hold it back by the param instead.
    await db.execute(sql`insert into economy_params (key, value) values ('released_resources', ${JSON.stringify({ oil: new Date(START).toISOString(), water: new Date(START).toISOString() })}::jsonb)
      on conflict (key) do update set value = excluded.value`);
    assert.deepEqual(Object.keys((await baseParams(db, SEASON)).released).sort(), ["oil", "water"]);
    await store(g.id, { oil: 400, water: 2_700 });
    const st = (await getBaseState(db, o.id, NOW, SEASON))!;
    assert.equal(st.levelLabel, "Lv 3 · Outpost");
    assert.deepEqual(st.next!.gates.map((x) => [x.label, x.ok, x.replaced]), [["Electronics not released — any 600 BP", true, true]]);
    assert.equal(st.next!.canUpgrade, true);
    // Two officers click at once: one upgrade, the other sees the level changed.
    const [r1, r2] = await Promise.all([upgradeBase(db, a.id, 4, NOW, SEASON), upgradeBase(db, o.id, 4, NOW, SEASON)]);
    assert.deepEqual([r1.ok, r2.ok].sort(), [false, true]);
    const bad = r1.ok ? r2 : r1;
    assert.equal(!bad.ok && bad.code, "level_changed");
    const left = await storeOf(g.id);
    assert.equal(left.oil! + left.water!, 400 + 2_700 - baseLevel(4).stepBp, "the step's BP left the store once");
    assert.ok(left.oil! >= 2 * baseLevel(4).oilPerRationBp * BASE.UPGRADE_KEEP_OIL_DAYS, "7 days of ration oil kept");
    const log = (await getBaseState(db, a.id, NOW, SEASON))!.log;
    assert.match(log[0]!.text, /Upgraded the base to Lv 4 · Depot/);
    // A member cannot upgrade; the next step's gate is live electronics ≥ … once released long enough.
    const m = await user();
    assert.ok((await act(m, "join", { tag: g.tag })).ok);
    assert.deepEqual(await upgradeBase(db, m.id, 5, NOW, SEASON), { ok: false, code: "not_officer" });
  });

  test("the oil reserve: an upgrade that would burn the last week of rations is refused, nothing spent", async () => {
    const a = await user();
    const g = await guild(a);
    await db.execute(sql`update guild_bases set level = 1 where guild_id = ${g.id}::uuid`);
    await store(g.id, { water: 1_499, oil: 1 });
    const r = await upgradeBase(db, a.id, 2, NOW, SEASON);
    assert.deepEqual(r, { ok: false, code: "oil_reserve" });
    assert.deepEqual(await storeOf(g.id), { water: 1_499, oil: 1 });
  });
});

describe("ration and fuel (B-4, B-5)", () => {
  test("from L1: every condition in turn, then the claim burns oil once a day and lands as bound ration stacks", async () => {
    const a = await user();
    const g = await guild(a, [], NOW - 2 * DAY);
    const deny = async () => (await getBaseState(db, a.id, NOW, SEASON))!.ration.deny;
    assert.equal((await getBaseState(db, a.id, NOW, SEASON))!.level, 1);
    assert.equal(await deny(), BASE.RATION.ASLEEP_LABEL, "no oil: the base sleeps");
    assert.deepEqual(await claimRation(db, a.id, "light", NOW), { ok: false, code: "ration_asleep" });
    await store(g.id, { oil: 10.25 });
    assert.equal((await getBaseState(db, a.id, NOW, SEASON))!.power.label, "Powered · 41 rations of oil");
    assert.match((await deny())!, /Play a raid of 8 min first/);
    await session(a, NOW - 25 * H);
    assert.match((await deny())!, /Play a raid/, "a session older than 24 h does not count");
    await session(a, NOW - H, BASE.RATION.SESSION_MIN_MS - 1);
    assert.match((await deny())!, /Play a raid/, "a short session does not count");
    await session(a, NOW - H);
    assert.equal(await deny(), null);
    await db.execute(sql`update users set level = ${BASE.RATION.MIN_LEVEL - 1} where id = ${a.id}::uuid`);
    assert.deepEqual(await claimRation(db, a.id, "light", NOW), { ok: false, code: "ration_level" });
    await db.execute(sql`update users set level = ${BASE.RATION.MIN_LEVEL}, created_at = ${new Date(NOW - BASE.RATION.ACCOUNT_AGE_MS + H)} where id = ${a.id}::uuid`);
    assert.deepEqual(await claimRation(db, a.id, "light", NOW), { ok: false, code: "ration_account_age" });
    await db.execute(sql`update users set created_at = ${new Date(NOW - 30 * DAY)} where id = ${a.id}::uuid`);
    assert.deepEqual(await claimRation(db, a.id, "rockets", NOW), { ok: false, code: "bad_kit" });
    const [c1, c2] = await Promise.all([claimRation(db, a.id, "shell", NOW), claimRation(db, a.id, "shell", NOW)]);
    assert.deepEqual([c1.ok, c2.ok].sort(), [false, true], "a double click claims once");
    for (const k of rationKit("shell")) assert.equal(await stack(a, k.def), k.qty);
    assert.equal(await stack(a, "ammo_shell"), 0, "never the bought stack");
    assert.equal((await storeOf(g.id)).oil, 10.25 - baseLevel(1).oilPerRationBp);
    assert.deepEqual(await claimRation(db, a.id, "light", NOW + H), { ok: false, code: "ration_claimed" });
    // The next UTC day it comes again.
    await session(a, NOW + DAY - H);
    assert.ok((await claimRation(db, a.id, "light", NOW + DAY)).ok);
  });

  test("tenure ≥ 24 h in the guild (a kick and a return do not reset it)", async () => {
    const a = await user();
    const b = await user();
    const g = await guild(a, [], NOW - 10 * DAY);
    await store(g.id, { oil: 5 });
    assert.ok((await act(b, "join", { tag: g.tag }, NOW - 13 * H)).ok);
    await session(b, NOW - 12 * H - 1);
    assert.deepEqual(await claimRation(db, b.id, "light", NOW - 12 * H), { ok: false, code: "ration_tenure" });
    assert.ok((await act(a, "kick", { nickname: b.nick }, NOW - 12 * H)).ok);
    // Back after the 12 h pause (GUILD.LEAVE_COOLDOWN_MS): the hour before the kick still counts.
    assert.equal(GUILD.LEAVE_COOLDOWN_MS, 12 * H);
    assert.ok((await act(b, "join", { tag: g.tag }, NOW)).ok);
    await session(b, NOW + H);
    assert.deepEqual(await claimRation(db, b.id, "light", NOW + 22 * H), { ok: false, code: "ration_tenure" }, "1 h + 22 h");
    assert.ok((await claimRation(db, b.id, "light", NOW + 23 * H)).ok, "1 h + 23 h = 24 h");
  });
});

describe("shared storage (B-6)", () => {
  test("tenure, bound items and rations refused, slots by level, members ≤ 3 a day, clean = false, the journal", async () => {
    const a = await user();
    const m = await user();
    const g = await guild(a, [m], NOW - 3 * DAY);
    const rifle = (await makeItem(db, { def: "rifle", ownerId: m.id })).toLowerCase();
    const bound = await makeItem(db, { def: "smg", ownerId: m.id, bound: true });
    await db.execute(sql`insert into stash_stacks (user_id, def_id, qty) values (${m.id}::uuid, 'ammo_light', 500), (${m.id}::uuid, 'ration_ammo_light', 60)`);
    const fresh = await user();
    assert.ok((await act(fresh, "join", { tag: g.tag })).ok);
    const freshItem = await makeItem(db, { def: "pistol", ownerId: fresh.id });
    assert.deepEqual(await depositToStorage(db, fresh.id, { itemId: freshItem }, NOW), { ok: false, code: "storage_tenure" });
    assert.deepEqual(await depositToStorage(db, m.id, { itemId: bound }, NOW), { ok: false, code: "storage_bound" });
    assert.deepEqual(await depositToStorage(db, m.id, { def: "ration_ammo_light", qty: 60 }, NOW), { ok: false, code: "storage_bound" });
    assert.ok((await depositToStorage(db, m.id, { itemId: rifle }, NOW)).ok);
    const it = await db.execute<{ state: string; owner_id: string | null; clean: boolean }>(sql`select state, owner_id, clean from items where id = ${rifle}::uuid`);
    assert.deepEqual(it.rows[0], { state: "guild_store", owner_id: null, clean: false });
    // L1: 20 slots — the rifle + 19 slots of light ammo (60 a slot) fit, one more round does not.
    const per = 60;
    assert.ok((await depositToStorage(db, m.id, { def: "ammo_light", qty: 19 * per }, NOW)).ok === false, "only 500 in the stash");
    assert.ok((await depositToStorage(db, m.id, { def: "ammo_light", qty: 480 }, NOW)).ok);
    assert.equal(await stack(m, "ammo_light"), 20);
    await db.execute(sql`update stash_stacks set qty = 2000 where user_id = ${m.id}::uuid and def_id = 'ammo_light'`);
    assert.ok((await depositToStorage(db, m.id, { def: "ammo_light", qty: 11 * per }, NOW)).ok, "8 + 11 = 19 slots + the rifle");
    assert.deepEqual(await depositToStorage(db, m.id, { def: "ammo_light", qty: 1 }, NOW), { ok: false, code: "storage_full" });
    // Members take ≤ 3 a day (a stack take is one slot at most); officers without a limit.
    const st = (await getBaseState(db, m.id, NOW, SEASON))!;
    assert.equal(st.storage.label, "Storage 20/20");
    const rows = st.storage.rows;
    const ammoRow = rows.find((r) => r.def === "ammo_light")!;
    const rifleRow = rows.find((r) => r.itemId === rifle)!;
    const t1 = await withdrawFromStorage(db, m.id, { id: ammoRow.id }, NOW);
    assert.deepEqual(t1, { ok: true, name: "Light ammo", qty: per }, "one slot of the stack");
    assert.ok((await withdrawFromStorage(db, m.id, { id: ammoRow.id, qty: 5 }, NOW)).ok);
    assert.ok((await withdrawFromStorage(db, m.id, { id: rifleRow.id }, NOW)).ok);
    assert.deepEqual(await withdrawFromStorage(db, m.id, { id: ammoRow.id, qty: 1 }, NOW), { ok: false, code: "storage_take_limit" });
    assert.ok((await withdrawFromStorage(db, a.id, { id: ammoRow.id }, NOW)).ok, "the leader takes the rest");
    assert.equal((await getBaseState(db, m.id, NOW, SEASON))!.storage.rows.length, 0);
    const back = await db.execute<{ state: string; owner_id: string; clean: boolean }>(sql`select state, owner_id, clean from items where id = ${rifle}::uuid`);
    assert.deepEqual(back.rows[0], { state: "in_stash", owner_id: m.id, clean: false }, "never clean again");
    const log = (await getBaseState(db, a.id, NOW, SEASON))!.log.map((l) => l.kind);
    assert.deepEqual(log.filter((k) => k === "deposit").length, 3);
    assert.deepEqual(log.filter((k) => k === "withdraw").length, 4);
    assert.equal((await checkInvariants(db, [guildBaseCheck])).ok, true);
  });

  test("a disband hands the storage back to the depositors (a unique to the stash, a stack to its latest depositor), never as anyone's daily take", async () => {
    const a = await user();
    const m = await user();
    const n = await user();
    const g = await guild(a, [m, n], NOW - 3 * DAY);
    const rifle = (await makeItem(db, { def: "rifle", ownerId: m.id })).toLowerCase();
    const pistol = (await makeItem(db, { def: "pistol", ownerId: n.id })).toLowerCase();
    await db.execute(sql`insert into stash_stacks (user_id, def_id, qty) values (${m.id}::uuid, 'ammo_light', 100), (${n.id}::uuid, 'ammo_light', 100), (${n.id}::uuid, 'bandage', 5)`);
    assert.ok((await depositToStorage(db, m.id, { itemId: rifle }, NOW)).ok);
    assert.ok((await depositToStorage(db, n.id, { itemId: pistol }, NOW)).ok);
    assert.ok((await depositToStorage(db, m.id, { def: "ammo_light", qty: 40 }, NOW)).ok);
    assert.ok((await depositToStorage(db, n.id, { def: "ammo_light", qty: 30 }, NOW + 1)).ok);
    assert.ok((await depositToStorage(db, n.id, { def: "bandage", qty: 5 }, NOW + 2)).ok);
    // The leader takes one bandage out first: what is left is what goes back.
    const bandRow = (await getBaseState(db, a.id, NOW + 3, SEASON))!.storage.rows.find((r) => r.def === "bandage")!;
    assert.ok((await withdrawFromStorage(db, a.id, { id: bandRow.id, qty: 1 }, NOW + 3)).ok);
    // No season points: the leader's disband runs at once — before, the items stayed in a storage nobody could open.
    const r = await act(a, "disband", {}, NOW + H);
    assert.ok(r.ok && r.runAt === undefined);
    const items = await db.execute<{ id: string; state: string; owner_id: string | null; clean: boolean }>(sql`
      select id::text as id, state, owner_id::text as owner_id, clean from items where id in (${rifle}::uuid, ${pistol}::uuid) order by def_id`);
    assert.deepEqual(
      items.rows.map((x) => [x.id, x.state, x.owner_id, x.clean]),
      [[pistol, "in_stash", n.id, false], [rifle, "in_stash", m.id, false]],
      "each unique back with its depositor, still not clean",
    );
    assert.equal(await stack(m, "ammo_light"), 60, "m keeps the 60 left in the stash; the merged stack went to its latest depositor");
    assert.equal(await stack(n, "ammo_light"), 70 + 70);
    assert.equal(await stack(n, "bandage"), 4);
    assert.equal(await stack(a, "bandage"), 1);
    assert.equal((await db.execute(sql`select 1 from guild_storage where guild_id = ${g.id}::uuid`)).rows.length, 0);
    const ev = await db.execute<{ reason: string }>(sql`select reason from item_events where item_id = ${rifle}::uuid order by id desc limit 1`);
    assert.equal(ev.rows[0]!.reason, "guild_disband");
    // The journal lines name nobody as the taker: they never count against anyone's daily take.
    const lines = await db.execute<{ user_id: string | null; data: { to?: string; disband?: boolean } }>(sql`
      select user_id::text as user_id, data from guild_base_log where guild_id = ${g.id}::uuid and kind = 'withdraw' and (data ->> 'disband') = 'true'`);
    assert.equal(lines.rows.length, 4);
    assert.ok(lines.rows.every((x) => x.user_id === null));
    const h = await guild(await user(), [], NOW);
    assert.ok((await act(m, "join", { tag: h.tag }, NOW + H + GUILD.LEAVE_COOLDOWN_MS)).ok);
    assert.equal((await getBaseState(db, m.id, NOW + H + GUILD.LEAVE_COOLDOWN_MS, SEASON))!.storage.takenLabel, "0/3 taken today");
    assert.equal((await checkInvariants(db, [guildBaseCheck])).ok, true);
  });
});

describe("history and score holders (M-4, M-5, M-8)", () => {
  test("before T−21 a leaver's points leave the score, a kicked member keeps them until joining elsewhere; from the lock the roster is frozen", async () => {
    const a = await user();
    const [stay, leaver, kicked, kickedAway, late] = await Promise.all([user(), user(), user(), user(), user()]);
    const g = await guild(a, [stay, leaver, kicked, kickedAway], NOW - 30 * DAY);
    const other = await guild(await user(), [], NOW - 30 * DAY);
    const t = NOW;
    assert.ok((await act(leaver, "leave", {}, t)).ok);
    assert.ok((await act(a, "kick", { nickname: kicked.nick }, t)).ok);
    assert.ok((await act(a, "kick", { nickname: kickedAway.nick }, t)).ok);
    assert.ok((await act(kickedAway, "join", { tag: other.tag }, t + GUILD.LEAVE_COOLDOWN_MS)).ok);
    const at = t + GUILD.LEAVE_COOLDOWN_MS + H;
    assert.deepEqual(await scoreHoldersOf(db, g.id, at, LOCK), [a.id, stay.id, kicked.id].sort());
    assert.deepEqual(await prizeHoldersOf(db, g.id, at, LOCK), [a.id, stay.id, kicked.id].sort());
    // From the lock on: the roster at T−21 in full; a later leaver stays a score holder, loses the prize right.
    assert.ok((await act(stay, "leave", {}, LOCK + DAY)).ok);
    assert.ok((await act(late, "join", { tag: g.tag }, LOCK + 2 * DAY)).ok);
    assert.deepEqual(await scoreHoldersOf(db, g.id, LOCK + 3 * DAY, LOCK), [a.id, stay.id, kicked.id].sort());
    assert.deepEqual(await prizeHoldersOf(db, g.id, LOCK + 3 * DAY, LOCK), [a.id, kicked.id].sort());
    // The spans are the contract's columns.
    const spans = await guildSpans(db, [g.id]);
    assert.deepEqual(spans.filter((s) => s.userId === kickedAway.id).map((s) => s.end), ["kicked", null]);
    const lbl = await getGuildState(db, a.id, LOCK + 3 * DAY);
    assert.equal(lbl.guild!.season.rosterLocked, true);
    assert.equal(lbl.guild!.season.leaveLabel, `Roster is locked: your points stay in [${g.tag}]'s score, but you lose your prize share`);
    assert.equal((await checkInvariants(db, [guildBaseCheck])).ok, true);
  });
});

describe("delayed actions (M-5, M-6)", () => {
  test("a big contributor's kick: leader only, runs after 24 h unless an officer cancels", async () => {
    const a = await user();
    const [o, big, small] = await Promise.all([user(), user(), user()]);
    const g = await guild(a, [o, big, small]);
    assert.ok((await act(a, "promote", { nickname: o.nick })).ok);
    await points(g.id, a, 900);
    await points(g.id, big, 100);
    await points(g.id, small, 1);
    assert.deepEqual(await act(o, "kick", { nickname: big.nick }), { ok: false, code: "not_leader" });
    assert.ok((await act(o, "kick", { nickname: small.nick })).ok, "≤ 2 %: at once");
    const r = await act(a, "kick", { nickname: big.nick });
    assert.ok(r.ok && r.runAt === NOW + BASE.BIG_KICK_DELAY_MS);
    const st = await getGuildState(db, o.id, NOW + H);
    assert.deepEqual(st.guild!.pending.map((p) => p.label), [`Kick of ${big.nick} pending — any officer can cancel`]);
    assert.ok((await act(o, "kick-cancel", { nickname: big.nick }, NOW + H)).ok);
    assert.equal(await runDuePending(db, NOW + 2 * DAY, g.id, SEASON), 0);
    assert.ok((await getGuildState(db, big.id, NOW + 2 * DAY)).guild, "still a member");
    // Again, nobody cancels: out after 24 h, as kicked.
    assert.ok((await act(a, "kick", { nickname: big.nick }, NOW + 2 * DAY)).ok);
    assert.equal(await runDuePending(db, NOW + 3 * DAY - 1, g.id, SEASON), 0);
    assert.equal(await runDuePending(db, NOW + 3 * DAY, g.id, SEASON), 1);
    assert.equal((await getGuildState(db, big.id, NOW + 3 * DAY)).guild, null);
    const end = await db.execute<{ end: string }>(sql`select "end" from guild_member_history where user_id = ${big.id}::uuid and ended_at is not null`);
    assert.deepEqual(end.rows.map((x) => x.end), ["kicked"]);
  });

  test("disband of a guild with season points: tag typed, 72 h, an officer cancels; impossible after the roster lock", async () => {
    const a = await user();
    const o = await user();
    const g = await guild(a, [o]);
    assert.ok((await act(a, "promote", { nickname: o.nick })).ok);
    await strongerTen();
    await points(g.id, a, 50);
    assert.deepEqual(await act(a, "disband", {}), { ok: false, code: "confirm_tag" });
    const r = await act(a, "disband", { confirmTag: `[${g.tag.toLowerCase()}]` });
    assert.ok(r.ok && r.runAt === NOW + BASE.DISBAND_DELAY_MS);
    assert.ok((await act(o, "disband-cancel", {}, NOW + H)).ok);
    assert.deepEqual(await act(o, "disband-cancel", {}, NOW + H), { ok: false, code: "no_pending" });
    assert.ok((await act(a, "disband", { confirmTag: g.tag }, NOW + 2 * H)).ok);
    assert.equal(await runDuePending(db, NOW + 2 * H + BASE.DISBAND_DELAY_MS, g.id, SEASON), 1);
    const row = await db.execute<{ disbanded_at: Date | null }>(sql`select disbanded_at from guilds where id = ${g.id}::uuid`);
    assert.ok(row.rows[0]!.disbanded_at);
    // M-7: the tag is held until Final + 90 days — a new guild cannot take it, the archive row stays.
    const hold = await db.execute<{ until: Date; reason: string }>(sql`select until, reason from guild_tag_holds where tag = ${g.tag}`);
    assert.equal(hold.rows[0]!.reason, "season");
    assert.equal(new Date(hold.rows[0]!.until).getTime(), END + (SEASON_RULES.FINAL_DAYS + BASE.TAG_HOLD_AFTER_FINAL_DAYS) * DAY);
    const b = await user();
    await assert.rejects(db.transaction((tx) => foundGuild(tx, b.id, "Copycats", g.tag, NOW + 30 * DAY)), /tag_taken/);
    // After the roster lock: refused.
    const c = await user();
    const g2 = await guild(c);
    await points(g2.id, c, 10);
    assert.deepEqual(await act(c, "disband", { confirmTag: g2.tag }, LOCK + H), { ok: false, code: "disband_locked" });
    // Without season points: at once, as before.
    const d = await user();
    const g3 = await guild(d);
    const now3 = await act(d, "disband");
    assert.ok(now3.ok && now3.runAt === undefined);
    const gone = await db.execute<{ disbanded_at: Date | null }>(sql`select disbanded_at from guilds where id = ${g3.id}::uuid`);
    assert.ok(gone.rows[0]!.disbanded_at);
  });
});

describe("recruits (M-1, M-2)", () => {
  test("below level 10 on a full guild: a recruit seat, a main seat when one frees, out as kicked after 21 days", async () => {
    const a = await user();
    const mains = await Promise.all(Array.from({ length: GUILD.MAX_MEMBERS - 1 }, () => user()));
    const g = await guild(a, mains);
    const [r1, r2] = [await user({ level: 3 }), await user({ level: 4 })];
    assert.ok((await act(r1, "join", { tag: g.tag })).ok);
    assert.ok((await act(r2, "join", { tag: g.tag }, NOW + H)).ok);
    let st = await getGuildState(db, a.id, NOW + H);
    assert.equal(st.guild!.seats.label, `Members ${GUILD.MAX_MEMBERS}/${BASE.SEATS} · Recruits 2/${BASE.RECRUIT_SLOTS}`);
    assert.equal(st.guild!.members.find((m) => m.nickname === r1.nick)!.recruit, `Recruit · ${BASE.RECRUIT_TERM_DAYS} days left`);
    // A main member leaves: the longest-waiting recruit takes the seat.
    assert.ok((await act(mains[0]!, "leave", {}, NOW + 2 * H)).ok);
    st = await getGuildState(db, a.id, NOW + 2 * H);
    assert.equal(st.guild!.members.find((m) => m.nickname === r1.nick)!.recruit, null);
    assert.equal(st.guild!.seats.recruits, 1);
    // A recruit holds no main seat: no officer rank, no lead.
    assert.deepEqual(await act(a, "promote", { nickname: r2.nick }, NOW + 3 * H), { ok: false, code: "rank" });
    assert.deepEqual(await act(a, "transfer", { nickname: r2.nick }, NOW + 3 * H), { ok: false, code: "rank" });
    // r2's term: 21 days after joining as a recruit.
    assert.equal(await recruitTermSweep(db, NOW + H + BASE.RECRUIT_TERM_DAYS * DAY - 1), 0);
    assert.equal(await recruitTermSweep(db, NOW + H + BASE.RECRUIT_TERM_DAYS * DAY), 1);
    assert.equal((await getGuildState(db, r2.id, NOW + 22 * DAY)).guild, null);
    const h = await db.execute<{ end: string; reason: string }>(sql`select "end", reason from guild_member_history where user_id = ${r2.id}::uuid`);
    assert.deepEqual(h.rows, [{ end: "kicked", reason: "recruit_term" }]);
    // A kicked recruit keeps the guild's score (M-5): still a holder until joining elsewhere.
    assert.deepEqual((await scoreHoldersOf(db, g.id, NOW + 22 * DAY, LOCK)).includes(r2.id), true);
  });
});

describe("Join a guild list (M-2)", () => {
  test("a guild with a seat for the caller's level comes before a full one; below level 10 a recruit seat counts", async () => {
    const a = await user();
    const mains = await Promise.all(Array.from({ length: GUILD.MAX_MEMBERS - 1 }, () => user()));
    const full = await guild(a, mains);
    const b = await user();
    const small = await guild(b);
    assert.equal((await searchGuilds(db, ""))[0]!.tag, full.tag, "without a level: the biggest first");
    assert.equal((await searchGuilds(db, "", 20, 12))[0]!.tag, small.tag, "level 12: the full guild has no seat for them");
    assert.equal((await searchGuilds(db, "", 20, 3))[0]!.tag, full.tag, "level 3: a recruit seat is free there");
    assert.equal((await searchGuilds(db, full.tag, 20, 12))[0]!.seat, false, "the Join button is off for them");
    assert.equal((await searchGuilds(db, full.tag, 20, 3))[0]!.seat, true);
  });
});

describe("merge (GS §5.7)", () => {
  test("the secondary leaves its guild through the leave code (span left/merge, successor) and its history follows the primary", async () => {
    const p = await user();
    const s = await user();
    const m = await user();
    await db.execute(sql`update users set xp = 1000 where id = ${p.id}::uuid`);
    const gp = await guild(p);
    const gs = await guild(s, [m]);
    await executeMerge(db, p.id, s.id, new Date(NOW), SEASON);
    const st = await getGuildState(db, m.id, NOW);
    assert.equal(st.guild!.myRole, "leader", "the successor leads");
    const spans = await guildSpans(db, null, [p.id]);
    assert.deepEqual(
      spans.map((x) => [x.guildId, x.end]).sort(),
      [[gp.id, null], [gs.id, "left"]].sort(),
    );
    assert.equal((await guildSpans(db, null, [s.id])).length, 0);
    assert.equal((await checkInvariants(db, [guildBaseCheck])).ok, true);
  });
});

describe("officers by the base level (GS §4.2)", () => {
  test("a promotion past the cap is refused; a hand-over steps the old leader down to Member when the officer seats are full", async () => {
    const a = await user();
    const ms = await Promise.all(Array.from({ length: 5 }, () => user()));
    const g = await guild(a, ms);
    const cap = baseLevel(1).officers;
    for (const m of ms.slice(0, cap)) assert.ok((await act(a, "promote", { nickname: m.nick })).ok);
    assert.deepEqual(await act(a, "promote", { nickname: ms[cap]!.nick }), { ok: false, code: "officer_cap" });
    let st = await getGuildState(db, a.id, NOW);
    assert.equal(st.guild!.officersLabel, `Officers ${cap}/${cap}`);
    assert.equal(st.guild!.officerRoom, false);
    assert.equal(st.guild!.baseLabel, "Lv 1 · Tent");
    // To a plain member: the officers stay at the cap, the old leader becomes Member.
    const b = ms[cap]!;
    assert.ok((await act(a, "transfer", { nickname: b.nick })).ok);
    assert.equal(await roleOf(b), "leader");
    assert.equal(await roleOf(a), "member");
    // To an officer: that officer's seat frees and the old leader takes it.
    assert.ok((await act(b, "transfer", { nickname: ms[0]!.nick })).ok);
    assert.equal(await roleOf(b), "officer");
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from guild_members where guild_id = ${g.id}::uuid and role = 'officer'`);
    assert.equal(Number(n.rows[0]!.n), cap);
    // A higher base level has more seats.
    await db.execute(sql`update guild_bases set level = 3 where guild_id = ${g.id}::uuid`);
    assert.ok((await act(ms[0]!, "promote", { nickname: a.nick })).ok);
    st = await getGuildState(db, a.id, NOW);
    assert.equal(st.guild!.officersLabel, `Officers ${baseLevel(3).officers}/${baseLevel(3).officers}`);
    assert.equal(st.guild!.baseLabel, "Lv 3 · Outpost");
  });
});

describe("the top-10 delay after T−21 and the M-6 lock (GS §5.3, §5.4)", () => {
  test("a top-10 guild's kick and leader transfer wait 24 h after the roster lock; an officer cancels the transfer; a delayed hand-over respects the officer cap", async () => {
    const a = await user();
    const [o, o2, o3, m1, m2] = await Promise.all([user(), user(), user(), user(), user()]);
    const g = await guild(a, [o, o2, o3, m1, m2]);
    for (const x of [o, o2, o3]) assert.ok((await act(a, "promote", { nickname: x.nick })).ok);
    await points(g.id, a, 500);
    await onBoard(g.id, 500);
    const t = LOCK + DAY;
    // A plain kick by an officer: 24 h.
    const k = await act(o, "kick", { nickname: m1.nick }, t);
    assert.ok(k.ok && k.runAt === t + BASE.TOP10_ACTION_DELAY_MS);
    // A transfer: 24 h; an officer cancels it.
    const tr = await act(a, "transfer", { nickname: m2.nick }, t);
    assert.ok(tr.ok && tr.runAt === t + BASE.TOP10_ACTION_DELAY_MS);
    assert.equal(await roleOf(m2), "member", "not yet");
    const st = await getGuildState(db, o.id, t + H);
    assert.deepEqual(st.guild!.pending.map((p) => p.kind).sort(), ["kick", "transfer"]);
    assert.ok((await act(o, "transfer-cancel", { nickname: m2.nick }, t + H)).ok);
    assert.deepEqual(await act(o, "transfer-cancel", { nickname: m2.nick }, t + H), { ok: false, code: "no_pending" });
    assert.equal(await runDuePending(db, t + BASE.TOP10_ACTION_DELAY_MS - 1, g.id, SEASON), 0);
    assert.equal(await runDuePending(db, t + BASE.TOP10_ACTION_DELAY_MS, g.id, SEASON), 1, "only the kick");
    assert.equal(await roleOf(m1), null);
    assert.equal(await roleOf(a), "leader");
    // Again, nobody cancels: the lead moves after 24 h; the officer seats are full, so the old leader is a Member.
    assert.ok((await act(a, "transfer", { nickname: m2.nick }, t + 2 * DAY)).ok);
    assert.equal(await runDuePending(db, t + 3 * DAY, g.id, SEASON), 1);
    assert.equal(await roleOf(m2), "leader");
    assert.equal(await roleOf(a), "member");
  });

  test("M-6: a guild ever placed in the top 10 cannot disband until Final, even off the board now; a place won during the 72 h voids it", async () => {
    const a = await user();
    const g = await guild(a, [await user()]);
    await points(g.id, a, 40);
    await onBoard(g.id, 40);
    assert.ok(NOW < LOCK);
    assert.deepEqual(await act(a, "disband", { confirmTag: g.tag }), { ok: false, code: "disband_locked" });
    // The read put the place on record (guild_top10_marks); the guild tab's poll reads the mark, not the board.
    const mark = await db.execute<{ best_place: number }>(sql`select best_place from guild_top10_marks where season_id = 's1' and guild_id = ${g.id}::uuid`);
    assert.equal(mark.rows[0]?.best_place, 1);
    assert.equal((await getGuildState(db, a.id, NOW)).guild!.season.disbandLocked, true);
    // Off the board now (ten stronger guilds): still locked — "a guild that was ever in the top 10" (GS M-6).
    await strongerTen();
    assert.deepEqual(await act(a, "disband", { confirmTag: g.tag }, NOW + DAY), { ok: false, code: "disband_locked" });
    assert.equal((await getGuildState(db, a.id, NOW + DAY)).guild!.season.disbandLocked, true);
    // A guild never placed schedules the 72 h disband; a place won meanwhile voids it when due.
    const b = await user();
    const h = await guild(b, [await user()]);
    await points(h.id, b, 40);
    const r = await act(b, "disband", { confirmTag: h.tag });
    assert.ok(r.ok && r.runAt === NOW + BASE.DISBAND_DELAY_MS);
    await onBoard(h.id, STRONG);
    assert.equal(await runDuePending(db, NOW + BASE.DISBAND_DELAY_MS, h.id, SEASON), 0);
    assert.deepEqual(await pendingRows(h.id), [["disband", "void"]]);
    assert.ok((await getGuildState(db, b.id, NOW + BASE.DISBAND_DELAY_MS)).guild, "still there");
  });

  test("the guild-pending sweep records the board's top-10 places (topPlacesSweep); the preseason records none", async () => {
    const guilds = [];
    for (let i = 0; i < SEASON_RULES.TOP_PLACES + 2; i++) {
      const u = await user();
      const g = await guild(u, [], NOW - 30 * DAY, `T${String.fromCharCode(65 + i)}${i}`.slice(0, 4));
      await onBoard(g.id, 1_000 - i * 10);
      guilds.push(g);
    }
    assert.equal(await topPlacesSweep(db, NOW, SEASON), SEASON_RULES.TOP_PLACES);
    const marks = await db.execute<{ guild_id: string; best_place: number }>(sql`select guild_id::text as guild_id, best_place from guild_top10_marks order by best_place`);
    assert.deepEqual(marks.rows.map((x) => x.guild_id), guilds.slice(0, SEASON_RULES.TOP_PLACES).map((g) => g.id));
    // A later sweep keeps the first time and the best place.
    await onBoard(guilds[SEASON_RULES.TOP_PLACES]!.id, STRONG);
    assert.equal(await topPlacesSweep(db, NOW + H, SEASON), SEASON_RULES.TOP_PLACES);
    const again = await db.execute<{ n: number }>(sql`select count(*)::int as n from guild_top10_marks`);
    assert.equal(again.rows[0]!.n, SEASON_RULES.TOP_PLACES + 1);
    assert.equal(await topPlacesSweep(db, NOW, { ...SEASON, preseason: true }), 0);
    assert.equal(await topPlacesSweep(db, END + H, SEASON), 0, "after the end nothing more is recorded");
  });

  test("a disband due just before the roster lock runs at its due time even when the sweep comes after the lock", async () => {
    const a = await user();
    const g = await guild(a, [await user()]);
    await strongerTen();
    await points(g.id, a, 20);
    const r = await act(a, "disband", { confirmTag: g.tag }, LOCK - BASE.DISBAND_DELAY_MS - H);
    assert.ok(r.ok && r.runAt === LOCK - H);
    assert.equal(await runDuePending(db, LOCK + 2 * H, g.id, SEASON), 1);
    const row = await db.execute<{ disbanded_at: Date }>(sql`select disbanded_at from guilds where id = ${g.id}::uuid`);
    assert.equal(new Date(row.rows[0]!.disbanded_at).getTime(), LOCK - H);
    const spans = await guildSpans(db, [g.id]);
    assert.ok(spans.every((x) => x.end === "disbanded" && x.endedAt === LOCK - H));
  });
});

describe("delayed actions re-checked (GS §5.9)", () => {
  test("a pending kick by an officer who is demoted or leaves is void at once and never runs", async () => {
    const a = await user();
    const [o, o2, m1, m2] = await Promise.all([user(), user(), user(), user()]);
    const g = await guild(a, [o, o2, m1, m2]);
    assert.ok((await act(a, "promote", { nickname: o.nick })).ok);
    assert.ok((await act(a, "promote", { nickname: o2.nick })).ok);
    await points(g.id, a, 900);
    await onBoard(g.id, 900);
    const t = LOCK + DAY;
    assert.ok((await act(o, "kick", { nickname: m1.nick }, t)).ok);
    assert.ok((await act(o2, "kick", { nickname: m2.nick }, t)).ok);
    assert.deepEqual(await pendingRows(g.id), [["kick", "pending"], ["kick", "pending"]]);
    assert.ok((await act(a, "demote", { nickname: o.nick }, t + H)).ok);
    assert.ok((await act(o2, "leave", {}, t + H)).ok);
    assert.deepEqual(await pendingRows(g.id), [["kick", "void"], ["kick", "void"]]);
    assert.equal(await runDuePending(db, t + 2 * DAY, g.id, SEASON), 0);
    assert.equal(await roleOf(m1), "member");
    assert.equal(await roleOf(m2), "member");
  });

  test("a leader's big kick is void once they hand over the lead; a late sweep runs a kick at its due time", async () => {
    const a = await user();
    const [o, big, x] = await Promise.all([user(), user(), user()]);
    const g = await guild(a, [o, big, x]);
    assert.ok((await act(a, "promote", { nickname: o.nick })).ok);
    await points(g.id, a, 900);
    await points(g.id, big, 100);
    assert.ok((await act(a, "kick", { nickname: big.nick })).ok);
    assert.ok((await act(a, "transfer", { nickname: o.nick }, NOW + H)).ok, "before the lock: at once");
    assert.equal(await roleOf(a), "officer");
    assert.deepEqual(await pendingRows(g.id), [["kick", "void"]], "a big kick is the leader's");
    // The new leader kicks; the sweep comes 5 h late: the history, the pause and the chat read the due time.
    const k = await act(o, "kick", { nickname: big.nick }, NOW + 2 * H);
    const due = NOW + 2 * H + BASE.BIG_KICK_DELAY_MS;
    assert.ok(k.ok && k.runAt === due);
    assert.equal(await runDuePending(db, due + 5 * H, null, SEASON), 1);
    const h = await db.execute<{ ended_at: Date; end: string }>(sql`select ended_at, "end" from guild_member_history where user_id = ${big.id}::uuid`);
    assert.deepEqual(h.rows.map((r) => [new Date(r.ended_at).getTime(), r.end]), [[due, "kicked"]]);
    const cd = await db.execute<{ until: Date }>(sql`select until from guild_cooldowns where user_id = ${big.id}::uuid`);
    assert.equal(new Date(cd.rows[0]!.until).getTime(), due + GUILD.LEAVE_COOLDOWN_MS);
  });
});

describe("the last member (M-6)", () => {
  test("the last member of a guild with season points cannot leave: disband it (72 h) instead, and after the lock not at all", async () => {
    const a = await user();
    const g = await guild(a);
    await strongerTen();
    await points(g.id, a, 30);
    assert.equal((await getGuildState(db, a.id, NOW)).guild!.season.leaveBlocked, lastMemberLabel(false));
    assert.deepEqual(await act(a, "leave"), { ok: false, code: "last_member" });
    assert.ok((await getGuildState(db, a.id, NOW)).guild, "still in it");
    const r = await act(a, "disband", { confirmTag: g.tag });
    assert.ok(r.ok && r.runAt === NOW + BASE.DISBAND_DELAY_MS);
    assert.equal(await runDuePending(db, NOW + BASE.DISBAND_DELAY_MS, g.id, SEASON), 1);
    assert.deepEqual((await guildSpans(db, [g.id])).map((x) => x.end), ["disbanded"]);
    // After the roster lock: no way out until Final.
    const c = await user();
    const g2 = await guild(c);
    await points(g2.id, c, 30);
    assert.deepEqual(await act(c, "leave", {}, LOCK + H), { ok: false, code: "disband_locked" });
    assert.equal((await getGuildState(db, c.id, LOCK + H)).guild!.season.leaveBlocked, lastMemberLabel(true));
    // Without season points the last one out disbands it at once, as before.
    const d = await user();
    const g3 = await guild(d);
    assert.equal((await getGuildState(db, d.id, NOW)).guild!.season.leaveBlocked, null);
    assert.ok((await act(d, "leave")).ok);
    assert.equal(await publicGuild(db, g3.tag), null);
  });

  test("a merge whose secondary is the last member of a guild with season points is refused (GS §5.7)", async () => {
    const p = await user();
    const s = await user();
    await db.execute(sql`update users set xp = 1000 where id = ${p.id}::uuid`);
    await guild(p);
    const gs = await guild(s);
    await points(gs.id, s, 30);
    assert.deepEqual(await previewMerge(db, p.id, s.id, new Date(NOW), SEASON), { ok: false, error: "guild_last_member" });
    await assert.rejects(executeMerge(db, p.id, s.id, new Date(NOW), SEASON), (e: unknown) => e instanceof MergeRefused && e.code === "guild_last_member");
    assert.ok((await getGuildState(db, s.id, NOW)).guild, "nothing moved");
  });

  test("from Final on (T + FINAL_DAYS) the M-6 lock and the top-10 delay are over: kick and hand-over at once, disband by M-6, the last member is not stuck", async () => {
    const FINAL = END + SEASON_RULES.FINAL_DAYS * DAY;
    const a = await user();
    const [o, m1, m2] = [await user(), await user(), await user()];
    const g = await guild(a, [o, m1, m2]);
    assert.ok((await act(a, "promote", { nickname: o.nick })).ok);
    await points(g.id, a, 500);
    await onBoard(g.id, 500);
    // An hour before Final: still locked, a top-10 guild's kick still waits 24 h.
    assert.deepEqual(await act(a, "disband", { confirmTag: g.tag }, FINAL - H), { ok: false, code: "disband_locked" });
    const k0 = await act(o, "kick", { nickname: m1.nick }, FINAL - H);
    assert.ok(k0.ok && k0.runAt === FINAL - H + BASE.TOP10_ACTION_DELAY_MS);
    assert.ok((await act(o, "kick-cancel", { nickname: m1.nick }, FINAL - H)).ok);
    // From Final on, the same guild (still on the board, still with Season 1 points while no new season started): at once.
    const k = await act(o, "kick", { nickname: m1.nick }, FINAL);
    assert.ok(k.ok && k.runAt === undefined, JSON.stringify(k));
    assert.equal(await roleOf(m1), null);
    const tr = await act(a, "transfer", { nickname: m2.nick }, FINAL + H);
    assert.ok(tr.ok && tr.runAt === undefined, JSON.stringify(tr));
    assert.equal(await roleOf(m2), "leader");
    const st = (await getGuildState(db, m2.id, FINAL + H)).guild!.season;
    assert.equal(st.final, true);
    assert.equal(st.disbandLocked, false);
    // The disband of a guild with points: tag typed, 72 h (M-6), no longer locked; it runs when due.
    const d = await act(m2, "disband", { confirmTag: g.tag }, FINAL + 2 * H);
    assert.ok(d.ok && d.runAt === FINAL + 2 * H + BASE.DISBAND_DELAY_MS, JSON.stringify(d));
    assert.equal(await runDuePending(db, FINAL + 2 * H + BASE.DISBAND_DELAY_MS, g.id, SEASON), 1);
    assert.equal(await publicGuild(db, g.tag), null);
    // The last member of a top-10 guild: disband_locked until Final, then last_member (disband it, 72 h).
    const c = await user();
    const g2 = await guild(c);
    await points(g2.id, c, 30);
    await onBoard(g2.id, 30);
    assert.deepEqual(await act(c, "leave", {}, END + H), { ok: false, code: "disband_locked" });
    assert.deepEqual(await act(c, "leave", {}, FINAL), { ok: false, code: "last_member" });
    assert.equal((await getGuildState(db, c.id, FINAL)).guild!.season.leaveBlocked, lastMemberLabel(false));
    const d2 = await act(c, "disband", { confirmTag: g2.tag }, FINAL);
    assert.ok(d2.ok && d2.runAt === FINAL + BASE.DISBAND_DELAY_MS);
  });

  test("M-4 text before the lock: the leaver's points leave the guild's score (the board counts score holders)", async () => {
    const a = await user();
    const m = await user();
    const g = await guild(a, [m]);
    await points(g.id, m, 1_240);
    assert.equal((await getGuildState(db, m.id, NOW)).guild!.season.leaveLabel, leaveGuildLabel({ tag: g.tag, points: 1_240, rosterLocked: false }));
    assert.equal((await getGuildState(db, m.id, LOCK + H)).guild!.season.leaveLabel, leaveGuildLabel({ tag: g.tag, points: 1_240, rosterLocked: true }));
  });
});

/** A season row of `u` in guild `guildId` and the guild's week cache, as awardPoints writes them (raid points, one week). */
async function earn(guildId: string, u: U, pts: number, week = "2026-11-23") {
  await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
    values ('s1', ${guildId}::uuid, ${u.id}::uuid, 'extract', ${randomUUID()}, ${pts}, ${pts}, ${week}, ${new Date(NOW - DAY)})`);
  await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points, bonus) values ('s1', ${guildId}::uuid, ${week}, ${pts}, 0)
    on conflict (season_id, guild_id, week) do update set points = season_guild_weeks.points + excluded.points`);
}
const boardPoints = async (tag: string, at: number) => (await seasonLeaderboard(db, SEASON, null, 50, at)).rows.find((r) => r.tag === tag)?.points ?? 0;
const standingOf = async (guildId: string, u: U, at: number) => guildSeasonStanding(db, SEASON, guildId, u.id, at);

describe("M-4 on the board: a guild's score is its score holders' rows (M-8, lib/season/board.ts guildCalcs)", () => {
  test("before the lock: a leaver's points leave the board and the standing; a kicked member's stay until they join another guild", async () => {
    const a = await user();
    const l = await user();
    const k = await user();
    const g = await guild(a, [l, k]);
    await earn(g.id, a, 100);
    await earn(g.id, l, 40);
    await earn(g.id, k, 30);
    assert.equal(await boardPoints(g.tag, NOW), 170);
    assert.ok((await act(l, "leave")).ok);
    assert.equal(await boardPoints(g.tag, NOW + H), 130, "the leaver's 40 left the score");
    let st = await standingOf(g.id, a, NOW + H);
    assert.equal(st.points, 130);
    assert.equal(st.weekPoints, 130);
    assert.ok(!st.members.some((x) => x.nickname === l.nick), "the leaver is off the guild's list");
    // k holds 30 / 130 of the season points (≥ 2 %): the leader's kick runs after 24 h.
    assert.ok((await act(a, "kick", { nickname: k.nick }, NOW + H)).ok);
    assert.equal(await runDuePending(db, NOW + 26 * H), 1);
    assert.equal(await boardPoints(g.tag, NOW + 26 * H), 130, "a kick keeps the points in the score (M-5)");
    st = await standingOf(g.id, a, NOW + 26 * H);
    assert.deepEqual(st.members.filter((x) => x.nickname === k.nick).map((x) => [x.points, x.member]), [[30, false]]);
    // Joining another guild before the lock takes them out of the old score (M-8).
    const b = await user();
    const g2 = await guild(b, [], NOW - 30 * DAY);
    assert.ok((await act(k, "join", { tag: g2.tag }, NOW + 2 * DAY)).ok);
    assert.equal(await boardPoints(g.tag, NOW + 2 * DAY), 100);
    // The rows stay on record: the personal contribution is journaled (season_points untouched).
    const rows = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_points where guild_id = ${g.id}::uuid`);
    assert.equal(rows.rows[0]!.n, 3);
  });

  test("from the lock on: the roster at the lock holds the score — a leaver's points stay, a later joiner brings none", async () => {
    const a = await user();
    const l = await user();
    const g = await guild(a, [l]);
    await earn(g.id, a, 100);
    await earn(g.id, l, 40);
    assert.ok((await act(l, "leave", {}, LOCK + H)).ok);
    assert.equal(await boardPoints(g.tag, LOCK + 2 * H), 140, "after the lock the leaver's points stay (M-4)");
    const late = await user();
    assert.ok((await act(late, "join", { tag: g.tag }, LOCK + 2 * DAY)).ok);
    await earn(g.id, late, 25);
    assert.equal(await boardPoints(g.tag, LOCK + 3 * DAY), 140, "a joiner after the lock brings no points (M-8)");
    // A member who left before migration 038 has no history row: their points stay (leave or kick is unknown).
    const ghost = await user();
    await earn(g.id, ghost, 7);
    assert.equal(await boardPoints(g.tag, LOCK + 3 * DAY), 147);
  });

  test("a board read looks only at leavers with rows this season: a leave from another season (or one without points) is not a candidate", async () => {
    const a = await user();
    const [scorer, idle, old] = await Promise.all([user(), user(), user()]);
    const g = await guild(a, [scorer, idle, old]);
    await earn(g.id, a, 100);
    await earn(g.id, scorer, 40);
    // `old` scored under another season's points id only.
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('s0', ${g.id}::uuid, ${old.id}::uuid, 'extract', ${randomUUID()}, 9, 9, '2026-08-03', ${new Date(START - 30 * DAY)})`);
    for (const u of [scorer, idle, old]) assert.ok((await act(u, "leave")).ok);
    const all = await nonHolderPairs(db, { id: "s1", endsAt: END, preseason: false }, NOW + H);
    assert.deepEqual(all.users.sort(), [scorer.id, idle.id, old.id].sort(), "without a points id: every leaver");
    const scored = await nonHolderPairs(db, { id: "s1", pointsId: "s1", endsAt: END, preseason: false }, NOW + H);
    assert.deepEqual(scored, { guilds: [g.id], users: [scorer.id] }, "with it: only the pair whose rows the score holds");
    assert.equal(await boardPoints(g.tag, NOW + H), 100, "the same score either way");
  });
});

describe("score holders around T−21 on the real history (M-5, M-8)", () => {
  test("a member kicked after T−21 keeps the old guild's score and prize right even after joining another; the new guild gets neither", async () => {
    const a = await user();
    const k = await user();
    const g = await guild(a, [k], NOW - 30 * DAY);
    const b = await user();
    const other = await guild(b, [], NOW - 30 * DAY);
    const t = LOCK + DAY;
    assert.ok((await act(a, "kick", { nickname: k.nick }, t)).ok);
    assert.ok((await act(k, "join", { tag: other.tag }, t + GUILD.LEAVE_COOLDOWN_MS)).ok);
    const at = t + GUILD.LEAVE_COOLDOWN_MS + H;
    assert.deepEqual(await scoreHoldersOf(db, g.id, at, LOCK), [a.id, k.id].sort());
    assert.deepEqual(await prizeHoldersOf(db, g.id, at, LOCK), [a.id, k.id].sort());
    assert.deepEqual(await scoreHoldersOf(db, other.id, at, LOCK), [b.id]);
    assert.deepEqual(await prizeHoldersOf(db, other.id, at, LOCK), [b.id]);
    const spans = await guildSpans(db, [g.id, other.id]);
    assert.deepEqual(spans.filter((x) => x.userId === k.id).map((x) => [x.guildId, x.end]), [[g.id, "kicked"], [other.id, null]]);
  });
});

describe("Join list after the first extraction and the public page (M-2, GS §4.1)", () => {
  test("a newcomer who extracted once sees the guilds where they would sit as a recruit first, marked so", async () => {
    const a = await user();
    const mains = await Promise.all(Array.from({ length: GUILD.MAX_MEMBERS - 1 }, () => user()));
    const full = await guild(a, mains);
    const small = await guild(await user());
    const young = await user({ level: 3 });
    const before = await joinListFor(db, young.id, "");
    assert.deepEqual(before.map((x) => [x.tag, x.seat, x.asRecruit]), [[full.tag, true, true], [small.tag, true, false]]);
    await session(young);
    const after = await joinListFor(db, young.id, "");
    assert.deepEqual(after.map((x) => x.tag), [full.tag, small.tag], "recruit seats first");
    const vet = await user({ level: 12 });
    await session(vet);
    assert.deepEqual((await joinListFor(db, vet.id, "")).map((x) => [x.tag, x.seat, x.asRecruit]), [[small.tag, true, false], [full.tag, false, false]]);
    // Recruits sit only in guilds whose main seats are full (decision 117), so the size order agrees with the
    // recruit-first clause; the clause keeps it so whatever the size tie-breaks become.
    assert.deepEqual((await searchGuilds(db, "", 20, 3, { recruitFirst: true })).map((x) => x.tag), [full.tag, small.tag]);
  });

  test("the public page shows the base level and both kinds of seats", async () => {
    const a = await user();
    const g = await guild(a);
    await db.execute(sql`update guild_bases set level = 4 where guild_id = ${g.id}::uuid`);
    const p = (await publicGuild(db, g.tag))!;
    assert.equal(p.baseLevel, 4);
    assert.equal(p.baseLabel, "Lv 4 · Depot");
    assert.deepEqual(p.seats, { main: 1, recruits: 0, label: `Members 1/${BASE.SEATS} · Recruits 0/${BASE.RECRUIT_SLOTS}`, full: false, recruitOnly: false });
  });
});

describe("M-7 tag holds at the order (create-pay startGuildCreate)", () => {
  const PAY = { price: async () => ({ usd: 0.00001, at: Date.now() }), samples: null };
  const order = (u: U, name: string, tag: string, at: number) => startGuildCreate(db, u.id, name, tag, at, { ...PAY, now: () => new Date(at) });
  const intents = async (u: U) =>
    Number((await db.execute<{ n: number }>(sql`select count(*)::int as n from spoils_intents where user_id = ${u.id}::uuid`)).rows[0]!.n);

  test("the tag of a disbanded guild with season points is refused before anyone pays — past the 7-day hold, until Final + 90 days", async () => {
    const a = await user();
    const g = await guild(a);
    await strongerTen();
    await points(g.id, a, 50);
    assert.ok((await act(a, "disband", { confirmTag: g.tag })).ok);
    const gone = NOW + BASE.DISBAND_DELAY_MS;
    assert.equal(await runDuePending(db, gone, g.id, SEASON), 1);
    const b = await user();
    // The plain 7-day hold of a disbanded tag is over; M-7 (guild_tag_holds) still holds it.
    const past7 = gone + GUILD.TAG_HOLD_MS + DAY;
    assert.deepEqual(await order(b, "Copycats", g.tag, past7), { ok: false, code: "tag_taken" });
    assert.equal(await intents(b), 0, "no payment intent: nothing to pay, no grant to fail");
    const until = END + (SEASON_RULES.FINAL_DAYS + BASE.TAG_HOLD_AFTER_FINAL_DAYS) * DAY;
    assert.deepEqual(await order(b, "Copycats", g.tag, until - 1), { ok: false, code: "tag_taken" });
    const ok = await order(b, "Copycats", g.tag, until + 1);
    assert.ok(ok.ok, JSON.stringify(ok));
  });

  test("a prize winner's tag (WP-16: holdTag(..., 'prize', null)) is refused for good; without the hold it frees after 7 days", async () => {
    const a = await user();
    const g = await guild(a);
    assert.ok((await act(a, "disband")).ok, "no season points: at once");
    await db.transaction((tx) => holdTag(tx, g.tag, g.id, "prize", null));
    const b = await user();
    assert.deepEqual(await order(b, "Champions", g.tag, NOW + 3 * 365 * DAY), { ok: false, code: "tag_taken" });
    assert.equal(await intents(b), 0);
    await db.execute(sql`delete from guild_tag_holds where tag = ${g.tag}`);
    assert.deepEqual(await order(b, "Champions", g.tag, NOW + GUILD.TAG_HOLD_MS - H), { ok: false, code: "tag_taken" });
    assert.ok((await order(b, "Champions", g.tag, NOW + GUILD.TAG_HOLD_MS + H)).ok);
  });
});

describe("the Base tab's read and its 15 s poll (GET /api/guild/base, ?poll=1)", () => {
  test("a quiet guild: neither read writes; the poll is the full read without the cosmetics, the deposit list and the Donate state, in fewer queries", async () => {
    const a = await user();
    const m = await user();
    const g = await guild(a, [m]);
    await store(g.id, { oil: 500, scrap: 100 });
    await getBaseState(db, m.id, NOW, SEASON);
    const full = await countQueries(() => getBaseState(db, m.id, NOW, SEASON));
    const poll = await countQueries(() => getBasePoll(db, m.id, NOW, SEASON));
    assert.deepEqual(full.writes, [], "no upsert of the base row, no transaction");
    assert.deepEqual(poll.writes, []);
    // The budgets of a member's read (an officer skips the daily-take count): 13 for the poll, 21 for the full read
    // (WP-10 added one: the caller's resource units for the Donate window; with units, two more — the season, the judge).
    assert.ok(poll.queries.length <= 13, `poll: ${poll.queries.length} queries`);
    assert.ok(full.queries.length <= 21, `full: ${full.queries.length} queries`);
    assert.ok(poll.queries.length < full.queries.length);
    const f = full.out!;
    const p = poll.out!;
    assert.equal(p.cosmetics, null);
    assert.equal(p.storage.mine, null);
    assert.equal(p.donate, null, "the Donate state (WP-10) comes with the full read");
    assert.deepEqual({ ...p, cosmetics: f.cosmetics, storage: { ...p.storage, mine: f.storage.mine }, donate: f.donate }, f);
  });

  test("a guild from before migration 038 without its base row: the read makes the L1 row", async () => {
    const a = await user();
    const g = await guild(a);
    await db.execute(sql`delete from guild_bases where guild_id = ${g.id}::uuid`);
    assert.equal((await getBasePoll(db, a.id, NOW, SEASON))!.level, 1);
    assert.equal((await db.execute(sql`select 1 from guild_bases where guild_id = ${g.id}::uuid`)).rows.length, 1);
  });
});
