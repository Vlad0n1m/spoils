/**
 * Integrity against the package's test database — the contracts with later packages and the second-pass
 * fixes (WP-13): season-scoped sanctions and the ban cache told only after the commit; a merge's payout
 * address under Z-6; A-7 on WP-12's membership history (the real table of migration 038 since WP-12; a
 * missing or mismatched one is simulated by swapping it out) and a loud mismatch;
 * A-11's account week ceiling; the event-rule loader registry (`loader_missing` alerts); Z-9 sister pairs
 * on the season roster, WP-8's party_id squads and the confirmed pairs WP-16 reads; crowds as flags; the
 * game server's crash report as an A-10 flag; the A-14 checklist of a dossier.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_13_integrity \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/integrity/integrity-contracts.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HEADERS, INTEGRITY, SEASON_RULES, type CrashReport } from "@extract/shared";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import type { Db } from "../inventory/db";
import { MergeRefused, executeMerge } from "../account/merge";
import { resetMergedCache } from "../account/merged";
import { signGameServerBody } from "../game-server-hmac";
import type { SeasonInfo } from "../season/config";
import { guildDossier } from "./admin";
import { handleCrashReport } from "./crash";
import { confirmedCrowds } from "./crowds";
import { coexistDetector } from "./detectors/events";
import { EVENT_LOADERS, EVENT_RULE_DATA } from "./detectors/loaders";
import { rosterChurnDetector } from "./detectors/guilds";
import { botStatsDetector } from "./detectors/sessions";
import { asResult, type DetectorContext } from "./detectors/types";
import { getFlag, raiseFlags, resolveFlag } from "./flags";
import { upsertLinks } from "./graph";
import { runIntegrity } from "./run";
import { issueSanction, revokeSanction, seasonSanctionKinds } from "./sanctions";
import { seasonLocks } from "./season-clock";
import { bumpEpoch, noteEpoch, resetSessionGate, sessionGate } from "./session-gate";
import { confirmedSisterPairs, sisterGuildsDetector, sisterPairs } from "./sisters";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));

/** Puts WP-12's real history table back if a test swapped it out (swapHistoryOut). */
async function restoreHistory(): Promise<void> {
  await db.execute(sql`do $$ begin
    if to_regclass('guild_member_history_wp12') is not null then
      drop table if exists guild_member_history;
      alter table guild_member_history_wp12 rename to guild_member_history;
    end if; end $$`);
}
// raid_entries.party_id is in the schema since migration 034 (WP-7): the tests below drop it to check the
// path of a database without it, so the file puts it back for the test files that run after it.
after(async () => {
  await restoreHistory();
  await db.execute(sql`alter table raid_entries add column if not exists party_id uuid`);
  await closeTestDb(pool);
});

const ADMIN = { id: "", nickname: "vlad" };
const DAY = 86_400_000;
const NOW = new Date("2026-10-14T12:00:00Z");
const SECRET = "test-secret-0123456789abcdef";

beforeEach(async () => {
  await restoreHistory();
  await resetDb(db);
  await db.execute(sql`truncate table session_marks, wallet_roots, account_links, integrity_flags, user_sanctions, sanction_appeals, replay_pins, spoils_faucet,
    admin_audit, player_origin, guilds, guild_members, season_points, season_guild_weeks restart identity cascade`);
  // WP-12's real table (migration 038), emptied.
  await db.execute(sql`truncate table guild_member_history restart identity`);
  await db.execute(sql`alter table raid_entries drop column if exists party_id`);
  resetSessionGate();
  resetMergedCache();
  ADMIN.id = await makeUser(db, `vlad${randomUUID().slice(0, 6)}`);
});

const ctx = (o: Partial<DetectorContext> = {}): DetectorContext => ({ db, now: NOW, seasonId: "s1", seasonEndsAt: null, rosterLockAt: null, ...o });

async function guild(tag: string, members: Array<[string, "leader" | "officer" | "member"]>, createdAt = new Date(NOW.getTime() - 60 * DAY)): Promise<string> {
  const g = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_at) values (${g}, ${`Guild ${tag}`}, ${tag}, ${createdAt})`);
  for (const [u, role] of members) await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${u}, ${g}, ${role}, ${createdAt})`);
  return g;
}

/**
 * WP-12's table (migration 038, the contract's MembershipSpan columns — lib/integrity/membership.ts
 * HISTORY_COLUMNS) is the real one now: nothing to create. Kept as a marker of the tests that read it.
 */
async function historyTable(): Promise<void> {
  const r = await db.execute<{ n: number }>(sql`select count(*)::int as n from guild_member_history`);
  assert.equal(Number(r.rows[0]?.n ?? -1), 0, "the real history table, empty");
}

/** Swaps WP-12's table out (renamed, restored by beforeEach) to see the detectors without it or with a wrong one. */
async function swapHistoryOut(): Promise<void> {
  await db.execute(sql`alter table guild_member_history rename to guild_member_history_wp12`);
}
const span = (u: string, g: string, joined: number, ended: number | null, end: "left" | "kicked" | "disbanded" | null) =>
  db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at, ended_at, "end")
    values (${u}, ${g}, ${new Date(joined)}, ${ended === null ? null : new Date(ended)}, ${end})`);

describe("sanctions: season scope, the ban cache after the commit", () => {
  test("a season sanction counts in its own season only; an account sanction everywhere; no season id — every season", async () => {
    const [u, v] = [await makeUser(db), await makeUser(db)];
    const [f] = await raiseFlags(db, [{ detector: "bot_stats", subjectKind: "user", subjectId: u, side: "self", windowKey: "w:x", userIds: [u], evidence: {} }], NOW);
    const [fv] = await raiseFlags(db, [{ detector: "bot_stats", subjectKind: "user", subjectId: v, side: "self", windowKey: "w:x", userIds: [v], evidence: {} }], NOW);
    assert.ok((await issueSanction(db, ADMIN, { userId: u, kind: "no_prize", reason: "Z-7", flagId: f!.id, replayWatched: true, seasonId: "s1" }, NOW)).ok);
    assert.ok((await issueSanction(db, ADMIN, { userId: u, kind: "chat_mute", reason: "spam" }, NOW)).ok);
    assert.ok((await issueSanction(db, ADMIN, { userId: v, kind: "no_points", reason: "A-11", flagId: fv!.id, replayWatched: true, seasonId: null }, NOW)).ok);
    const s1 = await seasonSanctionKinds(db, "s1", [u, v], NOW);
    const s2 = await seasonSanctionKinds(db, "s2", [u, v], NOW);
    assert.deepEqual(s1.get(u), ["chat_mute", "no_prize"]);
    assert.deepEqual(s2.get(u), ["chat_mute"], "an S1 no_prize says nothing about S2");
    assert.deepEqual(s2.get(v), ["no_points"], "issued for every season");
  });

  test("a season sanction rests on the account's own flag: its accounts, one merged into it, or its guild's flag", async () => {
    const [u, stranger, member, left, merged] = [await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db)];
    const issue = (userId: string, flagId: number) =>
      issueSanction(db, ADMIN, { userId, kind: "no_prize", reason: "x", flagId, replayWatched: true, seasonId: "s1" }, NOW);
    const [f] = await raiseFlags(db, [{ detector: "bot_stats", subjectKind: "user", subjectId: u, side: "self", windowKey: "w:x", userIds: [u], evidence: {} }], NOW);
    assert.deepEqual(await issue(stranger, f!.id), { ok: false, error: "flag_not_theirs" }, "another account's flag");
    assert.deepEqual(await issue(u, 999_999), { ok: false, error: "unknown_flag" });
    assert.ok((await issue(u, f!.id)).ok);
    // A flag on a secondary follows its primary (§5.7).
    const [fm] = await raiseFlags(db, [{ detector: "bot_stats", subjectKind: "user", subjectId: merged, side: "self", windowKey: "w:x", userIds: [merged], evidence: {} }], NOW);
    await db.execute(sql`update users set merged_into = ${stranger} where id = ${merged}`);
    assert.ok((await issue(stranger, fm!.id)).ok);
    // A sanction aimed at the merged id (the flag still names it) lands on the primary, where the player plays.
    const viaOld = await issue(merged, fm!.id);
    assert.ok(viaOld.ok);
    assert.equal(viaOld.sanction.userId, stranger);
    const audit = await db.execute<{ target: string; nv: { mergedFrom?: string } }>(sql`
      select target, new_value as nv from admin_audit where action = 'sanction_issue' order by id desc limit 1`);
    assert.equal(audit.rows[0]!.target, `user:${stranger}`);
    assert.equal(audit.rows[0]!.nv.mergedFrom, merged);
    // A guild's flag: its members now, and (with WP-12's history) its past members.
    await historyTable();
    const g = await guild("FLG", [[member, "leader"]]);
    await span(left, g, NOW.getTime() - 30 * DAY, NOW.getTime() - DAY, "left");
    const [fg] = await raiseFlags(db, [{ detector: "roster_churn", subjectKind: "guild", subjectId: g, guildId: g, side: "self", windowKey: "w:x", userIds: [], evidence: {} }], NOW);
    assert.ok((await issue(member, fg!.id)).ok);
    assert.ok((await issue(left, fg!.id)).ok);
    assert.deepEqual(await issue(u, fg!.id), { ok: false, error: "flag_not_theirs" });
  });

  test("a ban whose transaction rolls back bans nobody; a revoke that rolls back unbans nobody", async () => {
    const u = await makeUser(db);
    const t = NOW.getTime();
    assert.equal(await sessionGate(db, u, 0, t), "ok");
    const [f] = await raiseFlags(db, [{ detector: "bot_stats", subjectKind: "user", subjectId: u, side: "self", windowKey: "w:x", userIds: [u], evidence: {} }], NOW);
    // The commit fails after the whole body ran (a dropped connection, a serialization failure).
    const failing = { ...db, transaction: (fn: (tx: unknown) => Promise<unknown>) => db.transaction(async (tx) => { await fn(tx); throw new Error("commit failed"); }) } as unknown as Db;
    await assert.rejects(issueSanction(failing, ADMIN, { userId: u, kind: "ban", reason: "x", flagId: f!.id, replayWatched: true }, NOW), /commit failed/);
    assert.equal(await sessionGate(db, u, 0, t + 1), "ok", "no phantom ban in this process");
    const real = await issueSanction(db, ADMIN, { userId: u, kind: "ban", reason: "x", flagId: f!.id, replayWatched: true }, NOW);
    assert.ok(real.ok);
    assert.equal(await sessionGate(db, u, 0, t + 2), "banned", "a committed ban applies here at once");
    await assert.rejects(revokeSanction(failing, ADMIN, real.sanction.id, "oops", NOW), /commit failed/);
    assert.equal(await sessionGate(db, u, 0, t + 3), "banned", "no early unban");
  });

  test("an epoch bump inside a transaction is told to the cache only after the commit", async () => {
    const u = await makeUser(db);
    const t = NOW.getTime();
    assert.equal(await sessionGate(db, u, 0, t), "ok");
    await assert.rejects(
      db.transaction(async (tx) => {
        await bumpEpoch(tx, u, { inTx: true });
        throw new Error("rolled back");
      }),
    );
    assert.equal(await sessionGate(db, u, 0, t + 1), "ok", "the rolled-back reset ended nothing");
    const e = await db.transaction((tx) => bumpEpoch(tx, u, { inTx: true }));
    noteEpoch(u, e);
    assert.equal(await sessionGate(db, u, 0, t + 2), "stale");
  });
});

describe("merge and the payout address (Z-6)", () => {
  test("a primary taking the secondary's address after T−14 is an address set now: Z-6 flag, held; before T−14 nothing", async () => {
    const season = (endsAt: number): SeasonInfo => ({ id: "s1", pointsId: "s1", name: "S1", endsAt, preseason: false, startsAt: null, rosterLockAt: null, status: "live" as const, rulesVersion: "", rulesSha256: null });
    for (const [label, endsAt, flagged] of [
      ["after the lock", NOW.getTime() + 5 * DAY, true],
      ["before the lock", NOW.getTime() + 40 * DAY, false],
    ] as const) {
      const p = await makeUser(db);
      const s = await makeUser(db);
      await db.execute(sql`update users set xp = 100 where id = ${p}`);
      const old = new Date(NOW.getTime() - 50 * DAY);
      await db.execute(sql`update users set payout_dest = 'idos:T/9', payout_dest_at = ${old} where id = ${s}`);
      await executeMerge(db, p, s, NOW, season(endsAt));
      const r = await db.execute<{ dest: string; at: Date }>(sql`select payout_dest as dest, payout_dest_at as at from users where id = ${p}`);
      assert.equal(r.rows[0]!.dest, "idos:T/9", label);
      assert.equal(new Date(r.rows[0]!.at).getTime(), NOW.getTime(), `${label}: dated now, not the secondary's old date`);
      const f = await db.execute<{ evidence: { payout_dest: { reason: string; from: string } } }>(sql`
        select evidence from integrity_flags where rule = 'Z-6' and ${p}::uuid = any(user_ids)`);
      assert.equal(f.rows.length, flagged ? 1 : 0, label);
      if (flagged) assert.deepEqual([f.rows[0]!.evidence.payout_dest.reason, f.rows[0]!.evidence.payout_dest.from], ["merge", s]);
      const locks = seasonLocks(season(endsAt));
      assert.equal(locks !== null && NOW.getTime() > locks.walletLockAt, flagged);
    }
  });
});

describe("merge lock on the T−21 roster (GS §5.7, M-8)", () => {
  test("a member who left a top guild after T−21 cannot merge until the payout; one who left before the lock can", async () => {
    await historyTable();
    const leader = await makeUser(db);
    const g = await guild("TOPR", [[leader, "leader"]]);
    // WP-11: the board reads the journal (season_guild_weeks is only the week close's cache).
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('s1', ${g}, ${leader}, 'extract', 'top-guild-seed', 500, 500, '2026-10-12', ${new Date(NOW.getTime() - 20 * DAY)})`);
    const season: SeasonInfo = { id: "s1", pointsId: "s1", name: "S1", endsAt: NOW.getTime() + 10 * DAY, preseason: false, startsAt: null, rosterLockAt: null, status: "live" as const, rulesVersion: "", rulesSha256: null };
    const lockAt = seasonLocks(season)!.rosterLockAt;
    const t = NOW.getTime();
    const late = await makeUser(db);
    await span(late, g, t - 60 * DAY, lockAt + DAY, "left");
    const kicked = await makeUser(db);
    await span(kicked, g, t - 60 * DAY, lockAt + 2 * DAY, "kicked");
    const early = await makeUser(db);
    await span(early, g, t - 60 * DAY, lockAt - DAY, "left");
    for (const u of [late, kicked]) {
      const other = await makeUser(db);
      await assert.rejects(executeMerge(db, u, other, NOW, season), (e: unknown) => e instanceof MergeRefused && e.code === "season_lock");
    }
    await executeMerge(db, early, await makeUser(db), NOW, season);
  });
});

describe("A-7 on WP-12's history (contract: MembershipSpan)", () => {
  test("without the table: current members only, `partial`", async () => {
    await swapHistoryOut();
    const r = asResult(await rosterChurnDetector.run(ctx()));
    assert.equal(r.status, "partial");
    assert.match(r.note!, /guild_member_history missing/);
  });

  test("with it: joins of members who already left, kicks of contributors, a player in GUILDS_PER_SEASON guilds", async () => {
    await historyTable();
    const leader = await makeUser(db);
    const g = await guild("HIS", [[leader, "leader"]]);
    const t = NOW.getTime();
    // JOINS joins inside the window, all of whom left again (the current roster shows none of them).
    for (let i = 0; i < INTEGRITY.A7.JOINS; i++) {
      const u = await makeUser(db);
      await span(u, g, t - 2 * DAY, t - DAY, "left");
    }
    // A contributor kicked within KICK_DAYS.
    const kicked = await makeUser(db);
    await span(kicked, g, t - 40 * DAY, t - 3 * DAY, "kicked");
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week)
      values ('s1', ${g}, ${kicked}, 'extract', 'k1', 50, 50, '2026-09-28')`);
    // A hopper in GUILDS_PER_SEASON guilds.
    const hopper = await makeUser(db);
    for (let k = 0; k < INTEGRITY.A7.GUILDS_PER_SEASON; k++) {
      const gk = await guild(`H${k}`, []);
      await span(hopper, gk, t - (30 - k * 5) * DAY, t - (28 - k * 5) * DAY, "left");
    }
    const r = asResult(await rosterChurnDetector.run(ctx()));
    assert.equal(r.status, "ok", r.note);
    const kinds = r.drafts.map((d) => d.evidence.kind).sort();
    assert.deepEqual(kinds, ["guilds", "joins", "kicks"]);
    assert.deepEqual(r.drafts.find((d) => d.evidence.kind === "kicks")!.evidence.users, [kicked]);
    assert.deepEqual(r.drafts.find((d) => d.evidence.kind === "guilds")!.userIds, [hopper]);
  });

  test("a history table that does not match the contract is an alert, not silence", async () => {
    await swapHistoryOut();
    await db.execute(sql`create table guild_member_history (user_id uuid, guild_id uuid, joined_at timestamptz, left_at timestamptz, reason text)`);
    const r = asResult(await rosterChurnDetector.run(ctx()));
    assert.equal(r.status, "schema_mismatch");
    assert.match(r.note!, /ended_at, end/);
    const alerts: string[] = [];
    const season: SeasonInfo = { id: "s1", pointsId: "s1", name: "S1", endsAt: null, preseason: true, startsAt: null, rosterLockAt: null, status: "preseason" as const, rulesVersion: "", rulesSha256: null };
    await runIntegrity(db, { now: NOW, season, detectors: [rosterChurnDetector], alert: async (x) => void alerts.push(x) });
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /roster_churn schema_mismatch/);
  });
});

describe("A-11: the account's week at ACCOUNT_WEEK_MAX (P-11)", () => {
  test("a week whose counted points reach the ceiling is a bot_stats flag", async () => {
    const u = await makeUser(db);
    const g = randomUUID();
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week) values
      ('s1', ${g}, ${u}, 'extract', 'a', ${SEASON_RULES.ACCOUNT_WEEK_MAX - 100}, ${SEASON_RULES.ACCOUNT_WEEK_MAX - 100}, '2026-10-12'),
      ('s1', ${g}, ${u}, 'boss', 'b', 100, 100, '2026-10-12'),
      ('s0', ${g}, ${u}, 'extract', 'c', 9000, 9000, '2026-10-12')`);
    const drafts = asResult(await botStatsDetector.run(ctx())).drafts;
    assert.equal(drafts.length, 1);
    assert.deepEqual(drafts[0]!.evidence.accountWeekMax, [{ week: "2026-10-12", counted: SEASON_RULES.ACCOUNT_WEEK_MAX, zeroed: 0 }]);
    assert.equal(asResult(await botStatsDetector.run(ctx({ seasonId: "s2" }))).drafts.length, 0, "another season's rows");
  });

  test("season weeks that start on another weekday (S1 from its launch day): the last week is still in the window", async () => {
    // NOW is Wed 2026-10-14; a season started on a Thursday has weeks from Thu 10-08 and Thu 10-01 in the window.
    const u = await makeUser(db);
    const g = randomUUID();
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week) values
      ('s1', ${g}, ${u}, 'extract', 'last', ${SEASON_RULES.ACCOUNT_WEEK_MAX}, ${SEASON_RULES.ACCOUNT_WEEK_MAX}, '2026-10-01'),
      ('s1', ${g}, ${u}, 'extract', 'older', ${SEASON_RULES.ACCOUNT_WEEK_MAX}, ${SEASON_RULES.ACCOUNT_WEEK_MAX}, '2026-09-24')`);
    const drafts = asResult(await botStatsDetector.run(ctx())).drafts;
    assert.deepEqual(drafts.flatMap((d) => (d.evidence.accountWeekMax as Array<{ week: string }>).map((w) => w.week)), ["2026-10-01"]);
  });
});

describe("event rules: the loader registry", () => {
  test("WP-10 registered every rule's loader: ok on its tables; without the loader, loader_missing (an alert)", async () => {
    // WP-10's tables (migration 036) are real: every event rule has its loader, and the rule runs (ok on no data).
    for (const [rule, d] of Object.entries(EVENT_RULE_DATA)) assert.ok(EVENT_LOADERS[rule as keyof typeof EVENT_LOADERS], `${rule}: no loader (${d.owner})`);
    assert.equal(asResult(await coexistDetector.run(ctx())).status, "ok");
    // The registry's contract stays: a table with no loader is loader_missing, and the nightly run alerts.
    const keep = EVENT_LOADERS.coexist;
    delete EVENT_LOADERS.coexist;
    try {
      const r = asResult(await coexistDetector.run(ctx()));
      assert.equal(r.status, "loader_missing");
      assert.match(r.note!, /WP-10/);
      const alerts: string[] = [];
      const season: SeasonInfo = { id: "s1", pointsId: "s1", name: "S1", endsAt: null, preseason: true, startsAt: null, rosterLockAt: null, status: "preseason" as const, rulesVersion: "", rulesSha256: null };
      const run = await runIntegrity(db, { now: NOW, season, detectors: [coexistDetector], alert: async (x) => void alerts.push(x) });
      assert.equal(run.detectors[0]!.status, "loader_missing");
      assert.match(alerts[0] ?? "", /coexist loader_missing/);
    } finally {
      EVENT_LOADERS.coexist = keep;
    }
  });
});

describe("Z-9 sister guilds", () => {
  test("handoff and wallet-root edges across two guilds make a pair; the flag is the season's; WP-16 reads the confirmed ones", async () => {
    const [a1, a2, a3, b1, b2, b3] = await Promise.all(Array.from({ length: 6 }, () => makeUser(db)));
    const gA = await guild("SIA", [[a1!, "leader"], [a2!, "member"], [a3!, "member"]]);
    const gB = await guild("SIB", [[b1!, "leader"], [b2!, "member"], [b3!, "member"]]);
    await upsertLinks(db, [
      { a: a1!, b: b1!, signal: "handoff", detail: "6d", source: "raid_entries" },
      { a: a2!, b: b2!, signal: "handoff", detail: "5d", source: "raid_entries" },
      { a: a3!, b: b3!, signal: "handoff", detail: "7d", source: "raid_entries" },
    ], NOW);
    const run = await sisterPairs(db, { now: NOW, rosterLockAt: null });
    assert.equal(run.roster, "holders", "WP-12's history is there: the score holders, not just current members");
    assert.equal(run.pairs.length, 1);
    assert.equal(run.pairs[0]!.handoffPairs, SEASON_RULES.Z9.HANDOFF_PAIRS);
    assert.equal(run.pairs[0]!.mixedSquadShare, null, "no party_id before WP-8");
    assert.equal(run.pairs[0]!.sister, true);
    const r = asResult(await sisterGuildsDetector.run(ctx()));
    assert.equal(r.status, "partial");
    const [f] = await raiseFlags(db, r.drafts, NOW);
    assert.equal((await getFlag(db, f!.id))!.rule, "Z-9");
    assert.deepEqual(await confirmedSisterPairs(db, "s1"), []);
    await resolveFlag(db, ADMIN, f!.id, "confirmed", "sisters");
    const pairs = await confirmedSisterPairs(db, "s1");
    assert.deepEqual(pairs.map((p) => [...p].sort()), [[gA, gB].sort()]);
  });

  test("mixed squads from WP-8's raid_entries.party_id: the larger of the two guilds' shares", async () => {
    await db.execute(sql`alter table raid_entries add column party_id uuid`);
    const [a1, a2, b1] = await Promise.all(Array.from({ length: 3 }, () => makeUser(db)));
    const gA = await guild("MXA", [[a1!, "leader"], [a2!, "member"]]);
    const gB = await guild("MXB", [[b1!, "leader"]]);
    const entry = (u: string, g: string, match: string, party: string | null) =>
      db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, guild_id, party_id, status, created_at)
        values (${randomUUID()}, ${match}, 1, ${u}, ${g}, ${party}, 'settled', ${new Date(NOW.getTime() - DAY)})`);
    // B's only session is in a squad with A; A has 4 sessions, 1 of them mixed.
    const m1 = randomUUID();
    const p1 = randomUUID();
    await entry(a1!, gA, m1, p1);
    await entry(b1!, gB, m1, p1);
    for (let i = 0; i < 3; i++) await entry(a2!, gA, randomUUID(), null);
    const run = await sisterPairs(db, { now: NOW, rosterLockAt: null });
    const p = run.pairs.find((x) => [x.a, x.b].sort().join() === [gA, gB].sort().join())!;
    assert.equal(p.mixedSquadShare, 1, "B played every session with A");
    assert.equal(p.sister, true);
    assert.ok(!run.notes.some((n) => n.includes("party_id")));
  });

  test("from the roster lock on, the T−21 roster counts: a later joiner is not a member, a later leaver still is", async () => {
    await historyTable();
    const [a1, late, leaver, b1] = await Promise.all(Array.from({ length: 4 }, () => makeUser(db)));
    const lock = NOW.getTime() - 5 * DAY;
    const gA = await guild("RSA", [[a1!, "leader"], [late!, "member"]]);
    const gB = await guild("RSB", [[b1!, "leader"]]);
    await span(a1!, gA, lock - 30 * DAY, null, null);
    await span(late!, gA, lock + DAY, null, null);
    await span(leaver!, gA, lock - 30 * DAY, lock + 2 * DAY, "left");
    await span(b1!, gB, lock - 30 * DAY, null, null);
    await upsertLinks(db, [
      { a: late!, b: b1!, signal: "wallet_root", detail: "ROOTLATE", source: "wallet_roots" },
      { a: leaver!, b: b1!, signal: "wallet_root", detail: "ROOTLEFT", source: "wallet_roots" },
    ], NOW);
    const run = await sisterPairs(db, { now: NOW, rosterLockAt: lock });
    assert.equal(run.roster, "t21");
    const p = run.pairs[0]!;
    assert.equal(p.sharedWalletRoots, 1, "only the roster member's root (the leaver's), not the later joiner's");
    assert.equal(p.sister, true);
  });
});

describe("crowds in the nightly run", () => {
  test("a funder shared by more than REVIEW_FROM accounts is an A-1 link_crowd flag; a confirmed one is a group for Z-7", async () => {
    const F = "FunderCrowd1111111111111111111111111111";
    const users: string[] = [];
    for (let i = 0; i < INTEGRITY.CROWD.REVIEW_FROM + 1; i++) {
      const u = await makeUser(db);
      users.push(u);
      const w = `W${String(i).padStart(3, "0")}${"x".repeat(36)}`;
      await db.execute(sql`update users set wallet_pubkey = ${w} where id = ${u}`);
      await db.execute(sql`insert into wallet_roots (wallet, status, path, root) values (${w}, 'resolved', ${JSON.stringify([{ wallet: F, sig: `s${i}` }])}::jsonb, ${F})`);
    }
    const season: SeasonInfo = { id: "s1", pointsId: "s1", name: "S1", endsAt: null, preseason: true, startsAt: null, rosterLockAt: null, status: "preseason" as const, rulesVersion: "", rulesSha256: null };
    const r = await runIntegrity(db, { now: NOW, season, detectors: [], alert: async () => undefined });
    assert.deepEqual(r.errors, []);
    assert.equal(r.graph?.crowds, 1);
    assert.equal(r.graph?.linked, (users.length * (users.length - 1)) / 2, "its edges still count (GS §8.2: only the whitelist is excluded)");
    const f = await db.execute<{ id: string; n: number }>(sql`select id::text as id, cardinality(user_ids) as n from integrity_flags where detector = 'link_crowd'`);
    assert.equal(f.rows.length, 1);
    assert.equal(Number(f.rows[0]!.n), users.length);
    await resolveFlag(db, ADMIN, Number(f.rows[0]!.id), "confirmed", "one farm");
    const groups = await confirmedCrowds(db, "s1");
    assert.deepEqual(groups.map((g) => [...g].sort()), [[...users].sort()]);
  });
});

describe("A-10: a game server's crash report", () => {
  const signed = (r: unknown, o: { secret?: string } = {}) => {
    const body = JSON.stringify(r);
    const ts = String(NOW.getTime());
    return new Request("http://web/api/integrity/crash", {
      method: "POST",
      headers: { "content-type": "application/json", [HEADERS.GAME_SERVER_TS]: ts, [HEADERS.GAME_SERVER_SIG]: signGameServerBody(o.secret ?? SECRET, ts, body) },
      body,
    });
  };
  test("flags the last sender before the crash once; a wrong signature is refused", async () => {
    const [a, b] = [await makeUser(db), await makeUser(db)];
    const at = NOW.getTime() - 1_000;
    const m = randomUUID();
    const report: CrashReport = {
      server: "gs-1",
      at,
      kind: "process",
      matchId: null,
      error: "RangeError: bad",
      senders: [
        { userId: b, matchId: m, lastAt: at - 300, msgs: 1, type: "inv_drop" },
        { userId: a, matchId: m, lastAt: at - 2_000, msgs: 3, type: "inv_move" },
      ],
    };
    const res = await handleCrashReport(signed(report), db, SECRET, "s1", NOW.getTime());
    assert.equal(res.status, 200);
    const body = (await res.json()) as { flagged: boolean; flagId: number };
    assert.equal(body.flagged, true);
    const f = (await getFlag(db, body.flagId))!;
    assert.deepEqual([f.rule, f.detector, f.userIds], ["A-10", "crash_after_msg", [b]]);
    const again = await handleCrashReport(signed(report), db, SECRET, "s1", NOW.getTime());
    assert.equal(((await again.json()) as { flagId: number }).flagId, body.flagId, "a report posted twice is one flag");
    assert.equal((await handleCrashReport(signed(report, { secret: "x".repeat(28) }), db, SECRET, "s1", NOW.getTime())).status, 401);
    assert.equal((await handleCrashReport(signed({ ...report, senders: [] }), db, SECRET, "s1", NOW.getTime())).status, 400);
  });
});

describe("A-14 in the dossier", () => {
  test("a confirmed flag on the leader and reciprocity with another guild: a sanction against the guild has its grounds", async () => {
    const [l, m1, x] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    const g = await guild("A14", [[l, "leader"], [m1, "member"]]);
    const other = await guild("OTH", [[x, "leader"]]);
    let d = (await guildDossier(db, g, NOW))!;
    assert.deepEqual([d.guildSanction.ok, d.guildSanction.missing], [false, ["involvement", "evidence"]]);
    const [f] = await raiseFlags(db, [{ detector: "bot_stats", subjectKind: "user", subjectId: l, side: "self", windowKey: "w:x", userIds: [l], evidence: {} }], NOW);
    await resolveFlag(db, ADMIN, f!.id, "confirmed", "macro");
    await raiseFlags(db, [{ detector: "pvp_matrix", subjectKind: "guild", subjectId: `${g}:${other}`, side: "self", windowKey: "w:x", userIds: [], guildId: g, evidence: { kind: "mutual" } }], NOW);
    d = (await guildDossier(db, g, NOW))!;
    assert.equal(d.guildSanction.leaderOrOfficer, true);
    assert.deepEqual(d.guildSanction.evidence, ["reciprocity"]);
    assert.equal(d.guildSanction.ok, true);
  });
});
