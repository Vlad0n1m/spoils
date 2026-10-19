/**
 * Integrity against the package's test database (WP-13; lib/inventory/test-db.ts): idempotent flags,
 * the account graph without transitivity, the session gate (epoch, bans within the cache time),
 * sanctions and appeals, session marks, the payout address and its Z-6 hold, the quest-SPOILS faucet
 * through a real iDos payment, quest rewards per device, the nightly run, the invariants, merges.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_13_integrity \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/integrity/integrity-db.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { INTEGRITY, SEASON_RULES } from "@extract/shared";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { checkInvariants } from "../admin/invariants";
import { linksCheck } from "../admin/invariants/links";
import { staffCheck } from "../admin/invariants/staff";
import { MergeRefused, executeMerge } from "../account/merge";
import { resetMergedCache } from "../account/merged";
import type { SeasonInfo } from "../season/config";
import type { SpoilsPayConfig } from "../spoils-pay/config";
import { createIntent, payIntentWithIdos, seasonPool } from "../spoils-pay/ledger";
import type { payLegs } from "../idos/store-pay";
import { faucetShare, questDeviceFree } from "../spoils-pay/faucet";
import { crowdedFunders, findGuild, guildDossier, integrityOverview, listLinks, payoutsView } from "./admin";
import { READ_AUDIT_WINDOW_MS, SYSTEM_ACTOR, auditSeasonRead } from "./audit";
import { getFlag, openFlagCount, raiseFlags, resolveFlag, type FlagDraft } from "./flags";
import { confirmedCrowds } from "./crowds";
import { passiveVictimDrafts } from "./detectors/pvp";
import { areLinked, collectEvidence, linkedAccounts, rebuildGraph, upsertLinks } from "./graph";
import { linkGone, payoutDestOf, setPayoutDest } from "./payout-dest";
import { runIntegrity } from "./run";
import { decideAppeal, fileAppeal, issueSanction, liveSanctionKinds, revokeSanction } from "./sanctions";
import { seasonLocks } from "./season-clock";
import { bumpEpoch, resetSessionGate, sessionGate, stampSession } from "./session-gate";
import { markCrowds, purgeOldMarks, sharedMarks, writeMarks } from "./signals";
import { skewedTrades, tileCoEntries } from "./weak";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));

/** The writer (admin_audit.admin_id is a users FK): a fresh account each test. */
const ADMIN = { id: "", nickname: "vlad" };
const DAY = 86_400_000;
const NOW = new Date("2026-10-14T12:00:00Z");
/** Joined a day before NOW: guild_members.joined_at defaults to the real clock, which passed NOW on 14.10 12:00 UTC. */
const JOINED = new Date(NOW.getTime() - DAY);

beforeEach(async () => {
  await db.execute(sql`truncate table guild_create_orders, season_passes, spoils_pay_splits, spoils_payments, spoils_intents, spoils_season_pool, spoils_grants cascade`);
  await resetDb(db);
  await db.execute(sql`truncate table session_marks, wallet_roots, account_links, integrity_flags, user_sanctions, sanction_appeals, replay_pins, spoils_faucet,
    replays, replay_chunks, admin_audit, player_origin, analytics_exclude, guilds, guild_members, season_points, season_guild_weeks restart identity cascade`);
  resetSessionGate();
  resetMergedCache();
  ADMIN.id = await makeUser(db, `vlad${randomUUID().slice(0, 6)}`);
});

const draft = (o: Partial<FlagDraft> = {}): FlagDraft => ({
  detector: "pass_payer",
  subjectKind: "pair",
  subjectId: "a:b",
  side: "self",
  windowKey: "s:s1",
  userIds: [],
  seasonId: "s1",
  evidence: { n: 1 },
  ...o,
});

describe("flags (GS §8.3)", () => {
  test("idempotent by (rule, subject, window): a repeat merges evidence and accounts, never the admin's status", async () => {
    const u1 = await makeUser(db);
    const u2 = await makeUser(db);
    const [a] = await raiseFlags(db, [draft({ userIds: [u1] })], NOW);
    assert.equal(a!.created, true);
    const [b] = await raiseFlags(db, [draft({ detector: "wallet_root", userIds: [u2], evidence: { root: "R" } })], NOW);
    assert.deepEqual(b, { id: a!.id, created: false, reopened: false });
    let f = (await getFlag(db, a!.id))!;
    assert.equal(f.rule, "A-1");
    assert.deepEqual(Object.keys(f.evidence).sort(), ["pass_payer", "wallet_root"]);
    assert.deepEqual(f.userIds, [u1, u2].sort());
    assert.equal(await openFlagCount(db, [u2]), 1);
    const r = await resolveFlag(db, ADMIN, a!.id, "confirmed", "same person");
    assert.ok(r.ok);
    const audit = await db.execute<{ action: string; target: string }>(sql`select action, target from admin_audit`);
    assert.deepEqual(audit.rows, [{ action: "flag_resolve", target: `flag:${a!.id}` }]);
    await raiseFlags(db, [draft({ evidence: { n: 2 } })], NOW);
    f = (await getFlag(db, a!.id))!;
    assert.equal(f.status, "confirmed", "a re-run does not reopen what the admin closed");
    assert.deepEqual(f.evidence.pass_payer, { n: 2 });
    assert.equal(await openFlagCount(db, [u1, u2]), 0);
    assert.equal((await resolveFlag(db, ADMIN, a!.id, "confirmed", "same person")).ok, false, "unchanged");
  });

  test("a closed flag the run names a NEW account in is open again (a confirmed crowd never takes in a newcomer unseen)", async () => {
    const [u1, u2, u3] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    const crowd = (users: string[]) => draft({ detector: "link_crowd", subjectKind: "group", subjectId: "crowd:dev:dev#abcd", userIds: users, evidence: { accounts: users.length } });
    const [a] = await raiseFlags(db, [crowd([u1, u2])], NOW);
    assert.ok((await resolveFlag(db, ADMIN, a!.id, "confirmed", "one farm")).ok);
    assert.deepEqual(await confirmedCrowds(db, "s1"), [[u1, u2].sort()]);
    // The same accounts again: the admin's decision stands.
    const [same] = await raiseFlags(db, [crowd([u2, u1])], NOW);
    assert.deepEqual(same, { id: a!.id, created: false, reopened: false });
    assert.equal((await getFlag(db, a!.id))!.status, "confirmed");
    // A newcomer: the flag is open for a look, it is no confirmed group meanwhile, and the evidence says why.
    const later = new Date(NOW.getTime() + DAY);
    const [grown] = await raiseFlags(db, [crowd([u1, u2, u3])], later);
    assert.deepEqual(grown, { id: a!.id, created: false, reopened: true });
    const f = (await getFlag(db, a!.id))!;
    assert.equal(f.status, "open");
    assert.equal(f.resolvedAt, null);
    assert.deepEqual(f.userIds, [u1, u2, u3].sort());
    assert.deepEqual((f.evidence.reopened as { was: string; added: string[] }).was, "confirmed");
    assert.deepEqual((f.evidence.reopened as { was: string; added: string[] }).added, [u3]);
    assert.deepEqual(await confirmedCrowds(db, "s1"), []);
    // An open flag that grows is simply merged (nothing to reopen).
    const [again] = await raiseFlags(db, [crowd([await makeUser(db)])], later);
    assert.equal(again!.reopened, false);
  });
});

/** Device marks of `users` on `days` UTC days (same hash): what the device route writes. */
async function sameDevice(users: string[], days: number, kind: "dev" | "visitor" | "ip" = "dev", hash = "h-dev") {
  for (const u of users) for (let d = 0; d < days; d++) await writeMarks(db, u, "s1", [{ kind, hash }], new Date(NOW.getTime() - d * DAY));
}

describe("account graph (GS §8.2): direct pairs only", () => {
  test("A–B by device, B–C by a wallet root: A and C are not linked; visitor alone is a hint", async () => {
    const [a, b, c, d] = [await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db)];
    await sameDevice([a, b], INTEGRITY.DEV_H_MIN_DAYS);
    await db.execute(sql`update users set wallet_pubkey = ${`W-${b}`} where id = ${b}`);
    await db.execute(sql`update users set wallet_pubkey = ${`W-${c}`} where id = ${c}`);
    await db.execute(sql`insert into wallet_roots (wallet, status, path, root) values
      (${`W-${b}`}, 'resolved', ${JSON.stringify([{ wallet: "F1", sig: "s1" }])}::jsonb, 'F1'),
      (${`W-${c}`}, 'resolved', ${JSON.stringify([{ wallet: "F1", sig: "s2" }, { wallet: "F0", sig: "s3" }])}::jsonb, 'F0')`);
    await sameDevice([c, d], 1, "visitor", "h-vis");
    const r = await rebuildGraph(db, NOW);
    assert.equal(r.linked, 2);
    assert.equal(await areLinked(db, a, b), true);
    assert.equal(await areLinked(db, b, c), true);
    assert.equal(await areLinked(db, a, c), false, "no transitivity");
    assert.equal(await areLinked(db, c, d), false, "a shared visitor id weighs 2 < 3");
    assert.deepEqual((await linkedAccounts(db, b)).map((x) => x.userId).sort(), [a, c].sort());
    const cd = await db.execute<{ weight: number }>(sql`select weight from account_links where user_lo = least(${c}::uuid, ${d}::uuid) and user_hi = greatest(${c}::uuid, ${d}::uuid)`);
    assert.equal(Number(cd.rows[0]?.weight), INTEGRITY.SIGNAL_WEIGHT.visitor);
    // A rebuild refreshes, it does not pile evidence up.
    await rebuildGraph(db, new Date(NOW.getTime() + DAY));
    const ab = await db.execute<{ n: number }>(sql`select jsonb_array_length(evidence)::int as n from account_links where linked and (user_lo = ${a} or user_hi = ${a})`);
    assert.equal(Number(ab.rows[0]?.n), 1);
    assert.equal((await checkInvariants(db, [linksCheck])).ok, true);
  });

  test("a wallet that paid another account's purchase links the two (pass_payer)", async () => {
    const a = await makeUser(db);
    const b = await makeUser(db);
    await db.execute(sql`update users set wallet_pubkey = 'PAYERWALLET' where id = ${b}`);
    const intent = randomUUID();
    await db.execute(sql`insert into spoils_intents (id, user_id, reason, ref_id, season_id, amount_base, splits, status, expires_at)
      values (${intent}, ${a}, 'season_pass', 'x', 's1', 1, '[]'::jsonb, 'paid', now())`);
    await db.execute(sql`insert into spoils_payments (intent_id, backend, signature, payer, amount_base) values (${intent}, 'wallet', 'sig1', 'PAYERWALLET', 1)`);
    const ev = await collectEvidence(db, NOW);
    assert.ok(ev.some((e) => e.signal === "pass_payer" && [e.a, e.b].sort().join() === [a, b].sort().join()));
    await rebuildGraph(db, NOW);
    assert.equal(await areLinked(db, a, b), true);
  });

  test("a crowd: its edges count up to CROWD.EDGE_MAX accounts, it is listed from REVIEW_FROM on; above EDGE_MAX no pairs", async () => {
    const users: string[] = [];
    for (let i = 0; i < INTEGRITY.CROWD.REVIEW_FROM + 1; i++) users.push(await makeUser(db));
    for (const u of users) await writeMarks(db, u, "s1", [{ kind: "dev", hash: "crowd" }], NOW);
    const since = new Date(NOW.getTime() - DAY);
    const pairs = await sharedMarks(db, "dev", 1, since);
    assert.equal(pairs.length, (users.length * (users.length - 1)) / 2, "GS §8.2 excludes only the whitelist: a crowd's edges count");
    const crowds = await markCrowds(db, "dev", 1, since);
    assert.equal(crowds.length, 1);
    assert.equal(crowds[0]!.accounts, users.length);
    assert.match(crowds[0]!.label, /^dev#[0-9a-z-]{1,8}$/, "a match label, never the hash itself in full");
    // Above EDGE_MAX: no pairs (marks only — the accounts need not exist for the join).
    await db.execute(sql`
      insert into session_marks (user_id, day, kind, hash, salt)
      select gen_random_uuid(), ${NOW.toISOString().slice(0, 10)}::date, 'dev', 'huge', 's1' from generate_series(1, ${INTEGRITY.CROWD.EDGE_MAX + 1})`);
    const after = await sharedMarks(db, "dev", 1, since);
    assert.equal(after.length, pairs.length, "the huge crowd adds no pairs");
    const big = (await markCrowds(db, "dev", 1, since)).find((c) => c.accounts > INTEGRITY.CROWD.EDGE_MAX);
    assert.ok(big, "but it is listed for the admin");
  });
});

describe("session marks", () => {
  test("one row per account, day, kind and hash (hits count); older than RETENTION_DAYS are purged", async () => {
    const u = await makeUser(db);
    await writeMarks(db, u, "s1", [{ kind: "ip", hash: "x" }], NOW);
    await writeMarks(db, u, "s1", [{ kind: "ip", hash: "x" }], NOW);
    await writeMarks(db, u, "s1", [{ kind: "ip", hash: "y" }], new Date(NOW.getTime() - (INTEGRITY.MARKS.RETENTION_DAYS + 1) * DAY));
    const r = await db.execute<{ hits: number }>(sql`select hits from session_marks where hash = 'x'`);
    assert.equal(Number(r.rows[0]?.hits), 2);
    assert.equal(await purgeOldMarks(db, NOW), 1);
    const left = await db.execute<{ n: number }>(sql`select count(*)::int as n from session_marks`);
    assert.equal(Number(left.rows[0]?.n), 1);
  });
});

describe("session gate (GS §8.4, §8.8)", () => {
  test("Log out everywhere: older sessions are stale, the stamped one is fine", async () => {
    const u = await makeUser(db);
    const t = NOW.getTime();
    assert.equal(await sessionGate(db, u, undefined, t), "ok", "a pre-WP-13 session counts as epoch 0");
    const s: { epoch?: number; authAt?: number } = {};
    await stampSession(db, s, u, t);
    assert.deepEqual(s, { epoch: 0, authAt: t });
    const e = await bumpEpoch(db, u);
    assert.equal(e, 1);
    assert.equal(await sessionGate(db, u, 0, t), "stale");
    assert.equal(await sessionGate(db, u, 1, t), "ok");
  });

  test("a ban blocks within SESSION_CACHE_MS (at once in this process); a revoke lifts it", async () => {
    const u = await makeUser(db);
    const t = NOW.getTime();
    assert.equal(await sessionGate(db, u, 0, t), "ok");
    // Another web instance bans: this one sees it after its cache time.
    await db.execute(sql`insert into user_sanctions (user_id, kind, scope, reason, source) values (${u}, 'ban', 'account', 'bot', 'admin')`);
    assert.equal(await sessionGate(db, u, 0, t + 1_000), "ok", "still cached");
    assert.equal(await sessionGate(db, u, 0, t + INTEGRITY.SESSION_CACHE_MS + 1), "banned");
    // Issued here: at once.
    const v = await makeUser(db);
    const [f] = await raiseFlags(db, [draft({ detector: "bot_stats", subjectKind: "user", subjectId: v, userIds: [v] })], NOW);
    const r = await issueSanction(db, ADMIN, { userId: v, kind: "ban", reason: "A-11", flagId: f!.id, replayWatched: true }, NOW);
    assert.ok(r.ok);
    assert.equal(await sessionGate(db, v, 0, t + INTEGRITY.SESSION_CACHE_MS + 2), "banned");
    assert.ok(r.ok && (await revokeSanction(db, ADMIN, r.sanction.id, "appeal")).ok);
    assert.equal(await sessionGate(db, v, 0, t + INTEGRITY.SESSION_CACHE_MS + 3), "ok");
    // An expired ban does not block.
    const w = await makeUser(db);
    await db.execute(sql`insert into user_sanctions (user_id, kind, scope, reason, source, until) values (${w}, 'ban', 'account', 'x', 'admin', ${new Date(t - 1)})`);
    assert.equal(await sessionGate(db, w, 0, t + 3 * INTEGRITY.SESSION_CACHE_MS), "ok");
  });
});

describe("sanctions and appeals (GS §8.4)", () => {
  test("a season sanction needs a flag and a watched replay; every write is audited", async () => {
    const u = await makeUser(db);
    assert.deepEqual(await issueSanction(db, ADMIN, { userId: u, kind: "no_prize", reason: "Z-7" }, NOW), { ok: false, error: "needs_flag" });
    const [f] = await raiseFlags(db, [draft({ subjectKind: "user", subjectId: u, userIds: [u] })], NOW);
    assert.deepEqual(await issueSanction(db, ADMIN, { userId: u, kind: "no_prize", reason: "Z-7", flagId: f!.id }, NOW), { ok: false, error: "needs_replay" });
    const ok = await issueSanction(db, ADMIN, { userId: u, kind: "no_prize", reason: "Z-7", flagId: f!.id, replayWatched: true, seasonId: "s1" }, NOW);
    assert.ok(ok.ok);
    const chat = await issueSanction(db, ADMIN, { userId: u, kind: "chat_mute", reason: "spam", until: new Date(NOW.getTime() + DAY) }, NOW);
    assert.ok(chat.ok && chat.sanction.scope === "chat");
    assert.deepEqual(await liveSanctionKinds(db, u, NOW), ["chat_mute", "no_prize"]);
    const audit = await db.execute<{ action: string }>(sql`select action from admin_audit order by id`);
    assert.deepEqual(audit.rows.map((r) => r.action), ["sanction_issue", "sanction_issue"]);
  });

  test("one appeal per sanction, by its owner, within APPEAL_MS; granted lifts the sanction", async () => {
    const u = await makeUser(db);
    const other = await makeUser(db);
    const s = await issueSanction(db, ADMIN, { userId: u, kind: "warn", reason: "rude" }, NOW);
    assert.ok(s.ok);
    const id = s.sanction.id;
    assert.deepEqual(await fileAppeal(db, other, id, "not me", NOW), { ok: false, error: "not_yours" });
    assert.deepEqual(await fileAppeal(db, u, id, "  ", NOW), { ok: false, error: "bad_text" });
    assert.deepEqual(await fileAppeal(db, u, id, "x".repeat(SEASON_RULES.BOARD.APPEAL_MAX_CHARS + 1), NOW), { ok: false, error: "bad_text" });
    const a = await fileAppeal(db, u, id, "I was lagging", NOW);
    assert.ok(a.ok);
    assert.deepEqual(await fileAppeal(db, u, id, "again", NOW), { ok: false, error: "already_appealed" });
    assert.ok(a.ok && (await decideAppeal(db, ADMIN, a.appeal.id, "granted", "fair", NOW)).ok);
    assert.deepEqual(await liveSanctionKinds(db, u, NOW), []);
    const late = await issueSanction(db, ADMIN, { userId: u, kind: "strike", reason: "x" }, new Date(NOW.getTime() - SEASON_RULES.APPEAL_MS - 1));
    assert.ok(late.ok);
    assert.deepEqual(await fileAppeal(db, u, late.sanction.id, "please", NOW), { ok: false, error: "too_late" });
  });
});

describe("payout address (Z-6, §8.8)", () => {
  const season = (endsAt: number): SeasonInfo => ({ id: "s1", pointsId: "s1", name: "S1", endsAt, preseason: false, startsAt: null, rosterLockAt: null, status: "live" as const, rulesVersion: "", rulesSha256: null });
  test("needs the linked wallet; set before T−14 nothing is held, after it a Z-6 flag holds the payout", async () => {
    const u = await makeUser(db);
    const early = seasonLocks(season(NOW.getTime() + 30 * DAY));
    assert.deepEqual(await setPayoutDest(db, u, "sol", early, NOW), { ok: false, error: "no_wallet" });
    await db.execute(sql`update users set wallet_pubkey = 'WALLET1', idos_user_id = 'T/1' where id = ${u}`);
    const r = await setPayoutDest(db, u, "sol", early, NOW);
    assert.ok(r.ok && r.changed && !r.flagged && r.dto.dest === "sol:WALLET1" && !r.dto.held);
    const late = seasonLocks(season(NOW.getTime() + 7 * DAY));
    const r2 = await setPayoutDest(db, u, "idos", late, NOW);
    assert.ok(r2.ok && r2.flagged && r2.dto.held);
    const flags = await db.execute<{ rule: string; evidence: { payout_dest: { previous: string; next: string } } }>(sql`select rule, evidence from integrity_flags`);
    assert.equal(flags.rows[0]!.rule, "Z-6");
    assert.deepEqual([flags.rows[0]!.evidence.payout_dest.previous, flags.rows[0]!.evidence.payout_dest.next], ["sol:WALLET1", "idos:T/1"]);
    const same = await setPayoutDest(db, u, "idos", late, NOW);
    assert.ok(same.ok && !same.changed && !same.flagged);
    assert.equal((await payoutDestOf(db, u, null))!.kind, "idos");
  });

  test("the address follows its link: unlinked after T−14 it is cleared with a Z-6 flag; a relinked wallet is not the old address", async () => {
    const u = await makeUser(db);
    const late = seasonLocks(season(NOW.getTime() + 7 * DAY));
    await db.execute(sql`update users set wallet_pubkey = 'WALLET1' where id = ${u}`);
    await db.execute(sql`update users set payout_dest = 'sol:WALLET1', payout_dest_at = ${new Date(NOW.getTime() - 20 * DAY)} where id = ${u}`);
    assert.equal(await linkGone(db, u, late, NOW), false, "still linked: nothing to do");
    assert.equal((await payoutDestOf(db, u, late))!.current, true);
    // Unlinked and another wallet linked (the row as the wallet route leaves it): the copy no longer matches.
    await db.execute(sql`update users set wallet_pubkey = 'WALLET2' where id = ${u}`);
    assert.equal((await payoutDestOf(db, u, late))!.current, false, "WP-16 never pays a stale copy");
    assert.equal(await linkGone(db, u, late, NOW), true);
    const dto = (await payoutDestOf(db, u, late))!;
    assert.deepEqual([dto.dest, dto.current, dto.held], [null, true, true]);
    const f = await db.execute<{ rule: string; evidence: { payout_dest: { previous: string; next: null; reason: string } } }>(sql`select rule, evidence from integrity_flags`);
    assert.equal(f.rows[0]!.rule, "Z-6");
    assert.deepEqual(f.rows[0]!.evidence.payout_dest.previous, "sol:WALLET1");
    assert.equal(f.rows[0]!.evidence.payout_dest.reason, "link_removed");
    // Before T−14 the address is cleared without a flag.
    const v = await makeUser(db);
    await db.execute(sql`update users set payout_dest = 'sol:GONE' where id = ${v}`);
    assert.equal(await linkGone(db, v, seasonLocks(season(NOW.getTime() + 30 * DAY)), NOW), true);
    assert.equal(Number((await db.execute<{ n: number }>(sql`select count(*)::int as n from integrity_flags`)).rows[0]!.n), 1);
  });
});

describe("weak hints (GS §8.2): reviewer hints only", () => {
  test("skewed P2P trades against the template's median (thin markets say nothing); tile co-entries within a minute", async () => {
    const [a, b, c] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    let k = 0;
    const trade = async (seller: string, buyer: string, template: string, price: number, counted = true) => {
      const item = await makeItem(db, { def: "pistol", ownerId: buyer });
      const listing = randomUUID();
      await db.execute(sql`insert into listings (id, item_id, seller_id, template, price_minor, status, expires_at)
        values (${listing}, ${item}, ${seller}, ${template}, ${price}, 'sold', ${new Date(NOW.getTime() + DAY)})`);
      await db.execute(sql`insert into trades (listing_id, item_id, template, rarity, durability, seller_id, buyer_id, price_minor, fee_minor, counted_for_index, at)
        values (${listing}, ${item}, ${template}, 0, 100, ${seller}, ${buyer}, ${price}, 0, ${counted}, ${new Date(NOW.getTime() - ++k * 60_000)})`);
    };
    for (let i = 0; i < INTEGRITY.WEAK.P2P_MEDIAN_MIN; i++) await trade(c, c === b ? a : b, "rifle", 1000);
    await trade(a, b, "rifle", 100, false); // 10 % of the median: a gift between a and b (not counted for the index)
    await trade(b, a, "rifle", 3500, false); // 350 %
    await trade(a, c, "rifle", 900); // normal
    for (let i = 0; i < INTEGRITY.WEAK.P2P_MEDIAN_MIN - 1; i++) await trade(c, b, "rare", 1000);
    await trade(a, b, "rare", 10, false); // too thin a market for a median: nothing
    const t = await skewedTrades(db, [a], NOW);
    assert.deepEqual(t.map((x) => [x.seller, x.buyer, x.ratio]).sort(), [[a, b, 0.1], [b, a, 3.5]].sort());
    assert.ok(t.every((x) => x.medianMinor === "1000"));
    assert.deepEqual(await skewedTrades(db, [], NOW), []);

    // a and b enter the same matches within a minute on TILE_ENTRIES tiles; a and c only once.
    for (let i = 0; i < INTEGRITY.WEAK.TILE_ENTRIES; i++) {
      const m = randomUUID();
      const at = new Date(NOW.getTime() - (i + 1) * 3_600_000);
      await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, status, created_at) values
        (${randomUUID()}, ${m}, 1, ${a}, 'exited', ${at}), (${randomUUID()}, ${m}, 1, ${b}, 'exited', ${new Date(at.getTime() + INTEGRITY.WEAK.TILE_ENTRY_GAP_MS - 1000)})`);
      if (i === 0) await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, status, created_at) values (${randomUUID()}, ${m}, 1, ${c}, 'exited', ${at})`);
    }
    const far = randomUUID();
    await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, status, created_at) values
      (${randomUUID()}, ${far}, 1, ${a}, 'exited', ${NOW}), (${randomUUID()}, ${far}, 1, ${c}, 'exited', ${new Date(NOW.getTime() - INTEGRITY.WEAK.TILE_ENTRY_GAP_MS - 1000)})`);
    const pairs = await tileCoEntries(db, [a], NOW);
    assert.deepEqual(pairs, [{ a: a < b ? a : b, b: a < b ? b : a, tiles: INTEGRITY.WEAK.TILE_ENTRIES }]);
    assert.deepEqual(await tileCoEntries(db, [c], NOW), [], "one co-entry with a, another more than a minute apart");
  });
});

describe("quest SPOILS faucet (GS §8.9)", () => {
  const CFG: SpoilsPayConfig = { mint: "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos", decimals: 6, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rpcUrl: "http://fake", seasonId: "t1", wallets: { owner: "OWNER", pool: "POOL" } };
  const PLAYER = { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) };
  const pay = (async (_p, _orderId, legs) => {
    const total = legs.reduce((s, l) => s + l.spoils, 0);
    return { status: "paid", paid: total, legs: { "1k": { debited: total, ok: true } } };
  }) as typeof payLegs;
  const handlers = { test: async () => ({}) };

  test("the pool gets an iDos spend's share only above the quest SPOILS received", async () => {
    const u = await makeUser(db);
    await db.execute(sql`insert into spoils_grants (grant_id, user_id, idos_user_id, quest_slot, task_slot, day, metric, quest_id, amount_hint, status)
      values ('g1', ${u}, 'i', 3, 0, '2026-10-13', 'm', 'q', 300, 'claimed'), ('g2', ${u}, 'i', 1, 1, '2026-10-13', 'm', 'q', 100, 'failed')`);
    const one = await createIntent(db, { userId: u, reason: "test", refId: "a", spoils: 1000 }, { cfg: CFG, now: () => NOW });
    assert.equal((await payIntentWithIdos(db, u, PLAYER, one.id, { pay, handlers, now: () => NOW })).status, "granted");
    // 1 000 SPOILS, half to the pool = 500; quest SPOILS (300, the failed grant does not count) paid 300 of it → 150 of the pool share move to the owner.
    assert.equal((await seasonPool(db, "t1")).owed, "350");
    const splits = await db.execute<{ kind: string; amount_base: string }>(sql`select kind, amount_base::text from spoils_pay_splits where intent_id = ${one.id} order by idx`);
    assert.deepEqual(splits.rows.map((r) => [r.kind, r.amount_base]), [["owner", "650000000"], ["pool", "350000000"]]);
    const two = await createIntent(db, { userId: u, reason: "test", refId: "b", spoils: 1000 }, { cfg: CFG, now: () => NOW });
    await payIntentWithIdos(db, u, PLAYER, two.id, { pay, handlers, now: () => NOW });
    assert.equal((await seasonPool(db, "t1")).owed, "850", "above the received quest SPOILS the pool gets its full half");
    const f = await db.execute<{ received: string; spent: string; skipped: string }>(sql`
      select received_base::text as received, idos_spent_base::text as spent, pool_skipped_base::text as skipped from spoils_faucet where user_id = ${u}`);
    assert.deepEqual(f.rows[0], { received: "300000000", spent: "2000000000", skipped: "150000000" });
  });

  test("quest SPOILS cover one spend once, across seasons: spent in S1 they do not cover S2 again; hoarded they still do", async () => {
    const S2: SpoilsPayConfig = { ...CFG, seasonId: "t2" };
    const u = await makeUser(db);
    await db.execute(sql`insert into spoils_grants (grant_id, user_id, idos_user_id, quest_slot, task_slot, day, metric, quest_id, amount_hint, status)
      values ('h1', ${u}, 'i', 3, 0, '2026-10-13', 'm', 'q', 300, 'claimed')`);
    const a = await createIntent(db, { userId: u, reason: "test", refId: "s1a", spoils: 1000 }, { cfg: CFG, now: () => NOW });
    await payIntentWithIdos(db, u, PLAYER, a.id, { pay, handlers, now: () => NOW });
    assert.equal((await seasonPool(db, "t1")).owed, "350", "S1: 300 of 1 000 paid by quest SPOILS");
    const b = await createIntent(db, { userId: u, reason: "test", refId: "s2a", spoils: 1000 }, { cfg: S2, now: () => NOW });
    await payIntentWithIdos(db, u, PLAYER, b.id, { pay, handlers, now: () => NOW });
    assert.equal((await seasonPool(db, "t2")).owed, "500", "S2: the S1-spent quest SPOILS cover nothing again — the pool gets its half");
    // Another account hoards its quest SPOILS through S1 (no iDos spend there) and spends them in S2: still covered.
    const h = await makeUser(db);
    await db.execute(sql`insert into spoils_grants (grant_id, user_id, idos_user_id, quest_slot, task_slot, day, metric, quest_id, amount_hint, status)
      values ('h2', ${h}, 'j', 3, 0, '2026-10-13', 'm', 'q', 400, 'claimed')`);
    const c = await createIntent(db, { userId: h, reason: "test", refId: "s2h", spoils: 1000 }, { cfg: S2, now: () => NOW });
    await payIntentWithIdos(db, h, { ...PLAYER, userId: "idos_2" }, c.id, { pay, handlers, now: () => NOW });
    assert.equal((await seasonPool(db, "t2")).owed, "800", "S2: +300 (400 of 1 000 covered: 200 of its 500 pool share skipped)");
    const f = await db.execute<{ season_id: string; spent: string; skipped: string }>(sql`
      select season_id, idos_spent_base::text as spent, pool_skipped_base::text as skipped from spoils_faucet where user_id = ${u} order by season_id`);
    assert.deepEqual(f.rows, [{ season_id: "t1", spent: "1000000000", skipped: "150000000" }, { season_id: "t2", spent: "1000000000", skipped: "0" }]);
  });

  test("a wallet payment never changes: the splits come back as they were", async () => {
    const it = { user_id: randomUUID(), season_id: "t1", amount_base: "1000", splits: [{ kind: "pool" as const, wallet: "P", bps: 10000, amount: "1000" }] };
    const out = await db.transaction((tx) => faucetShare(tx, it, "wallet", NOW));
    assert.equal(out, it.splits);
  });

  test("quest rewards: one account per device a day (only while marks exist)", async () => {
    const a = await makeUser(db);
    const b = await makeUser(db);
    const day = NOW.toISOString().slice(0, 10);
    assert.equal(await questDeviceFree(db, a, day), true, "no marks: no limit");
    await writeMarks(db, a, "s1", [{ kind: "dev", hash: "phone" }], NOW);
    await writeMarks(db, b, "s1", [{ kind: "dev", hash: "phone" }], NOW);
    assert.equal(await questDeviceFree(db, a, day), true, "nobody on the device got one yet");
    await db.execute(sql`insert into spoils_grants (grant_id, user_id, idos_user_id, quest_slot, task_slot, day, metric, quest_id, amount_hint)
      values ('gb', ${b}, 'i', 1, 0, ${day}::date, 'm', 'q', 100)`);
    assert.equal(await questDeviceFree(db, a, day), false);
    assert.equal(await questDeviceFree(db, b, day), true, "the account that has it keeps its ranks");
  });
});

describe("nightly run, invariants", () => {
  test("detectors raise flags once (a second run creates none), pin the flagged accounts' replays, alert", async () => {
    const [a, b] = [await makeUser(db), await makeUser(db)];
    await sameDevice([a, b], INTEGRITY.DEV_H_MIN_DAYS);
    const match = randomUUID();
    await db.execute(sql`insert into replays (match_id, cycle_id, shard, map_id, started_at) values (${match}, 1, 0, 'steppe', ${NOW})`);
    await db.execute(sql`insert into raids (match_id, mode, map_id, match_seed, ends_at) values (${match}, 'live', 'steppe', 1, ${NOW})`);
    await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, created_at) values (${randomUUID()}, ${match}, 1, ${a}, ${NOW})`);
    const alerts: string[] = [];
    const season: SeasonInfo = { id: "s1", pointsId: "s1", name: "S1", endsAt: null, preseason: true, startsAt: null, rosterLockAt: null, status: "preseason" as const, rulesVersion: "", rulesSha256: null };
    const r1 = await runIntegrity(db, { now: NOW, season, alert: async (t) => void alerts.push(t) });
    assert.equal(r1.ok, true, r1.errors.join("; "));
    assert.equal(r1.graph?.linked, 1);
    assert.equal(r1.detectors.find((d) => d.name === "alt_link")?.created, 1);
    assert.equal(r1.detectors.find((d) => d.name === "sparring")?.status, "ok", "event rules read WP-10's tables (migration 036)");
    assert.equal(r1.detectors.find((d) => d.name === "roster_churn")?.status, "ok", "WP-12's history (migration 038) is read");
    assert.equal(r1.pins.flags, 1);
    const pin = await db.execute<{ reason: string }>(sql`select reason from replay_pins where match_id = ${match}`);
    assert.deepEqual(pin.rows, [{ reason: "flag" }]);
    assert.equal(alerts.length, 1);
    const r2 = await runIntegrity(db, { now: new Date(NOW.getTime() + 3_600_000), season, alert: async (t) => void alerts.push(t) });
    assert.equal(r2.detectors.reduce((n, d) => n + d.created, 0), 0);
    assert.equal(alerts.length, 1, `no new flags, no alert: ${alerts.join(" | ")}`);
  });

  test("links and staff invariants catch a hand-made link and points of staff's alts", async () => {
    const [a, b] = [await makeUser(db), await makeUser(db)];
    const [lo, hi] = a < b ? [a, b] : [b, a];
    await upsertLinks(db, [{ a, b, signal: "dev_h", detail: "2d", source: "test" }], NOW);
    assert.equal((await checkInvariants(db, [linksCheck, staffCheck])).ok, true);
    await db.execute(sql`update account_links set weight = 9 where user_lo = ${lo}`);
    const bad = await checkInvariants(db, [linksCheck]);
    assert.equal(bad.checks[0]!.count, 1);
    assert.deepEqual(bad.checks[0]!.sample, [`${lo}:${hi}`]);
    await db.execute(sql`update account_links set weight = 3 where user_lo = ${lo}`);
    await db.execute(sql`update users set role = 'admin' where id = ${a}`);
    const g = randomUUID();
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week) values ('s1', ${g}, ${b}, 'extract', 'e1', 10, 10, '2026-10-12')`);
    const staff = await checkInvariants(db, [staffCheck]);
    assert.equal(staff.checks[0]!.count, 1, "the admin's linked account earned season points");
    await db.execute(sql`update season_points set season_id = 's0'`);
    assert.equal((await checkInvariants(db, [staffCheck])).ok, true, "the preseason has no prizes");
  });
});

describe("merges (GS §5.7)", () => {
  test("refused while a flag is open; then sanctions, the faucet and the payout address follow, and the pair stays linked", async () => {
    const p = await makeUser(db, `p${Date.now() % 100000}`);
    const s = await makeUser(db, `s${Date.now() % 100000}`);
    await db.execute(sql`update users set xp = 100 where id = ${p}`);
    const [f] = await raiseFlags(db, [draft({ detector: "bot_stats", subjectKind: "user", subjectId: s, userIds: [s] })], NOW);
    await assert.rejects(executeMerge(db, p, s, NOW), (e: unknown) => e instanceof MergeRefused && e.code === "open_flags");
    await resolveFlag(db, SYSTEM_ACTOR, f!.id, "dismissed", "ok");
    await db.execute(sql`insert into user_sanctions (user_id, kind, scope, reason, source) values (${s}, 'chat_mute', 'chat', 'spam', 'admin')`);
    await db.execute(sql`insert into spoils_faucet (user_id, season_id, received_base, idos_spent_base) values (${s}, 's1', 100, 50), (${p}, 's1', 10, 0)`);
    await db.execute(sql`update users set payout_dest = 'sol:SECWALLET', payout_dest_at = ${NOW} where id = ${s}`);
    await executeMerge(db, p, s, NOW);
    assert.deepEqual(await liveSanctionKinds(db, p, NOW), ["chat_mute"], "a merge never washes a sanction off");
    assert.equal(await areLinked(db, p, s), true, "the secondary stays a node, linked to the primary");
    const fa = await db.execute<{ r: string; s: string }>(sql`select received_base::text as r, idos_spent_base::text as s from spoils_faucet where user_id = ${p}`);
    assert.deepEqual(fa.rows[0], { r: "110", s: "50" });
    const u = await db.execute<{ id: string; payout_dest: string | null; session_epoch: number }>(sql`select id, payout_dest, session_epoch from users where id in (${p}, ${s})`);
    const byId = new Map(u.rows.map((x) => [x.id, x]));
    assert.equal(byId.get(p)!.payout_dest, "sol:SECWALLET");
    assert.equal(byId.get(s)!.payout_dest, null);
    assert.equal(Number(byId.get(s)!.session_epoch), 1);
  });

  test("members of a top guild cannot merge from the roster lock until the payout", async () => {
    const p = await makeUser(db);
    const s = await makeUser(db);
    const g = randomUUID();
    await db.execute(sql`insert into guilds (id, name, tag, created_by) values (${g}, 'Top Dogs', 'TOP', ${p})`);
    // Joined before the roster lock (T−21 = NOW − 11 d): from the lock on the v1 board counts the T−21 roster only (M-8).
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${p}, ${g}, 'leader', ${new Date(NOW.getTime() - 20 * DAY)})`);
    // WP-11: the board reads the journal (season_guild_weeks is only the week close's cache).
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('s1', ${g}, ${p}, 'extract', 'top-guild-seed', 500, 500, '2026-10-12', ${new Date(NOW.getTime() - 20 * DAY)})`);
    const locked: SeasonInfo = { id: "s1", pointsId: "s1", name: "S1", endsAt: NOW.getTime() + 10 * DAY, preseason: false, startsAt: null, rosterLockAt: null, status: "live" as const, rulesVersion: "", rulesSha256: null };
    await assert.rejects(executeMerge(db, p, s, NOW, locked), (e: unknown) => e instanceof MergeRefused && e.code === "season_lock");
    const before: SeasonInfo = { ...locked, endsAt: NOW.getTime() + 40 * DAY };
    await executeMerge(db, p, s, NOW, before);
  });
});

describe("feeding a rival (GS §8.1, A-2 / A-14)", () => {
  test("a confirmed passive_victim flag hangs on the victim: the killers' merges stay open and their guild gains no confirmed members", async () => {
    const victim = await makeUser(db);
    const killers = [await makeUser(db), await makeUser(db), await makeUser(db)];
    const g = randomUUID();
    await db.execute(sql`insert into guilds (id, name, tag) values (${g}, 'Rivals', 'RIV')`);
    for (const [i, k] of killers.entries()) await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${k}, ${g}, ${i === 0 ? "leader" : "member"}, ${JOINED})`);
    const kills = killers.flatMap((k) =>
      Array.from({ length: INTEGRITY.A5.PER_PAIR_WEEK }, () => ({ killerId: k, victimId: victim, killerGuild: g, victimGuild: null, victimShots: 0, victimDmg: 0 })),
    );
    const [f] = await raiseFlags(db, passiveVictimDrafts(kills, "w:2026-10-12", "s1"), NOW);
    assert.ok((await resolveFlag(db, ADMIN, f!.id, "confirmed", "an alt fed them")).ok);
    assert.equal(await openFlagCount(db, killers), 0);
    const d = (await guildDossier(db, g, NOW))!;
    assert.equal(d.guildSanction.confirmedMembers, 0);
    assert.equal(d.guildSanction.leaderOrOfficer, false);
    assert.equal(d.guildSanction.ok, false, "alts dying to a rival never cost it its place");
  });
});

describe("/admin/integrity reads", () => {
  test("overview, links, a guild dossier (members, links out of the guild, sisters, weak hints), payouts", async () => {
    const [a, b, c] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    const g1 = randomUUID();
    const g2 = randomUUID();
    await db.execute(sql`insert into guilds (id, name, tag) values (${g1}, 'Alpha Wolves', 'ALW'), (${g2}, 'Beta Wolves', 'BEW')`);
    // Joined before NOW: with WP-12's history the roster is the score holders at NOW.
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${a}, ${g1}, 'leader', ${JOINED}), (${b}, ${g1}, 'member', ${JOINED}), (${c}, ${g2}, 'leader', ${JOINED})`);
    await upsertLinks(db, [
      { a, b: c, signal: "handoff", detail: "6d", source: "raid_entries" },
      { a, b: c, signal: "wallet_root", detail: "ROOT1", source: "wallet_roots" },
    ], NOW);
    await sameDevice([a, b], INTEGRITY.WEAK.IP_H_MIN_DAYS, "ip", "net1");
    await raiseFlags(db, [draft({ subjectKind: "guild", subjectId: g1, guildId: g1, userIds: [a] })], NOW);
    const ov = await integrityOverview(db);
    assert.equal(ov.linkedPairs, 1);
    assert.equal(ov.openFlags.reduce((n, r) => n + r.n, 0), 1);
    assert.equal((await listLinks(db, { userId: a }))[0]!.signals.join(), "handoff,wallet_root");
    assert.deepEqual(await crowdedFunders(db), []);
    assert.deepEqual(await findGuild(db, "alw"), { id: g1, tag: "ALW" });
    const d = (await guildDossier(db, g1, NOW))!;
    assert.deepEqual(d.members.map((m) => m.userId).sort(), [a, b].sort());
    const la = d.members.find((m) => m.userId === a)!;
    assert.equal(la.links[0]!.guildTag, "BEW");
    assert.equal(la.links[0]!.sameGuild, false);
    assert.deepEqual(d.sisters.map((x) => [x.tag, x.handoffPairs, x.sharedWalletRoots, x.sister]), [["BEW", 1, 1, true]]);
    assert.equal(d.weakIp.length, 1, "one network shared ≥ IP_H_MIN_DAYS days — a hint only");
    assert.equal(d.flags.length, 1);
    const p = await payoutsView(db, { id: "t1" });
    assert.equal(p.faucet.poolFromIdos, "0");
    assert.equal(p.destinations.none >= 3, true);
    // A dossier read while a season runs is journaled (GS §5.8); after the season ends it is not.
    const open = { id: "s1", pointsId: "s1", name: "S1", endsAt: null, preseason: true, startsAt: null, rosterLockAt: null, status: "preseason" as const, rulesVersion: "", rulesSha256: null };
    assert.equal(await auditSeasonRead(db, ADMIN, `guild:${g1}`, open, NOW), true);
    assert.equal(await auditSeasonRead(db, ADMIN, `guild:${g1}`, { id: "s1", pointsId: "s1", name: "S1", endsAt: NOW.getTime() - 1, preseason: false, startsAt: null, rosterLockAt: null, status: "live" as const, rulesVersion: "", rulesSha256: null }, NOW), false);
    // One row per viewing: the same admin and target again within READ_AUDIT_WINDOW_MS (a live replay's poll,
    // its chunk loads) writes nothing; another target, another admin or a later viewing writes again.
    const replay = `replay:${randomUUID()}`;
    for (let i = 0; i < 5; i++) await auditSeasonRead(db, ADMIN, replay, open, new Date(NOW.getTime() + i * 1000));
    assert.equal(await auditSeasonRead(db, ADMIN, `guild:${g1}`, open, new Date(NOW.getTime() + 60_000)), false);
    const other = { id: await makeUser(db, `oth${randomUUID().slice(0, 6)}`), nickname: "other" };
    assert.equal(await auditSeasonRead(db, other, replay, open, new Date(NOW.getTime() + 2000)), true);
    assert.equal(await auditSeasonRead(db, ADMIN, replay, open, new Date(NOW.getTime() + READ_AUDIT_WINDOW_MS + 5000)), true);
    const rows = await db.execute<{ action: string; admin_nickname: string }>(sql`select action, admin_nickname from admin_audit order by id`);
    assert.deepEqual(rows.rows.map((r) => [r.action, r.admin_nickname]), [["dossier_read", ADMIN.nickname], ["replay_read", ADMIN.nickname], ["replay_read", other.nickname], ["replay_read", ADMIN.nickname]]);
  });
});
