/**
 * Season end, payouts and prize NFTs (WP-16, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md §7) against the
 * package's test database (inventory/test-db.ts; schema from db:push — migration 041 itself runs on a rolled-back
 * copy). The plan's tests:
 *   - the manifest is deterministic (built twice, the same hash; key order does not matter; the journal moves it);
 *   - the sum paid never exceeds the fund (paid + every unallocated line = the fund, a property over funds);
 *   - the cap, the shares of leavers after T−21 and the rounding are separate lines;
 *   - payouts are unique; a repeat Final writes nothing; a repeat batch never pays twice;
 *   - a recipient with P_u = 0 gets the NFT and 0 SPOILS;
 *   - GS §9.6 to SPOILS: 16 candidates, 15 recipients and 15 NFTs, shares 37 000 and 2 500, the leader capped at
 *     125 000 with 30 000 to the next pool.
 * Plus: the Z-6 holds (an open flag, a destination off its link, a wallet changed after T−14 keeps the share, no
 * wallet → returned after 30 days, a wallet linked after T−14 → the manual check, also when it is re-linked between
 * the Final, the approval and the batch; holds that wait for Vlad never expire, he returns a row by hand); the NFT to
 * the linked wallet (SPOILS to iDos); a sent row only with THE batch transaction as proof (an unrelated, altered or
 * other-transaction signature refused, rows never batched refused; the fake cluster renders the built transactions,
 * payout-test-chain.ts); the review (checklist, its data hints, Z-9, A-14, the Provisional and Final gates, open
 * appeals, the draft never rewritten over a Provisional or a Final, the Final re-reading the checklist); the Final's
 * writes (season row, changelog, prize tags); an expired batch checked on chain before a rebuild (SPOILS memo, NFT
 * asset, a forged memo is no landing, a lookup that fails); what a season leaves unpaid carried into the next fund
 * once; a full guild (24 seats + 3 kicked with the right, M-5) through the manifest, the NFT and SPOILS batches and
 * the proofs; places 4–10 cosmetics (a title per season); the public results (no wallet, every ended season by
 * `?season=`, the NFT links to its season); the cron; the invariants with planted breaks; the routes; migration 041;
 * the replays as evidence (the nightly pins on the season's own weeks, the Final releasing those of guilds outside its
 * top 10, item 7's sessions picked among kept replays, linked and pinned, ✓ without one needs a note), item 4 per week
 * against reviewWeekTop, and the recipient's own prize status (what it waits for and until when).
 * The pure proof on real devnet transactions and the 3 × 27 mint batch: payouts-proof.test.ts.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_16_payouts \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/season/payouts.test.ts
 */
process.env.SPOILS_SEASON_ID = "s1";
delete process.env.SPOILS_SEASON_END;
delete process.env.SPOILS_PRESEASON;
process.env.SESSION_SECRET ??= "wp16-payouts-test-session-secret-0123456789";
process.env.CRON_SECRET ??= "wp16-cron-secret-0123456789";
process.env.GAME_SERVER_HMAC_SECRET ??= "wp16-payouts-test-hmac-secret-0123456789";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { PoolClient } from "pg";
import { sql } from "drizzle-orm";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { INTEGRITY, SEASON_RULES, canonicalJson } from "@extract/shared";
import { TEST_DATABASE_URL, closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { linkGone, payoutDestLocks, setPayoutDest } from "../integrity/payout-dest";
import { seasonLocks } from "../integrity/season-clock";
import { listSeasons, resetSeasonCache, type SeasonInfo } from "./config";
import { endedSeasons, expirePayouts, finalizeSeason, fundCarry, fundSnapshot, goProvisional, nftMetadata, resultsSeason, runSeasonFinal, seasonResultsView, seasonWeekDates, storedManifest } from "./final";
import { myPrizes } from "./my-prizes";
import { MergeRefused, executeMerge } from "../account/merge";
import { pinReplay, releaseWeeklyPins, weeklyPinRef } from "../integrity/replay-pins";
import { lastFullSeasonWeek, lastFullWeek, runIntegrity, weeklyPinTargets } from "../integrity/run";
import {
  EXPIRY_MARGIN_BLOCKS,
  TX_MAX_BYTES,
  approvePayouts,
  batchMemo,
  buildManifest,
  buildManifestTwice,
  buildNftBatch,
  buildSpoilsBatch,
  manifestSha256,
  recheckHolds,
  reconcileBatches,
  recordSent,
  returnPayout,
  seasonCosmeticId,
  seasonPayouts,
  setPayoutHold,
  type BatchLanding,
  type ExpiredBatch,
  type Manifest,
  type PayoutChain,
} from "./payout";
import { applySisterRule, endTimeline, markReviewCheck, redraftResults, removeGuild, restoreGuild, reviewState, writeDraftResults } from "./review";
import { explorerCluster, memosOf, rpcLabel, txExplorerUrl } from "./payout-route";
import { fakeChain, landedTx } from "./payout-test-chain";
import { CORE_PROGRAM_ID } from "../prizes/nft";
import { ataAddress } from "../spoils-pay/tx";
import { payoutsManifestCheck, nftMintsCheck } from "../admin/invariants/payouts";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds, guild_members, season_guild_weeks, account_links, integrity_flags, user_sanctions, sanction_appeals,
    analytics_exclude, admin_audit, season_passes, spoils_intents, spoils_pay_splits, pass_unlocks, replays, replay_chunks, replay_pins restart identity cascade`);
});

const H = 3_600_000;
const DAY = 24 * H;
const WEEK = 7 * DAY;
/** Season 1: 100 days from 00:00 UTC (prizeEligible's schedule assumes the book's length). */
const START = Date.UTC(2026, 4, 4);
const END = START + SEASON_RULES.LENGTH_DAYS * DAY;
const LOCK = END - SEASON_RULES.ROSTER_LOCK_DAYS * DAY;
const WLOCK = END - SEASON_RULES.WALLET_LOCK_DAYS * DAY;
const T = endTimeline({ endsAt: END })!;
const SPOILS = 1_000_000n;
const inWeek = (no: number, plus = 0) => START + (no - 1) * WEEK + 3 * DAY + plus;

let admin: { id: string; nickname: string };

async function seasonRow(): Promise<SeasonInfo> {
  await db.execute(sql`
    insert into seasons (id, name, starts_at, ends_at, rules_version, roster_lock_at, status)
    values ('s1', 'Season 1 — Founders', ${new Date(START)}, ${new Date(END)}, '1.0-draft', ${new Date(LOCK)}, 'live')`);
  resetSeasonCache();
  admin = { id: (await makeUser(db, `vlad${randomUUID().slice(0, 6)}`)).toLowerCase(), nickname: "vlad" };
  return (await listSeasons(db)).find((s) => s.pointsId === "s1")!;
}

const wallet = () => Keypair.generate().publicKey.toBase58();

async function user(level = 10): Promise<string> {
  const id = (await makeUser(db, `p${randomUUID().slice(0, 8)}`)).toLowerCase();
  await db.execute(sql`update users set level = ${level}, created_at = ${new Date(START - 30 * DAY)} where id = ${id}::uuid`);
  return id;
}

/** A Solana wallet linked and set as the payout destination at `at`. */
async function withWallet(u: string, at = START + DAY): Promise<string> {
  const w = wallet();
  await db.execute(sql`update users set wallet_pubkey = ${w}, wallet_linked_at = ${new Date(at)}, payout_dest = ${`sol:${w}`}, payout_dest_at = ${new Date(at)} where id = ${u}::uuid`);
  return w;
}

/** A Solana wallet linked at `at` (Sign-In with Solana), not set as the payout destination. */
async function linkWallet(u: string, at: number): Promise<string> {
  const w = wallet();
  await db.execute(sql`update users set wallet_pubkey = ${w}, wallet_linked_at = ${new Date(at)} where id = ${u}::uuid`);
  return w;
}

/** An iDos account linked and set as the payout destination at `at` (SPOILS only). */
async function withIdos(u: string, at = START + DAY): Promise<string> {
  const id = `idos-${randomUUID().slice(0, 12)}`;
  await db.execute(sql`update users set idos_user_id = ${id}, payout_dest = ${`idos:${id}`}, payout_dest_at = ${new Date(at)} where id = ${u}::uuid`);
  return id;
}

async function pass(u: string, at = START - DAY): Promise<void> {
  await db.execute(sql`insert into season_passes (season_id, user_id, created_at) values ('s1', ${u}::uuid, ${new Date(at)})`);
}

/** Z-3: `n` sessions of 8+ min in the season, the first `extracts` of them extracts. */
async function sessions(u: string, n: number = SEASON_RULES.Z.MIN_SESSIONS, extracts: number = SEASON_RULES.Z.MIN_EXTRACTS): Promise<void> {
  for (let k = 0; k < n; k++) {
    await db.execute(sql`insert into raid_exits (entry_id, match_id, user_id, exit, report, at, on_map_ms)
      values (${randomUUID()}::uuid, ${randomUUID()}::uuid, ${u}::uuid, ${k < extracts ? "extract" : "dead"}, '{}'::jsonb, ${new Date(START + 5 * DAY + k * H)}, ${SEASON_RULES.MIN_SESSION_MS})`);
  }
}

/** A member who passes Z-1…Z-6: pass before the start, level 10, the sessions, a wallet before T−14. */
async function eligible(o: { passAt?: number; walletAt?: number | null; sessions?: number } = {}): Promise<{ id: string; wallet: string | null }> {
  const u = await user();
  await pass(u, o.passAt ?? START - DAY);
  const w = o.walletAt === null ? null : await withWallet(u, o.walletAt ?? START + DAY);
  await sessions(u, o.sessions ?? SEASON_RULES.Z.MIN_SESSIONS);
  return { id: u, wallet: w };
}

/** A guild whose members joined `joined` (history rows too: tenure, holders). */
async function guild(tag: string, members: readonly string[], joined = START - 10 * DAY): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${members[0] ?? null}::uuid, ${new Date(joined - DAY)})`);
  for (const [i, m] of members.entries()) {
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${m}::uuid, ${id}::uuid, ${i === 0 ? "leader" : "member"}, ${new Date(joined)})`);
    await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at) values (${m}::uuid, ${id}::uuid, ${new Date(joined)})`);
  }
  return id;
}

/** Journal rows: `points` of `u` in guild g spread over `weeks` (mid-week; the remainder in the first). */
async function earn(u: string, g: string, points: number, weeks: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], at?: number): Promise<void> {
  const each = Math.floor(points / weeks.length);
  const rows = weeks.map((w, k) => ({ at: at ?? inWeek(w, k), points: each + (k === 0 ? points - each * weeks.length : 0) })).filter((r) => r.points > 0);
  for (const r of rows) {
    const weekNo = Math.floor((r.at - START) / WEEK) + 1;
    const week = new Date(START + (weekNo - 1) * WEEK).toISOString().slice(0, 10);
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('s1', ${g}::uuid, ${u}::uuid, 'extract', ${randomUUID()}, ${r.points}, ${r.points}, ${week}::date, ${new Date(r.at)})`);
  }
}

/** Every item of every placed guild's checklist marked ok. */
async function reviewAll(s: SeasonInfo, at: number): Promise<void> {
  const st = await reviewState(db, s, at);
  // Item 7 with no replay left to watch takes a note (review.ts `no_replays`): the guilds here mostly have none.
  for (const g of st.guilds) {
    for (const c of g.checks) {
      const note = c.key === "replays" ? "watched what is left" : undefined;
      assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: g.guildId, check: c.key, ok: true, note }, new Date(at)), { ok: true });
    }
  }
}

/** Draft → checklist → Provisional (T+5 d) → Final (T+8 d + 1 h) with `fund` SPOILS added to the snapshot. */
async function toFinal(s: SeasonInfo, fund: bigint): Promise<{ sha256: string; payouts: number }> {
  await db.transaction((tx) => writeDraftResults(tx, s, new Date(T.draftAt)));
  await reviewAll(s, T.draftAt + H);
  const p = await goProvisional(db, admin, s, new Date(T.provisionalAt));
  assert.ok(p.ok, JSON.stringify(p));
  const f = await finalizeSeason(db, admin, s, { fundExtraBase: fund, reason: "seed" }, new Date(T.finalAt + H));
  assert.ok(f.ok && !f.existed, JSON.stringify(f));
  return { sha256: f.sha256, payouts: f.payouts };
}

/** A distinct base58 test signature per (prefix, k): 88 characters. */
const B58 = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const sigOf = (prefix: string, k: number) => `${prefix}${B58[k % B58.length]}`.repeat(44);

const spoilsOf = (m: Manifest, u: string) => m.lines.find((l) => l.kind === "spoils" && l.userId === u);
const un = (m: Manifest, place: number, reason: string) => BigInt(m.unallocated.find((x) => x.place === place && x.reason === reason)?.amount ?? "0");

describe("the manifest (GS §7.3, §7.5)", () => {
  test("GS §9.6 to SPOILS: 15 recipients of 16 candidates, 15 gold NFTs, 37 000 and 2 500, the leader capped at 125 000", async () => {
    const s = await seasonRow();
    const leader = await eligible();
    const m5180 = await eligible();
    const late = await eligible({ passAt: END - 10 * DAY });
    const short = await eligible({ sessions: SEASON_RULES.Z.MIN_SESSIONS - 1 });
    const rest = [];
    for (let k = 0; k < 12; k++) rest.push(await eligible());
    const g = await guild("IW", [leader.id, m5180.id, late.id, short.id, ...rest.map((r) => r.id)]);
    await earn(leader.id, g, 21_700);
    await earn(m5180.id, g, 5_180);
    await earn(short.id, g, 1_000);
    for (const [k, r] of rest.entries()) await earn(r.id, g, k < 10 ? 3_563 : 3_570);
    await earn(late.id, g, 500, [2]); // before the pass: not in P_u (Z-1)
    await earn(late.id, g, 350, [14], END - 5 * DAY); // after the pass
    const fund = 1_000_000n * SPOILS;
    const m = await buildManifest(db, s, { fundBase: fund, now: T.finalAt });
    const nft = m.lines.filter((l) => l.kind === "nft");
    assert.equal(nft.length, 15, "every recipient but the one short of Z-3");
    assert.ok(nft.every((l) => l.tier === "gold" && l.place === 1));
    assert.ok(!m.lines.some((l) => l.userId === short.id), "Z-3: 9 sessions — no right, no NFT");
    assert.equal(m.places[0]!.sg, (500_000n * SPOILS).toString());
    assert.equal(spoilsOf(m, m5180.id)!.amount, (37_000n * SPOILS).toString());
    assert.equal(spoilsOf(m, m5180.id)!.pMilli, 5_180_000);
    assert.equal(spoilsOf(m, late.id)!.amount, (2_500n * SPOILS).toString(), "the late pass: P from the points after it only");
    assert.equal(spoilsOf(m, leader.id)!.amount, (125_000n * SPOILS).toString());
    assert.equal(spoilsOf(m, leader.id)!.capped, true);
    assert.equal(un(m, 1, "cap_cut"), 30_000n * SPOILS, "Unallocated → next season pool: 30,000 SPOILS");
    assert.equal(un(m, 1, "rounding"), 0n);
    assert.equal(BigInt(m.totals.paid), 470_000n * SPOILS);
    assert.equal(un(m, 2, "no_guild") + un(m, 3, "no_guild"), 500_000n * SPOILS, "no guild on places 2 and 3: their S_g to the next pool");
    assert.equal(BigInt(m.totals.paid) + BigInt(m.totals.unallocated), fund);
  });

  test("deterministic: built twice with one hash; key order does not matter; a void moves it", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const b = await eligible();
    const g = await guild("DET", [a.id, b.id]);
    await earn(a.id, g, 3_000);
    await earn(b.id, g, 1_000);
    const fund = 777_777n * SPOILS + 3n;
    const one = await buildManifestTwice(db, s, { fundBase: fund, now: T.finalAt });
    const two = await buildManifestTwice(db, s, { fundBase: fund, now: T.finalAt });
    assert.equal(one.sha256, two.sha256);
    assert.match(one.sha256, /^[0-9a-f]{64}$/);
    const reordered = JSON.parse(JSON.stringify(one.manifest), (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v) as Manifest;
    assert.notEqual(JSON.stringify(reordered), JSON.stringify(one.manifest));
    assert.equal(manifestSha256(reordered), one.sha256, "canonicalJson: the hash does not depend on key order");
    assert.equal(canonicalJson(reordered), canonicalJson(one.manifest));
    // A compensating row of the review (a void) changes the journal — and the manifest.
    const row = await db.execute<{ id: number; points: number; week: string; at: Date }>(sql`
      select id, points, to_char(week, 'YYYY-MM-DD') as week, at from season_points where user_id = ${a.id}::uuid order by id limit 1`);
    const r0 = row.rows[0]!;
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at, voids_id, rule)
      values ('s1', ${g}::uuid, ${a.id}::uuid, 'extract', ${`void:${r0.id}`}, ${-r0.points}, ${-r0.points}, ${r0.week}::date, ${new Date(T.draftAt)}, ${r0.id}, 'A-1')`);
    const three = await buildManifestTwice(db, s, { fundBase: fund, now: T.finalAt });
    assert.notEqual(three.sha256, one.sha256);
    assert.ok(!JSON.stringify(one.manifest).includes("sol:"), "the manifest holds who and how much, never where");
  });

  test("the sum never exceeds the fund; the cap, the leavers after T−21 and the rounding are separate lines (property over funds)", async () => {
    const s = await seasonRow();
    // Place 1: three recipients and one leaver after the lock (a score holder, no prize holder): in Σ P, not paid.
    const r1 = await eligible();
    const r2 = await eligible();
    const r3 = await eligible();
    const gone = await eligible();
    const g1 = await guild("ONE", [r1.id, r2.id, r3.id, gone.id]);
    for (const u of [r1.id, r2.id, r3.id, gone.id]) await earn(u, g1, 1_001);
    await db.execute(sql`delete from guild_members where user_id = ${gone.id}::uuid`);
    await db.execute(sql`update guild_member_history set ended_at = ${new Date(LOCK + DAY)}, "end" = 'left' where user_id = ${gone.id}::uuid`);
    // Place 2: two recipients, 90 % / 10 %: the cap max(25 %, 1/2) cuts the first to half of S_g.
    const big = await eligible();
    const small = await eligible();
    const g2 = await guild("TWO", [big.id, small.id]);
    await earn(big.id, g2, 900);
    await earn(small.id, g2, 100);
    for (const fund of [1n, 999n, 10_000_000_001n, 123_456_789_012_345n, 7n * SPOILS + 333_333n]) {
      const m = await buildManifest(db, s, { fundBase: fund, now: T.finalAt });
      const paid = BigInt(m.totals.paid);
      const left = BigInt(m.totals.unallocated);
      assert.ok(paid <= fund, `fund ${fund}`);
      assert.equal(paid + left, fund, `fund ${fund}: paid + unallocated = fund`);
      assert.ok(m.unallocated.every((x) => BigInt(x.amount) > 0n));
      const sg1 = BigInt(m.places[0]!.sg);
      const p = 1_001_000n;
      assert.equal(un(m, 1, "left_after_lock"), (sg1 * p) / (4n * p), "the leaver's share stays out (GS §7.3)");
      assert.ok(!m.lines.some((l) => l.userId === gone.id), "a leaver after the lock gets nothing");
      const sg2 = BigInt(m.places[1]!.sg);
      const capped = spoilsOf(m, big.id)!;
      assert.equal(BigInt(capped.amount!), sg2 / 2n);
      if (sg2 >= 10n) assert.ok(capped.capped && un(m, 2, "cap_cut") > 0n);
      const sum = m.lines.filter((l) => l.kind === "spoils").reduce((a, l) => a + BigInt(l.amount!), 0n);
      assert.equal(sum, paid);
    }
    const m = await buildManifest(db, s, { fundBase: 10_000_000_001n, now: T.finalAt });
    assert.ok(un(m, 0, "rounding") + un(m, 1, "rounding") + un(m, 2, "rounding") + un(m, 3, "rounding") > 0n, "an odd fund leaves rounding lines");
  });

  test("P_u = 0 gets the NFT and no SPOILS; without a payout address (Z-6) the NFT only, held for a wallet", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const zero = await eligible({ passAt: END - DAY }); // every row before the pass: P_u = 0
    const nowallet = await eligible({ walletAt: null });
    const g = await guild("ZER", [a.id, zero.id, nowallet.id]);
    await earn(a.id, g, 2_000);
    await earn(zero.id, g, 1_500);
    await earn(nowallet.id, g, 500);
    const { sha256 } = await toFinal(s, 10_000n * SPOILS);
    const m = (await storedManifest(db, s, "final"))!.body;
    assert.equal(manifestSha256(m), sha256);
    assert.equal(spoilsOf(m, zero.id)!.amount, "0");
    assert.equal(spoilsOf(m, zero.id)!.pMilli, 0);
    assert.equal(spoilsOf(m, nowallet.id), undefined, "Z-6: not in the split");
    assert.deepEqual([spoilsOf(m, a.id)!.amount, spoilsOf(m, a.id)!.capped], [(2_500n * SPOILS).toString(), true], "all of Σ P, capped at 1/n = 1/2 (the NFT-only member is not in n)");
    assert.equal(un(m, 1, "cap_cut"), 2_500n * SPOILS);
    assert.deepEqual(m.lines.filter((l) => l.kind === "nft").map((l) => l.userId).sort(), [a.id, zero.id, nowallet.id].sort());
    const rows = await seasonPayouts(db, "s1");
    assert.deepEqual(rows.filter((r) => r.userId === zero.id).map((r) => [r.kind, r.status]), [["nft", "draft"]], "no spoils row for 0");
    assert.deepEqual(rows.filter((r) => r.userId === nowallet.id).map((r) => [r.kind, r.status, r.holdReason]), [["nft", "held", "no_wallet"]]);
    const mint = await db.execute<{ owner: string | null; tier: string }>(sql`select owner, tier from season_nft_mints where user_id = ${nowallet.id}::uuid`);
    assert.deepEqual(mint.rows[0], { owner: null, tier: "gold" });
  });
});

describe("payouts: unique, approved by Vlad, batched unsigned, never paid twice (GS §7.5)", () => {
  test("a repeat Final writes nothing; screening; SPOILS batches ≤ 1232 bytes; a live or sent row is never batched again", async () => {
    const s = await seasonRow();
    const members = [];
    for (let k = 0; k < 24; k++) members.push(await eligible());
    const g = await guild("BIG", members.map((m) => m.id));
    for (const [k, m] of members.entries()) await earn(m.id, g, 1_000 + k * 10);
    const { payouts } = await toFinal(s, 1_000_000n * SPOILS);
    assert.equal(payouts, 48, "24 spoils + 24 nft");
    const again = await finalizeSeason(db, admin, s, {}, new Date(T.finalAt + 2 * H));
    assert.ok(again.ok && again.existed && again.payouts === 0);
    assert.equal((await seasonPayouts(db, "s1")).length, 48);
    await assert.rejects(db.execute(sql`insert into season_payouts (season_id, user_id, kind, guild_id, place, manifest_sha256)
      values ('s1', ${members[0]!.id}::uuid, 'nft', ${g}::uuid, 1, 'x')`), /season_payouts_once_idx|duplicate key/);

    const spoils = (await seasonPayouts(db, "s1", { kind: "spoils" })).map((r) => r.id);
    assert.deepEqual(await approvePayouts(db, admin, s, { ids: spoils, screened: false }), { ok: false, error: "not_screened" });
    const ap = await approvePayouts(db, admin, s, { ids: spoils, screened: true }, new Date(T.finalAt + 3 * H));
    assert.ok(ap.ok && ap.approved === 24 && ap.held === 0);
    assert.deepEqual(await approvePayouts(db, admin, s, { ids: spoils.slice(0, 1), screened: true }), { ok: false, error: "bad_status", ids: spoils.slice(0, 1) });

    const poolKey = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;
    const chain = { pool: poolKey.toBase58(), mint: mint.toBase58(), decimals: 6, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 };
    // The fake cluster: signature → the transaction that landed (payout-test-chain.ts renders the built ones).
    const landed = new Map<string, unknown>();
    const cluster = fakeChain(landed, { pool: chain.pool, mint: chain.mint, decimals: 6, collection: null });
    // A confirmed signature proves nothing about rows that were never put in a batch.
    landed.set("2".repeat(88), { meta: { err: null }, transaction: { message: { accountKeys: [], instructions: [] } } });
    assert.deepEqual(await recordSent(db, admin, s, { ids: spoils.slice(0, 2), proof: "2".repeat(88) }, new Date(), cluster), { ok: false, error: "not_in_batch", ids: spoils.slice(0, 2) });
    const total = (await seasonPayouts(db, "s1", { kind: "spoils" })).reduce((a, r) => a + r.amount, 0n);
    assert.deepEqual(await buildSpoilsBatch(db, s, { ...chain, poolBalance: total - 1n }), { ok: false, error: "pool_short", need: total.toString() });
    const b1 = await buildSpoilsBatch(db, s, { ...chain, poolBalance: total });
    assert.ok(b1.ok);
    const batch = b1.batch;
    assert.ok(batch.txs.length >= 2, "24 transfers do not fit one transaction");
    assert.equal(batch.total, total.toString());
    assert.deepEqual(batch.txs.flatMap((t) => t.payoutIds).sort((a, b) => a - b), [...spoils].sort((a, b) => a - b));
    const wallets = new Map(members.map((m) => [m.id, m.wallet!] as const));
    const rows = new Map((await seasonPayouts(db, "s1", { kind: "spoils" })).map((r) => [r.id, r] as const));
    for (const t of batch.txs) {
      assert.ok(t.bytes <= TX_MAX_BYTES);
      const tx = Transaction.from(Buffer.from(t.base64, "base64"));
      assert.ok(tx.feePayer!.equals(poolKey), "the pool wallet pays the fee");
      assert.ok(tx.signatures.every((x) => x.signature === null), "unsigned: Vlad signs");
      const ix = tx.instructions;
      assert.equal(ix.length, t.payoutIds.length * 2 + 1);
      assert.equal(Buffer.from(ix.at(-1)!.data).toString("utf8"), t.memo);
      for (const [k, id] of t.payoutIds.entries()) {
        const transfer = ix[2 * k + 1]!;
        const r = rows.get(id)!;
        assert.equal(transfer.data.readBigUInt64LE(1), r.amount);
        assert.ok(transfer.keys[0]!.pubkey.equals(ataAddress(poolKey, mint)));
        assert.ok(transfer.keys[2]!.pubkey.equals(ataAddress(new PublicKey(wallets.get(r.userId)!), mint)));
      }
    }
    // The blockhash still valid: nothing goes into a second batch (the first may still land) — the reconcile leaves it.
    const noLookup = async (): Promise<BatchLanding> => assert.fail("a live batch is never looked up");
    assert.deepEqual(await reconcileBatches(db, admin, s, { kind: "spoils", currentHeight: 1_000, lookup: noLookup, chain: cluster }), { landed: [], released: [], live: 24 });
    const live = await buildSpoilsBatch(db, s, chain);
    assert.deepEqual(live, { ok: false, error: "nothing" });
    // Vlad signs and sends the first transaction; its rows are sent — once the cluster shows THAT transaction.
    const sig = "5".repeat(88);
    const first = batch.txs[0]!.payoutIds;
    const second = batch.txs[1]!.payoutIds;
    assert.deepEqual(await recordSent(db, admin, s, { ids: first, proof: sig }), { ok: false, error: "no_chain" }, "a signature is never taken unchecked");
    assert.deepEqual(await recordSent(db, admin, s, { ids: first, proof: sig }, new Date(), cluster), { ok: false, error: "pending" }, "not on the cluster yet");
    // An unrelated or mistyped confirmed signature: the cluster shows another transaction — refused, nothing marked.
    landed.set("6".repeat(88), landedTx(batch.txs[1]!.base64));
    assert.deepEqual(await recordSent(db, admin, s, { ids: first, proof: "6".repeat(88) }, new Date(), cluster), { ok: false, error: "tx_mismatch" }, "the second transaction is no proof of the first");
    landed.set("7".repeat(88), landedTx(batch.txs[0]!.base64, { amountDelta: -1n }));
    assert.deepEqual(await recordSent(db, admin, s, { ids: first, proof: "7".repeat(88) }, new Date(), cluster), { ok: false, error: "tx_mismatch" }, "other amounts");
    landed.set("8".repeat(88), landedTx(batch.txs[0]!.base64, { memo: batchMemo("s1", "bother", 0) }));
    assert.deepEqual(await recordSent(db, admin, s, { ids: first, proof: "8".repeat(88) }, new Date(), cluster), { ok: false, error: "tx_mismatch" }, "another batch's memo");
    assert.deepEqual(await recordSent(db, admin, s, { ids: [first[0]!, second[0]!], proof: sig }, new Date(), cluster), { ok: false, error: "not_one_tx", ids: [second[0]!] }, "one signature, one transaction");
    assert.ok((await seasonPayouts(db, "s1", { kind: "spoils" })).every((r) => r.status === "approved" && r.txSig === null));
    landed.set(sig, landedTx(batch.txs[0]!.base64));
    assert.deepEqual(await recordSent(db, admin, s, { ids: first, proof: sig }, new Date(T.finalAt + 4 * H), cluster), { ok: true, sent: first.length });
    assert.deepEqual(await recordSent(db, admin, s, { ids: first, proof: sig }, new Date(), cluster), { ok: true, sent: 0 }, "a repeat is a no-op");
    assert.deepEqual(await recordSent(db, admin, s, { ids: first.slice(0, 1), proof: "4".repeat(88) }, new Date(), cluster), { ok: false, error: "signature_mismatch", ids: first.slice(0, 1) });
    assert.deepEqual(await recordSent(db, admin, s, { ids: first, proof: "not a signature" }, new Date(), cluster), { ok: false, error: "bad_signature" });
    // Expired before the build: still nothing until the chain says the rest never landed (reconcileBatches). A
    // transaction somebody else wrote with the batch's next memo (it is guessable from the first) is no landing.
    assert.deepEqual(await buildSpoilsBatch(db, s, { ...chain, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 3_000 }), { ok: false, error: "nothing" });
    const forged = "3".repeat(87);
    landed.set(forged, { ...landedTx(batch.txs[0]!.base64, { memo: batch.txs[1]!.memo! }), meta: { err: null, preTokenBalances: [], postTokenBalances: [] } });
    const asked: ExpiredBatch[] = [];
    const rec = await reconcileBatches(
      db,
      admin,
      s,
      { kind: "spoils", currentHeight: 2_000, lookup: async (b) => (asked.push(b), new Map([[batch.txs[1]!.memo!, [forged]]])), chain: cluster },
      new Date(T.finalAt + 5 * H),
    );
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.builtAt !== null, true);
    assert.deepEqual([...asked[0]!.memos.keys()], batch.txs.slice(1).map((t) => t.memo), "the memos of the transactions still unsent");
    assert.deepEqual(rec.released, batch.txs.slice(1).flatMap((t) => t.payoutIds).sort((a, b) => a - b));
    // The rest: a new batch takes only them — the sent rows never again.
    const b2 = await buildSpoilsBatch(db, s, { ...chain, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 3_000 });
    assert.ok(b2.ok);
    const again2 = b2.batch.txs.flatMap((t) => t.payoutIds);
    assert.ok(again2.every((id) => !first.includes(id)));
    assert.equal(again2.length, spoils.length - first.length);
    // The cluster: not confirmed yet — nothing changes, the page asks again; landed with an error — refused.
    const tx2 = b2.batch.txs[0]!;
    assert.deepEqual(await recordSent(db, admin, s, { ids: tx2.payoutIds, proof: "9".repeat(88) }, new Date(), cluster), { ok: false, error: "pending" });
    landed.set("9".repeat(88), landedTx(tx2.base64, { err: { InstructionError: [1, "Custom"] } }));
    assert.deepEqual(await recordSent(db, admin, s, { ids: tx2.payoutIds, proof: "9".repeat(88) }, new Date(), cluster), { ok: false, error: "tx_failed" });
    assert.ok((await seasonPayouts(db, "s1", { ids: again2 })).every((r) => r.status === "approved" && r.txSig === null));
    const audit = await db.execute<{ action: string }>(sql`select action from admin_audit where action like 'season_payout%' order by id`);
    assert.deepEqual(audit.rows.map((x) => x.action), ["season_payout_approve", "season_payout_sent", "season_payout_reconcile"]);
  });

  test("NFT batch: Core CreateV1 into the collection, signed by the new assets only, the owner's wallet, metadata per tier", async () => {
    const s = await seasonRow();
    const ms = [];
    for (let k = 0; k < 6; k++) ms.push(await eligible());
    const g = await guild("NFT", ms.map((m) => m.id));
    for (const m of ms) await earn(m.id, g, 700);
    await toFinal(s, 1_000n * SPOILS);
    const nft = (await seasonPayouts(db, "s1", { kind: "nft" })).map((r) => r.id);
    assert.ok((await approvePayouts(db, admin, s, { ids: nft, screened: true })).ok);
    const authority = Keypair.generate().publicKey;
    const collection = Keypair.generate().publicKey;
    const o = { authority: authority.toBase58(), collection: collection.toBase58(), uriBase: "https://spoils.example/", blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 500 };
    const r = await buildNftBatch(db, s, o);
    assert.ok(r.ok);
    const owners = new Set(ms.map((m) => m.wallet!));
    const assets = new Set<string>();
    for (const t of r.batch.txs) {
      assert.ok(t.bytes <= TX_MAX_BYTES);
      const tx = Transaction.from(Buffer.from(t.base64, "base64"));
      assert.ok(tx.feePayer!.equals(authority));
      assert.ok(tx.verifySignatures(false), "the assets' signatures are valid");
      assert.ok(!tx.verifySignatures(true), "the authority (Vlad) has not signed");
      for (const [k, ix] of tx.instructions.entries()) {
        assert.ok(ix.programId.equals(CORE_PROGRAM_ID));
        assert.equal(ix.keys[0]!.pubkey.toBase58(), t.assets![k]);
        assert.ok(ix.keys[1]!.pubkey.equals(collection));
        assert.ok(ix.keys[2]!.pubkey.equals(authority) && ix.keys[2]!.isSigner);
        assert.ok(owners.has(ix.keys[4]!.pubkey.toBase58()));
        assert.ok(ix.data.includes(Buffer.from("SPOILS Season 1 Gold")));
        assert.ok(ix.data.includes(Buffer.from("https://spoils.example/api/season/nft/s1/gold")));
        assets.add(t.assets![k]!);
      }
    }
    assert.equal(assets.size, 6);
    const prepared = await db.execute<{ status: string; asset: string }>(sql`select status, asset from season_nft_mints order by id`);
    assert.ok(prepared.rows.every((x) => x.status === "prepared" && assets.has(x.asset)));
    assert.deepEqual(await buildNftBatch(db, s, o), { ok: false, error: "nothing" }, "a live batch is never rebuilt");
    const ids = r.batch.txs[0]!.payoutIds;
    const nftChain = fakeChain(new Map([["6".repeat(87), landedTx(r.batch.txs[0]!.base64)]]), { pool: null, mint: "", decimals: 6, collection: collection.toBase58() });
    assert.deepEqual(await recordSent(db, admin, s, { ids, proof: "6".repeat(87) }, new Date(), { ...nftChain, collection: Keypair.generate().publicKey.toBase58() }), { ok: false, error: "tx_mismatch" }, "not into the prize collection");
    assert.ok((await recordSent(db, admin, s, { ids, proof: "6".repeat(87) }, new Date(), nftChain)).ok);
    const minted = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_nft_mints where status = 'minted'`);
    assert.equal(minted.rows[0]!.n, ids.length);
    // The invariants hold on a real payout.
    const check = async (c: typeof payoutsManifestCheck) => db.transaction((tx) => c.run(tx));
    assert.equal((await check(payoutsManifestCheck)).count, 0);
    assert.equal((await check(nftMintsCheck)).count, 0);
    // A planted break is caught: a minted NFT whose payout is not sent (the manifest's breaks: «the nightly invariants»).
    await db.execute(sql`update season_nft_mints set status = 'minted', tx_sig = 'x' where id = (select min(id) from season_nft_mints where status = 'prepared')`);
    assert.equal((await check(nftMintsCheck)).count, 1);
    const meta = await nftMetadata(db, "s1", "silver", "https://spoils.example");
    assert.deepEqual(meta?.attributes, [{ trait_type: "Season", value: "Season 1 — Founders" }, { trait_type: "Place", value: 2 }, { trait_type: "Tier", value: "Silver" }]);
    assert.equal(meta?.image, "https://spoils.example/season/medal-silver.jpg");
    assert.equal(meta?.external_url, "https://spoils.example/season/results?season=s1", "an S1 NFT links to S1's results for good");
    assert.equal(await nftMetadata(db, "s1", "platinum"), null);
    assert.equal(await nftMetadata(db, "s9", "gold"), null);
  });
});

describe("a full guild: 24 seats and 3 members kicked after the lock keep the right (M-1, M-5, GS §7.1)", () => {
  test("27 recipients: the manifest, every NFT and share, the batches within the packet limit, each paid by its proof", async () => {
    const s = await seasonRow();
    const seats = [];
    for (let k = 0; k < 24; k++) seats.push(await eligible());
    const kicked = [];
    for (let k = 0; k < 3; k++) kicked.push(await eligible());
    const all = [...seats, ...kicked];
    const g = await guild("FUL", all.map((m) => m.id));
    for (const [k, m] of all.entries()) await earn(m.id, g, 900 + k * 7);
    // Kicked after the roster lock: out of the guild, in the T−21 roster — the right and the points stay (M-5).
    for (const m of kicked) {
      await db.execute(sql`delete from guild_members where user_id = ${m.id}::uuid`);
      await db.execute(sql`update guild_member_history set ended_at = ${new Date(LOCK + 2 * DAY)}, "end" = 'kicked' where user_id = ${m.id}::uuid`);
    }
    const { payouts } = await toFinal(s, 500_000n * SPOILS);
    assert.equal(payouts, 54, "27 shares + 27 NFTs");
    const m = (await storedManifest(db, s, "final"))!.body;
    for (const k of kicked) {
      assert.ok(BigInt(spoilsOf(m, k.id)?.amount ?? "0") > 0n, "a kicked member keeps the share");
      assert.ok(m.lines.some((l) => l.kind === "nft" && l.userId === k.id && l.tier === "gold"), "and the NFT");
    }
    assert.equal(m.places[0]!.recipients, 27);
    const rows = (await seasonPayouts(db, "s1")).filter((r) => r.kind !== "cosmetic");
    assert.ok((await approvePayouts(db, admin, s, { ids: rows.map((r) => r.id), screened: true })).ok);
    const wallet = new Map(all.map((x) => [x.id, x.wallet!] as const));

    // NFTs: one mint batch for all 27, every transaction ≤ 1 232 bytes, each paid by the proof of its own transaction.
    const collection = Keypair.generate().publicKey.toBase58();
    const nb = await buildNftBatch(db, s, { authority: Keypair.generate().publicKey.toBase58(), collection, uriBase: "https://spoils.example", blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 900 });
    assert.ok(nb.ok);
    assert.equal(nb.batch.txs.flatMap((t) => t.payoutIds).length, 27);
    assert.ok(nb.batch.txs.every((t) => t.bytes <= TX_MAX_BYTES));
    const nftRows = new Map((await seasonPayouts(db, "s1", { kind: "nft" })).map((r) => [r.id, r] as const));
    for (const t of nb.batch.txs) {
      const tx = Transaction.from(Buffer.from(t.base64, "base64"));
      for (const [j, ix] of tx.instructions.entries()) assert.equal(ix.keys[4]!.pubkey.toBase58(), wallet.get(nftRows.get(t.payoutIds[j]!)!.userId));
    }
    const nSigs = nb.batch.txs.map((_, k) => sigOf("9", k));
    const nChain = fakeChain(new Map(nb.batch.txs.map((t, k) => [nSigs[k]!, landedTx(t.base64)] as const)), { pool: null, mint: "", decimals: 6, collection });
    for (const [k, t] of nb.batch.txs.entries()) {
      // The proof of the neighbour transaction is refused; its own is accepted.
      if (nb.batch.txs.length > 1) assert.deepEqual(await recordSent(db, admin, s, { ids: t.payoutIds, proof: nSigs[(k + 1) % nSigs.length]! }, new Date(), nChain), { ok: false, error: "tx_mismatch" });
      assert.deepEqual(await recordSent(db, admin, s, { ids: t.payoutIds, proof: nSigs[k]! }, new Date(), nChain), { ok: true, sent: t.payoutIds.length });
    }
    const minted = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_nft_mints where status = 'minted'`);
    assert.equal(minted.rows[0]!.n, 27);

    // SPOILS: the same 27, paid from the pool.
    const pool = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    const sb = await buildSpoilsBatch(db, s, { pool, mint, decimals: 6, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 900 });
    assert.ok(sb.ok);
    assert.equal(sb.batch.txs.flatMap((t) => t.payoutIds).length, 27);
    assert.equal(sb.batch.total, m.totals.paid);
    const sSigs = sb.batch.txs.map((_, k) => sigOf("8", k));
    const sChain = fakeChain(new Map(sb.batch.txs.map((t, k) => [sSigs[k]!, landedTx(t.base64)] as const)), { pool, mint, decimals: 6, collection: null });
    for (const [k, t] of sb.batch.txs.entries()) assert.ok((await recordSent(db, admin, s, { ids: t.payoutIds, proof: sSigs[k]! }, new Date(), sChain)).ok);
    assert.ok((await seasonPayouts(db, "s1")).filter((r) => r.kind !== "cosmetic").every((r) => r.status === "sent"));
    const check = async (c: typeof payoutsManifestCheck) => db.transaction((tx) => c.run(tx));
    assert.equal((await check(payoutsManifestCheck)).count, 0);
    assert.equal((await check(nftMintsCheck)).count, 0);
  });
});

describe("an expired batch is checked on chain before its rows are batched again (GS §7.5: a repeat never pays twice)", () => {
  /** A Final of `n` recipients with every SPOILS and NFT row approved. */
  async function approvedFinal(n: number): Promise<SeasonInfo> {
    const s = await seasonRow();
    const ms = [];
    for (let k = 0; k < n; k++) ms.push(await eligible());
    const g = await guild("RCN", ms.map((m) => m.id));
    for (const [k, m] of ms.entries()) await earn(m.id, g, 1_000 + k);
    await toFinal(s, 1_000_000n * SPOILS);
    const ids = (await seasonPayouts(db, "s1")).filter((r) => r.kind !== "cosmetic").map((r) => r.id);
    assert.ok((await approvePayouts(db, admin, s, { ids, screened: true }, new Date(T.finalAt + 2 * H))).ok);
    return s;
  }

  test("SPOILS: the wallet broadcast a transaction and the page never reported it — the memo on the pool wallet marks it sent", async () => {
    const s = await approvedFinal(20);
    const pool = Keypair.generate().publicKey.toBase58();
    const chain = { pool, mint: Keypair.generate().publicKey.toBase58(), decimals: 6, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 };
    const b1 = await buildSpoilsBatch(db, s, chain, new Date(T.finalAt + 3 * H));
    assert.ok(b1.ok && b1.batch.txs.length >= 2);
    const [t0, ...rest] = b1.batch.txs;
    assert.equal(t0!.memo, batchMemo("s1", b1.batch.batchId, 0));
    const landedSig = "4".repeat(88);
    const forgedSig = "5".repeat(88);
    const cluster = fakeChain(
      new Map<string, unknown>([
        [landedSig, landedTx(t0!.base64)],
        // Somebody else's transaction with the same memo (a memo is free text): read and refused.
        [forgedSig, landedTx(rest[0]!.base64, { memo: t0!.memo! })],
      ]),
      { pool, mint: chain.mint, decimals: 6, collection: null },
    );
    // The chain cannot be read: nothing is released, nothing is batched again.
    await assert.rejects(reconcileBatches(db, admin, s, { kind: "spoils", currentHeight: 2_000, lookup: async () => { throw new Error("rpc down"); }, chain: cluster }), /rpc down/);
    // A candidate the cluster cannot confirm yet: the batch is decided later, nothing released.
    await assert.rejects(
      reconcileBatches(db, admin, s, { kind: "spoils", currentHeight: 2_000, lookup: async () => new Map([[t0!.memo!, ["6".repeat(88)]]]), chain: cluster }),
      /not confirmed yet/,
    );
    assert.deepEqual(await buildSpoilsBatch(db, s, { ...chain, lastValidBlockHeight: 3_000 }), { ok: false, error: "nothing" });
    // Transaction 0 landed (found by its memo, checked), the others never did: 0 → sent with its signature, the others → a new batch.
    const r = await reconcileBatches(db, admin, s, {
      kind: "spoils",
      currentHeight: 2_000,
      lookup: async (b) => {
        assert.deepEqual([...b.memos.keys()], b1.batch.txs.map((t) => t.memo));
        return new Map([[t0!.memo!, [forgedSig, landedSig]], [rest[0]!.memo!, [forgedSig]]]);
      },
      chain: cluster,
    }, new Date(T.finalAt + 4 * H));
    assert.deepEqual(cluster.asked, ["6".repeat(88), forgedSig, landedSig, forgedSig], "every candidate is read and checked; the forged one is no landing");
    assert.deepEqual(r.landed, [...t0!.payoutIds].sort((a, b) => a - b));
    assert.deepEqual(r.released, rest.flatMap((t) => t.payoutIds).sort((a, b) => a - b));
    const rows = new Map((await seasonPayouts(db, "s1", { kind: "spoils" })).map((x) => [x.id, x] as const));
    assert.ok(t0!.payoutIds.every((id) => rows.get(id)!.status === "sent" && rows.get(id)!.txSig === landedSig));
    assert.ok(r.released.every((id) => rows.get(id)!.status === "approved" && rows.get(id)!.batchId === null));
    const b2 = await buildSpoilsBatch(db, s, { ...chain, lastValidBlockHeight: 3_000 });
    assert.ok(b2.ok);
    assert.deepEqual(b2.batch.txs.flatMap((t) => t.payoutIds).sort((a, b) => a - b), r.released, "only the rows that never landed");
    // A second reconcile of the same (already decided) batch finds nothing to do.
    assert.deepEqual(await reconcileBatches(db, admin, s, { kind: "spoils", currentHeight: 2_000, lookup: async () => assert.fail("nothing expired"), chain: cluster }), { landed: [], released: [], live: r.released.length });
    const audit = await db.execute<{ v: { landed: Array<{ id: number; sig: string }>; released: number[] } }>(sql`
      select new_value as v from admin_audit where action = 'season_payout_reconcile'`);
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0]!.v.landed.length, t0!.payoutIds.length);
    // The memo field as the RPC joins it.
    assert.deepEqual(memosOf(`[3] abc; [${t0!.memo!.length}] ${t0!.memo}`), ["abc", t0!.memo]);
  });

  test("NFT: an asset that exists on chain is minted; the others get new assets in the next batch", async () => {
    const s = await approvedFinal(4);
    const o = { authority: Keypair.generate().publicKey.toBase58(), collection: Keypair.generate().publicKey.toBase58(), uriBase: "https://spoils.example", blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 500 };
    const b1 = await buildNftBatch(db, s, o);
    assert.ok(b1.ok);
    const assets = b1.batch.txs.flatMap((t) => t.assets!);
    const ids = b1.batch.txs.flatMap((t) => t.payoutIds);
    assert.equal(assets.length, 4);
    const tx0 = b1.batch.txs.find((t) => t.assets!.includes(assets[0]!))!;
    const cluster = fakeChain(
      new Map<string, unknown>([
        ["5".repeat(87), landedTx(tx0.base64)],
        // A transfer to the asset's address (anyone can send one): the asset is touched, not created by it.
        ["4".repeat(87), { meta: { err: null }, transaction: { message: { accountKeys: [{ pubkey: assets[1]!, signer: false }], instructions: [] } } }],
      ]),
      { pool: null, mint: "", decimals: 6, collection: o.collection },
    );
    // Expired, but within EXPIRY_MARGIN_BLOCKS of its last valid height: still live — a lagging RPC node may not show a
    // transaction of the batch's last blocks yet, and releasing it then would mint (or pay) twice.
    assert.deepEqual(
      await reconcileBatches(db, admin, s, { kind: "nft", currentHeight: 500 + EXPIRY_MARGIN_BLOCKS, lookup: async () => assert.fail("not decided yet"), chain: cluster }),
      { landed: [], released: [], live: 4 },
    );
    const r = await reconcileBatches(db, admin, s, {
      kind: "nft",
      currentHeight: 500 + EXPIRY_MARGIN_BLOCKS + 1,
      lookup: async (b) => {
        assert.deepEqual([...b.assets.keys()].sort(), [...assets].sort());
        return new Map([[assets[0]!, ["5".repeat(87)]], [assets[1]!, ["4".repeat(87)]]]);
      },
      chain: cluster,
    });
    assert.deepEqual(r.landed, [ids[0]]);
    const mints = await db.execute<{ payout_id: string; status: string; asset: string | null; tx_sig: string | null }>(sql`select payout_id, status, asset, tx_sig from season_nft_mints order by payout_id`);
    const byPayout = new Map(mints.rows.map((x) => [Number(x.payout_id), x] as const));
    assert.deepEqual([byPayout.get(ids[0]!)!.status, byPayout.get(ids[0]!)!.asset, byPayout.get(ids[0]!)!.tx_sig], ["minted", assets[0], "5".repeat(87)]);
    assert.ok(ids.slice(1).every((id) => byPayout.get(id)!.status === "pending" && byPayout.get(id)!.asset === null));
    const b2 = await buildNftBatch(db, s, { ...o, lastValidBlockHeight: 900 });
    assert.ok(b2.ok);
    const assets2 = b2.batch.txs.flatMap((t) => t.assets!);
    assert.deepEqual(b2.batch.txs.flatMap((t) => t.payoutIds).sort((a, b) => a - b), ids.slice(1).sort((a, b) => a - b));
    assert.ok(assets2.every((a) => !assets.includes(a)), "new asset keys: an old transaction can never land any more");
    assert.equal((await db.transaction((tx) => nftMintsCheck.run(tx))).count, 0);
  });
});

describe("the nightly invariants catch a planted break (GS §7.5)", () => {
  test("season_payouts_manifest: an amount off the manifest, a row outside it, SPOILS over the fund", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const b = await eligible();
    const g = await guild("INV", [a.id, b.id]);
    await earn(a.id, g, 3_000);
    await earn(b.id, g, 1_000);
    await toFinal(s, 40_000n * SPOILS);
    const check = async () => db.transaction((tx) => payoutsManifestCheck.run(tx));
    assert.equal((await check()).count, 0);
    const row = (await seasonPayouts(db, "s1", { kind: "spoils" }))[0]!;
    // 1. An amount changed off the manifest.
    await db.execute(sql`update season_payouts set amount_base = amount_base + 1 where id = ${row.id}`);
    assert.deepEqual([(await check()).count, (await check()).sample], [1, [String(row.id)]]);
    await db.execute(sql`update season_payouts set amount_base = amount_base - 1 where id = ${row.id}`);
    assert.equal((await check()).count, 0);
    // 2. A row that is no line of the manifest (another account, or the right account at another place).
    const stranger = await user();
    const ins = await db.execute<{ id: string }>(sql`insert into season_payouts (season_id, user_id, kind, guild_id, place, amount_base, manifest_sha256)
      values ('s1', ${stranger}::uuid, 'spoils', ${g}::uuid, 1, 1, ${row.manifestSha256}) returning id`);
    assert.deepEqual([(await check()).count, (await check()).sample], [1, [String(ins.rows[0]!.id)]]);
    await db.execute(sql`delete from season_payouts where id = ${ins.rows[0]!.id}`);
    await db.execute(sql`update season_payouts set place = 2 where id = ${row.id}`);
    assert.equal((await check()).count, 1);
    await db.execute(sql`update season_payouts set place = 1 where id = ${row.id}`);
    // 3. More SPOILS than the fund the manifest split.
    await db.execute(sql`update season_manifests set fund_base = 1 where season_id = 's1' and kind = 'final'`);
    assert.deepEqual((await check()).sample, ["season:s1"]);
    await db.execute(sql`update season_manifests set fund_base = ${(40_000n * SPOILS).toString()}::bigint where season_id = 's1' and kind = 'final'`);
    assert.equal((await check()).count, 0);
    // season_nft_mints_payouts: a mint lost.
    await db.execute(sql`delete from season_nft_mints where user_id = ${a.id}::uuid`);
    assert.equal((await db.transaction((tx) => nftMintsCheck.run(tx))).count, 1);
  });
});

describe("Z-6 holds and returns (GS §7.1, §7.5, §8.8)", () => {
  test("a changed address keeps the share but waits for the flag; off its link waits; no wallet → returned after 30 days; a late wallet waits for the manual check", async () => {
    const s = await seasonRow();
    const locks = seasonLocks(s);
    const keep = await eligible();
    const moved = await eligible();
    const offLink = await eligible();
    const none = await eligible({ walletAt: null });
    const late = await eligible({ walletAt: null });
    const g = await guild("HLD", [keep.id, moved.id, offLink.id, none.id, late.id]);
    for (const u of [keep.id, moved.id, offLink.id, none.id, late.id]) await earn(u, g, 1_000);
    // moved: a new wallet after T−14 (a Z-6 flag keeps the previous address): still «by T−14» — the share stays.
    const w2 = await linkWallet(moved.id, WLOCK + DAY);
    assert.ok((await setPayoutDest(db, moved.id, "sol", locks, new Date(WLOCK + DAY))).ok);
    // offLink: the wallet the address was copied from is no longer linked (another one, linked after T−14, is).
    await linkWallet(offLink.id, WLOCK + DAY);
    // late: a first wallet only after T−14 (flagged too): no share, the NFT waits for the manual check.
    const w3 = await linkWallet(late.id, WLOCK + 2 * DAY);
    assert.ok((await setPayoutDest(db, late.id, "sol", locks, new Date(WLOCK + 2 * DAY))).ok);
    await toFinal(s, 100_000n * SPOILS);
    const m = (await storedManifest(db, s, "final"))!.body;
    assert.ok(spoilsOf(m, moved.id) && BigInt(spoilsOf(m, moved.id)!.amount!) > 0n, "a destination by T−14, changed after: the share stays");
    assert.equal(spoilsOf(m, late.id), undefined, "a first destination after T−14: NFT only");
    const rows = async () => new Map((await seasonPayouts(db, "s1")).map((r) => [`${r.userId}|${r.kind}`, r] as const));
    let r = await rows();
    assert.deepEqual([r.get(`${keep.id}|spoils`)!.status, r.get(`${keep.id}|nft`)!.status], ["draft", "draft"]);
    assert.deepEqual([r.get(`${moved.id}|spoils`)!.status, r.get(`${moved.id}|spoils`)!.holdReason], ["held", "payout_dest_flag"]);
    assert.deepEqual([r.get(`${offLink.id}|spoils`)!.holdReason, r.get(`${offLink.id}|nft`)!.holdReason], ["dest_not_current", "late_wallet"], "the NFT: the wallet linked now, after T−14 — the manual check");
    assert.deepEqual([r.get(`${none.id}|nft`)!.status, r.get(`${none.id}|nft`)!.holdReason], ["held", "no_wallet"]);
    assert.equal(r.get(`${late.id}|nft`)!.holdReason, "payout_dest_flag");
    // Vlad checks the flags (dismissed): the change was the owner's own. The moved share goes back to draft — to the new
    // wallet; the late wallet still waits for its manual check (late_wallet).
    await db.execute(sql`update integrity_flags set status = 'dismissed' where detector = 'payout_dest'`);
    const re = await recheckHolds(db, s, new Date(T.finalAt + DAY));
    assert.ok(re.released >= 2);
    r = await rows();
    assert.deepEqual([r.get(`${moved.id}|spoils`)!.status, r.get(`${moved.id}|spoils`)!.dest], ["draft", `sol:${w2}`]);
    assert.deepEqual([r.get(`${late.id}|nft`)!.status, r.get(`${late.id}|nft`)!.holdReason], ["held", "late_wallet"]);
    const rel = await setPayoutHold(db, admin, s, { id: r.get(`${late.id}|nft`)!.id, hold: false, note: "wallet checked" });
    assert.deepEqual(rel, { ok: true, status: "draft" });
    const owner = await db.execute<{ owner: string }>(sql`select owner from season_nft_mints where user_id = ${late.id}::uuid`);
    assert.equal(owner.rows[0]!.owner, w3);
    // Vlad's check stays: the hourly cron does not hold the checked wallet again.
    await recheckHolds(db, s, new Date(T.finalAt + DAY + H));
    r = await rows();
    assert.deepEqual([r.get(`${late.id}|nft`)!.status, r.get(`${late.id}|nft`)!.walletChecked], ["draft", w3]);
    // A manual hold of a draft row, and its release.
    assert.deepEqual(await setPayoutHold(db, admin, s, { id: r.get(`${keep.id}|spoils`)!.id, hold: true, note: "screening" }), { ok: true, status: "held" });
    assert.deepEqual(await setPayoutHold(db, admin, s, { id: r.get(`${none.id}|nft`)!.id, hold: false }), { ok: false, error: "still_held", reason: "no_wallet" });
    // 30 days after the Final: what still waits for the PLAYER goes to the next pool — the NFT without a wallet, the
    // share whose address is off its link. What waits for Vlad (his manual hold, a late wallet) never expires.
    assert.equal(await expirePayouts(db, s, new Date(T.finalAt + 29 * DAY)), 0);
    const offNft = r.get(`${offLink.id}|nft`)!;
    assert.equal(offNft.holdReason, "late_wallet");
    const ret = await expirePayouts(db, s, new Date(T.finalAt + 31 * DAY));
    assert.equal(ret, 2);
    r = await rows();
    assert.equal(r.get(`${none.id}|nft`)!.status, "returned");
    assert.equal(r.get(`${offLink.id}|spoils`)!.status, "returned");
    assert.deepEqual([r.get(`${keep.id}|spoils`)!.status, r.get(`${keep.id}|spoils`)!.holdReason], ["held", "manual"], "Vlad's own hold waits for him");
    assert.deepEqual([r.get(`${offLink.id}|nft`)!.status, r.get(`${offLink.id}|nft`)!.holdReason], ["held", "late_wallet"], "a late wallet waits for the manual check");
    assert.equal(await expirePayouts(db, s, new Date(T.finalAt + 300 * DAY)), 0);
    // Vlad returns a row himself (a wallet that failed the sanctions screening): with a reason, one audit row.
    const keepRow = r.get(`${keep.id}|spoils`)!;
    assert.deepEqual(await returnPayout(db, admin, s, { id: keepRow.id, note: "  " }), { ok: false, error: "needs_note" });
    assert.deepEqual(await returnPayout(db, admin, s, { id: keepRow.id, note: "screening: sanctioned wallet" }), { ok: true });
    assert.deepEqual(await returnPayout(db, admin, s, { id: keepRow.id, note: "again" }), { ok: false, error: "bad_status" });
    assert.deepEqual(await returnPayout(db, admin, s, { id: offNft.id, note: "wallet refused" }), { ok: true });
    const offMint = await db.execute<{ status: string }>(sql`select status from season_nft_mints where payout_id = ${offNft.id}`);
    assert.equal(offMint.rows[0]!.status, "returned");
    r = await rows();
    assert.equal(r.get(`${keep.id}|spoils`)!.status, "returned");
    const mint = await db.execute<{ status: string }>(sql`select status from season_nft_mints where user_id = ${none.id}::uuid`);
    assert.equal(mint.rows[0]!.status, "returned");
    const pub = await seasonResultsView(db, s);
    assert.ok(BigInt(pub.returned.spoils.split(".")[0]!) > 0n && pub.returned.nft >= 1);
  });
});

describe("a SPOILS address changed after the Final waits for Vlad (GS Z-6), whatever season the change was flagged in", () => {
  test("season 2 runs: the address routes flag nothing for season 1 — the share still never moves to a new address without the manual check", async () => {
    const s = await seasonRow();
    const swap = await eligible(); // changes the address to another wallet
    const gone = await eligible(); // removes it, then sets another
    const back = await eligible(); // removes it, then links the same wallet again
    const held = await eligible(); // under Vlad's manual hold when the address changes
    const g = await guild("SWP", [swap.id, gone.id, back.id, held.id]);
    for (const u of [swap.id, gone.id, back.id, held.id]) await earn(u, g, 1_000);
    await toFinal(s, 40_000n * SPOILS);
    const rows = async () => new Map((await seasonPayouts(db, "s1", { kind: "spoils" })).map((r) => [r.userId, r] as const));
    let r = await rows();
    assert.ok([swap, gone, back, held].every((u) => r.get(u.id)!.status === "draft" && r.get(u.id)!.dest === `sol:${u.wallet}`));
    assert.ok((await setPayoutHold(db, admin, s, { id: r.get(held.id)!.id, hold: true, note: "screening" })).ok);
    // Season 2 starts at the end of season 1: the routes take its locks (seasonNow), T−14 of season 2 is far away —
    // a change now raises no Z-6 flag at all (payout-dest.ts afterWalletLock), so the hold cannot come from a flag.
    const START2 = END;
    await db.execute(sql`insert into seasons (id, name, starts_at, ends_at, rules_version, roster_lock_at, status)
      values ('s2', 'Season 2', ${new Date(START2)}, ${new Date(START2 + SEASON_RULES.LENGTH_DAYS * DAY)}, '1.0-draft', ${new Date(START2 + (SEASON_RULES.LENGTH_DAYS - SEASON_RULES.ROSTER_LOCK_DAYS) * DAY)}, 'live')`);
    resetSeasonCache();
    const locks2 = seasonLocks((await listSeasons(db)).find((x) => x.pointsId === "s2")!);
    const at = new Date(T.finalAt + DAY);
    const w1 = await linkWallet(swap.id, at.getTime());
    const sw = await setPayoutDest(db, swap.id, "sol", locks2, at);
    assert.ok(sw.ok && sw.changed && !sw.flagged, "changed after season 1's T−14, flagged in no season");
    await db.execute(sql`update users set wallet_pubkey = null, wallet_linked_at = null where id = any(${`{${gone.id},${back.id},${held.id}}`}::uuid[])`);
    for (const u of [gone.id, back.id, held.id]) assert.ok(await linkGone(db, u, locks2, at));
    const flags = await db.execute<{ n: number }>(sql`select count(*)::int as n from integrity_flags where detector = 'payout_dest'`);
    assert.equal(flags.rows[0]!.n, 0, "no flag of either season");
    // The cron: the changed address waits for Vlad (dest_changed); the removed ones wait for the player.
    await recheckHolds(db, s, new Date(at.getTime() + H));
    r = await rows();
    assert.deepEqual([r.get(swap.id)!.status, r.get(swap.id)!.holdReason, r.get(swap.id)!.dest], ["held", "dest_changed", `sol:${swap.wallet}`], "the row keeps the Final's address");
    assert.deepEqual([r.get(gone.id)!.holdReason, r.get(back.id)!.holdReason, r.get(held.id)!.holdReason], ["no_dest", "no_dest", "manual"]);
    assert.deepEqual((await myPrizes(db, swap.id, at.getTime() + 2 * H)).filter((p) => p.kind === "spoils").map((p) => [p.state, p.deadline]), [["checking", null]]);
    // `gone` sets another wallet: that is a new address too — Vlad's check, never released by the cron.
    await linkWallet(gone.id, at.getTime() + 2 * H);
    assert.ok((await setPayoutDest(db, gone.id, "sol", locks2, new Date(at.getTime() + 2 * H))).ok);
    // `back` links the very wallet of the Final again: the hold's reason is gone, the row goes back to draft.
    await db.execute(sql`update users set wallet_pubkey = ${back.wallet}, wallet_linked_at = ${new Date(at.getTime() + 2 * H)} where id = ${back.id}::uuid`);
    assert.ok((await setPayoutDest(db, back.id, "sol", locks2, new Date(at.getTime() + 2 * H))).ok);
    // `held` sets another wallet under the manual hold.
    const w4 = await linkWallet(held.id, at.getTime() + 2 * H);
    assert.ok((await setPayoutDest(db, held.id, "sol", locks2, new Date(at.getTime() + 2 * H))).ok);
    await recheckHolds(db, s, new Date(at.getTime() + 3 * H));
    r = await rows();
    assert.deepEqual([r.get(gone.id)!.status, r.get(gone.id)!.holdReason], ["held", "dest_changed"]);
    assert.deepEqual([r.get(back.id)!.status, r.get(back.id)!.dest], ["draft", `sol:${back.wallet}`]);
    assert.equal(r.get(held.id)!.holdReason, "manual");
    // A dest_changed row never expires (it waits for Vlad, not the player).
    assert.equal(await expirePayouts(db, s, new Date(T.finalAt + 300 * DAY)), 0);
    // The approval reads the address again too: a draft whose address changed (here to a linked iDos account, current
    // and unflagged) is held, never approved to the new address.
    const idos = await withIdos(back.id, at.getTime() + 4 * H);
    assert.deepEqual(await approvePayouts(db, admin, s, { ids: [r.get(back.id)!.id], screened: true }), { ok: true, approved: 0, granted: 0, held: 1 });
    assert.deepEqual(
      (await seasonPayouts(db, "s1", { ids: [r.get(back.id)!.id] })).map((x) => [x.status, x.holdReason, x.dest]),
      [["held", "dest_changed", `sol:${back.wallet}`]],
      `not idos:${idos}`,
    );
    // Vlad checks the new address: the release adopts it, then it is approved to it.
    assert.deepEqual(await setPayoutHold(db, admin, s, { id: r.get(swap.id)!.id, hold: false, note: "new wallet checked" }), { ok: true, status: "draft" });
    assert.equal((await seasonPayouts(db, "s1", { ids: [r.get(swap.id)!.id] }))[0]!.dest, `sol:${w1}`);
    assert.deepEqual(await approvePayouts(db, admin, s, { ids: [r.get(swap.id)!.id], screened: true }), { ok: true, approved: 1, granted: 0, held: 0 });
    // Under the manual hold the release first shows the changed address; the next one is the check of it.
    assert.deepEqual(await setPayoutHold(db, admin, s, { id: r.get(held.id)!.id, hold: false }), { ok: false, error: "still_held", reason: "dest_changed" });
    assert.equal((await seasonPayouts(db, "s1", { ids: [r.get(held.id)!.id] }))[0]!.holdReason, "dest_changed");
    assert.deepEqual(await setPayoutHold(db, admin, s, { id: r.get(held.id)!.id, hold: false, note: "checked" }), { ok: true, status: "draft" });
    assert.equal((await seasonPayouts(db, "s1", { ids: [r.get(held.id)!.id] }))[0]!.dest, `sol:${w4}`);
  });
});

describe("the address routes judge a change by the season still paying (payoutDestLocks), not only the running one", () => {
  test("season 2 runs, season 1 is under review: a change raises season 1's Z-6 flag — the share is kept at the Final and held for the check", async () => {
    const s = await seasonRow();
    const keep = await eligible({ walletAt: null });
    await withIdos(keep.id); // an iDos address by T−14
    const other = await eligible();
    const g = await guild("PDL", [keep.id, other.id]);
    for (const u of [keep.id, other.id]) await earn(u, g, 1_000);
    const START2 = END;
    await db.execute(sql`insert into seasons (id, name, starts_at, ends_at, rules_version, roster_lock_at, status)
      values ('s2', 'Season 2', ${new Date(START2)}, ${new Date(START2 + SEASON_RULES.LENGTH_DAYS * DAY)}, '1.0-draft', ${new Date(START2 + (SEASON_RULES.LENGTH_DAYS - SEASON_RULES.ROSTER_LOCK_DAYS) * DAY)}, 'live')`);
    resetSeasonCache();
    const at = T.draftAt + DAY; // season 2 has started; season 1's review runs
    const locks = await payoutDestLocks(db, at);
    assert.deepEqual(locks.map((l) => l.seasonId), ["s1"], "season 1 is still paying: its locks, not season 2's");
    // The player switches to a wallet during the review (a re-auth in the route; here the lib).
    await linkWallet(keep.id, at);
    const r = await setPayoutDest(db, keep.id, "sol", locks, new Date(at));
    assert.ok(r.ok && r.changed && r.flagged);
    assert.equal(r.ok && r.dto.lockAt, new Date(WLOCK).toISOString(), "the dialog shows season 1's T−14");
    await toFinal(s, 20_000n * SPOILS);
    const m = (await storedManifest(db, s, "final"))!.body;
    assert.ok(spoilsOf(m, keep.id) && BigInt(spoilsOf(m, keep.id)!.amount!) > 0n, "an address by T−14, changed during the review: the share stays");
    const row = (await seasonPayouts(db, "s1", { kind: "spoils" })).find((x) => x.userId === keep.id)!;
    assert.deepEqual([row.status, row.holdReason], ["held", "payout_dest_flag"]);
    // After season 1's payout window only season 2 counts (its T−14 not reached: nothing is flagged).
    const later = await payoutDestLocks(db, END + (SEASON_RULES.FINAL_DAYS + SEASON_RULES.PRIZE.UNCLAIMED_DAYS + 1) * DAY);
    assert.deepEqual(later.map((l) => l.seasonId), ["s2"]);
  });

  test("the merge lock of a season under review holds while the next season runs (GS §5.7: from T−21 until the payout)", async () => {
    await seasonRow();
    const member = await eligible();
    const g = await guild("MRG", [member.id]);
    await earn(member.id, g, 1_000);
    const alt = await user(1);
    await db.execute(sql`insert into seasons (id, name, starts_at, ends_at, rules_version, roster_lock_at, status)
      values ('s2', 'Season 2', ${new Date(END)}, ${new Date(END + SEASON_RULES.LENGTH_DAYS * DAY)}, '1.0-draft', ${new Date(END + (SEASON_RULES.LENGTH_DAYS - SEASON_RULES.ROSTER_LOCK_DAYS) * DAY)}, 'live')`);
    resetSeasonCache();
    // Season 2 is the running one (seasonNow); season 1's top-10 roster is still locked until its Final.
    await assert.rejects(executeMerge(db, member.id, alt, new Date(T.draftAt + DAY)), (e: unknown) => e instanceof MergeRefused && e.code === "season_lock");
    // After season 1's Final window the lock is over.
    await executeMerge(db, member.id, alt, new Date(END + (SEASON_RULES.FINAL_DAYS + 1) * DAY));
  });
});

describe("the NFT goes to the linked Solana wallet (GS Z-6, §7.5)", () => {
  test("SPOILS to iDos, the NFT to the wallet linked by T−14; one linked after T−14 waits for the manual check; none — until one is linked", async () => {
    const s = await seasonRow();
    const linked = await eligible({ walletAt: null });
    const late = await eligible({ walletAt: null });
    const none = await eligible({ walletAt: null });
    const relink = await eligible();
    await withIdos(linked.id);
    await withIdos(late.id);
    await withIdos(none.id);
    const w1 = await linkWallet(linked.id, START + 2 * DAY);
    const w2 = await linkWallet(late.id, WLOCK + DAY);
    const g = await guild("IDW", [linked.id, late.id, none.id, relink.id]);
    for (const u of [linked.id, late.id, none.id, relink.id]) await earn(u, g, 1_000);
    await toFinal(s, 30_000n * SPOILS);
    const m = (await storedManifest(db, s, "final"))!.body;
    assert.equal(m.lines.filter((l) => l.kind === "spoils").length, 4, "an iDos account (or a wallet) by T−14: every one keeps the SPOILS share");
    const rows = async () => new Map((await seasonPayouts(db, "s1")).map((r) => [`${r.userId}|${r.kind}`, r] as const));
    let r = await rows();
    assert.deepEqual([r.get(`${linked.id}|spoils`)!.status, r.get(`${linked.id}|spoils`)!.dest?.startsWith("idos:")], ["draft", true]);
    assert.deepEqual([r.get(`${linked.id}|nft`)!.status, r.get(`${linked.id}|nft`)!.dest], ["draft", `sol:${w1}`], "the NFT to the linked wallet at once");
    assert.deepEqual([r.get(`${late.id}|nft`)!.status, r.get(`${late.id}|nft`)!.holdReason], ["held", "late_wallet"]);
    assert.deepEqual([r.get(`${none.id}|nft`)!.status, r.get(`${none.id}|nft`)!.holdReason], ["held", "no_wallet"]);
    const owner = async (u: string) => (await db.execute<{ owner: string | null }>(sql`select owner from season_nft_mints where user_id = ${u}::uuid`)).rows[0]!.owner;
    assert.equal(await owner(linked.id), w1);
    assert.equal(await owner(late.id), w2);
    // `none` links a wallet after the Final (within NFT_WALLET_WAIT_DAYS): no SPOILS destination change, no Z-6 flag —
    // the NFT waits for the manual check of a wallet linked after T−14, the share stays as it was.
    const w3 = await linkWallet(none.id, T.finalAt + 5 * DAY);
    await recheckHolds(db, s, new Date(T.finalAt + 5 * DAY + H));
    r = await rows();
    assert.deepEqual([r.get(`${none.id}|nft`)!.status, r.get(`${none.id}|nft`)!.holdReason], ["held", "late_wallet"]);
    assert.equal(r.get(`${none.id}|spoils`)!.status, "draft");
    const flags = await db.execute<{ n: number }>(sql`select count(*)::int as n from integrity_flags where detector = 'payout_dest'`);
    assert.equal(flags.rows[0]!.n, 0);
    assert.deepEqual(await setPayoutHold(db, admin, s, { id: r.get(`${none.id}|nft`)!.id, hold: false, note: "wallet checked" }), { ok: true, status: "draft" });
    assert.equal(await owner(none.id), w3);
    // `relink` had its wallet by T−14 (draft at the Final) and links another one before the approval: the approval
    // reads it again — a wallet linked after T−14 is held for the manual check, never approved past it.
    assert.equal(r.get(`${relink.id}|nft`)!.status, "draft");
    const w5 = await linkWallet(relink.id, T.finalAt + 2 * DAY);
    const relinkNft = r.get(`${relink.id}|nft`)!.id;
    assert.deepEqual(await approvePayouts(db, admin, s, { ids: [relinkNft], screened: true }), { ok: true, approved: 0, granted: 0, held: 1 });
    r = await rows();
    assert.deepEqual([r.get(`${relink.id}|nft`)!.status, r.get(`${relink.id}|nft`)!.holdReason], ["held", "late_wallet"]);
    assert.deepEqual(await setPayoutHold(db, admin, s, { id: relinkNft, hold: false, note: "new wallet checked" }), { ok: true, status: "draft" });
    // Approved and batched to that wallet; a wallet changed after the approval holds the row (dest_changed).
    const nftIds = [r.get(`${linked.id}|nft`)!.id, r.get(`${none.id}|nft`)!.id, relinkNft];
    assert.deepEqual(await approvePayouts(db, admin, s, { ids: nftIds, screened: true }), { ok: true, approved: 3, granted: 0, held: 0 }, "the checked wallets pass");
    const w4 = await linkWallet(linked.id, T.finalAt + 6 * DAY);
    const o = { authority: Keypair.generate().publicKey.toBase58(), collection: Keypair.generate().publicKey.toBase58(), uriBase: "https://spoils.example", blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 500 };
    const b = await buildNftBatch(db, s, o);
    assert.ok(b.ok);
    assert.deepEqual(b.batch.txs.flatMap((t) => t.payoutIds).sort((x, y) => x - y), [r.get(`${none.id}|nft`)!.id, relinkNft].sort((x, y) => x - y));
    assert.deepEqual(b.batch.skipped, [{ id: r.get(`${linked.id}|nft`)!.id, reason: "dest_changed" }]);
    const owners = b.batch.txs.flatMap((t) => Transaction.from(Buffer.from(t.base64, "base64")).instructions.map((ix) => ix.keys[4]!.pubkey.toBase58()));
    assert.deepEqual(owners.sort(), [w3, w5].sort(), "the owners of the new assets: the checked wallets");
    // The held `linked` row: its new wallet came after T−14 — the release first shows `late_wallet`, the next one is
    // Vlad's check (never a release past it).
    const linkedNft = r.get(`${linked.id}|nft`)!.id;
    assert.deepEqual(await setPayoutHold(db, admin, s, { id: linkedNft, hold: false }), { ok: false, error: "still_held", reason: "late_wallet" });
    assert.equal((await seasonPayouts(db, "s1", { ids: [linkedNft] }))[0]!.holdReason, "late_wallet");
    assert.deepEqual(await setPayoutHold(db, admin, s, { id: linkedNft, hold: false, note: "checked" }), { ok: true, status: "draft" });
    assert.equal((await seasonPayouts(db, "s1", { ids: [linkedNft] }))[0]!.walletChecked, w4);
    // The batch checks it once more (defence in depth): an approved row whose late wallet carries no check of Vlad's
    // (here: the check wiped) is held `late_wallet` at the build, never minted.
    assert.ok((await approvePayouts(db, admin, s, { ids: [linkedNft], screened: true })).ok);
    await db.execute(sql`update season_payouts set wallet_checked = null where id = ${linkedNft}`);
    const b2 = await buildNftBatch(db, s, { ...o, lastValidBlockHeight: 600 });
    assert.deepEqual(b2, { ok: false, error: "nothing" });
    assert.deepEqual((await seasonPayouts(db, "s1", { ids: [linkedNft] })).map((x) => [x.status, x.holdReason]), [["held", "late_wallet"]]);
  });
});

describe("what a season leaves unpaid goes to the next season's fund (GS §7.3)", () => {
  test("the final manifest's unallocated total and the returned shares are carried into the next Final, each once", async () => {
    const s = await seasonRow();
    // Season 1: a 3 : 1 guild — the cap cuts 1/4 of S_1; places 2 and 3 empty; b's share is held and returned.
    const a = await eligible();
    const b = await eligible();
    const g = await guild("CRY", [a.id, b.id]);
    await earn(a.id, g, 3_000);
    await earn(b.id, g, 1_000);
    await toFinal(s, 40_000n * SPOILS);
    const m1 = (await storedManifest(db, s, "final"))!.body;
    assert.equal(BigInt(m1.totals.unallocated), 25_000n * SPOILS, "cap cut 5 000 + places 2 and 3 20 000");
    const bRow = (await seasonPayouts(db, "s1", { kind: "spoils" })).find((r) => r.userId === b.id)!;
    assert.ok((await setPayoutHold(db, admin, s, { id: bRow.id, hold: true, note: "screening failed" })).ok);
    assert.equal(await expirePayouts(db, s, new Date(T.finalAt + 31 * DAY)), 0, "Vlad's hold never expires");
    assert.deepEqual(await returnPayout(db, admin, s, { id: bRow.id, note: "screening failed" }, new Date(T.finalAt + 31 * DAY)), { ok: true });
    // Season 2 starts at the end of season 1.
    const START2 = END;
    const END2 = START2 + SEASON_RULES.LENGTH_DAYS * DAY;
    await db.execute(sql`insert into seasons (id, name, starts_at, ends_at, rules_version, roster_lock_at, status)
      values ('s2', 'Season 2', ${new Date(START2)}, ${new Date(END2)}, '1.0-draft', ${new Date(END2 - SEASON_RULES.ROSTER_LOCK_DAYS * DAY)}, 'live')`);
    resetSeasonCache();
    const s2 = (await listSeasons(db)).find((x) => x.pointsId === "s2")!;
    const carry = await fundCarry(db, s2);
    assert.equal(carry.total, 30_000n * SPOILS, "25 000 unallocated + 5 000 returned");
    assert.deepEqual(carry.parts.map((p) => [p.seasonId, p.unallocated, p.returned, p.returnedIds]), [["s1", 25_000n * SPOILS, 5_000n * SPOILS, [bRow.id]]]);
    // A season-2 guild of one recipient, through its own end.
    const c = await user();
    await db.execute(sql`insert into season_passes (season_id, user_id, created_at) values ('s2', ${c}::uuid, ${new Date(START2 - DAY)})`);
    await withWallet(c, START2 + DAY);
    for (let k = 0; k < SEASON_RULES.Z.MIN_SESSIONS; k++) {
      await db.execute(sql`insert into raid_exits (entry_id, match_id, user_id, exit, report, at, on_map_ms)
        values (${randomUUID()}::uuid, ${randomUUID()}::uuid, ${c}::uuid, 'extract', '{}'::jsonb, ${new Date(START2 + 5 * DAY + k * H)}, ${SEASON_RULES.MIN_SESSION_MS})`);
    }
    const g2 = await guild("NXT", [c], START2 - 10 * DAY);
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('s2', ${g2}::uuid, ${c}::uuid, 'extract', ${randomUUID()}, 2000, 2000, ${new Date(START2).toISOString().slice(0, 10)}::date, ${new Date(START2 + 3 * DAY)})`);
    const T2 = endTimeline(s2)!;
    await db.transaction((tx) => writeDraftResults(tx, s2, new Date(T2.draftAt)));
    await reviewAll(s2, T2.draftAt + H);
    assert.ok((await goProvisional(db, admin, s2, new Date(T2.provisionalAt))).ok);
    const prov = (await storedManifest(db, s2, "provisional"))!;
    assert.equal(prov.fundBase, 30_000n * SPOILS, "the Provisional splits the carried fund");
    // The recipients' own view with a final and a provisional season: each sees only its own lines and rows.
    assert.deepEqual((await myPrizes(db, c, T2.provisionalAt + H)).map((p) => [p.seasonId, p.kind, p.state, p.tag]), [["s2", "spoils", "provisional", "NXT"], ["s2", "nft", "provisional", "NXT"]]);
    assert.deepEqual((await myPrizes(db, b.id, T2.provisionalAt + H)).map((p) => [p.seasonId, p.kind, p.state, p.tag]), [["s1", "nft", "preparing", "CRY"], ["s1", "spoils", "returned", "CRY"]]);
    const fin = await finalizeSeason(db, admin, s2, { fundExtraBase: 1_000n * SPOILS, reason: "sponsor" }, new Date(T2.finalAt + H));
    assert.ok(fin.ok && !fin.existed, JSON.stringify(fin));
    const m2 = (await storedManifest(db, s2, "final"))!;
    assert.equal(m2.fundBase, 31_000n * SPOILS);
    assert.deepEqual(m2.body.fundSources, { pool: "0", carry: [{ seasonId: "s1", unallocated: (25_000n * SPOILS).toString(), returned: (5_000n * SPOILS).toString() }], extra: (1_000n * SPOILS).toString() });
    const carried = await db.execute<{ m: string | null; p: string | null }>(sql`
      select (select carried_to from season_manifests where season_id = 's1' and kind = 'final') as m, (select carried_to from season_payouts where id = ${bRow.id}) as p`);
    assert.deepEqual(carried.rows[0], { m: "s2", p: "s2" });
    const log = await db.execute<{ param: string; reason: string }>(sql`select param, reason from season_rules_changelog where season_id = 's2' order by id`);
    assert.deepEqual(log.rows.map((x) => x.param), ["status", "prize_fund_carry", "prize_fund"]);
    assert.match(log.rows[1]!.reason, /s1 30000/);
    const pub = await seasonResultsView(db, s2);
    assert.deepEqual(pub.fundSources, { pool: "0", carry: [{ season: "Season 1 — Founders", amount: "30000" }], extra: "1000" });
    // Both seasons stay published: S1's results (and its NFTs' link) after S2 ended; the default is the latest with results.
    const later = T2.finalAt + 2 * DAY;
    assert.deepEqual((await endedSeasons(db, later)).map((x) => [x.season.pointsId, x.state]), [["s1", "final"], ["s2", "final"]]);
    assert.equal((await resultsSeason(db, later))!.pointsId, "s2");
    assert.equal((await resultsSeason(db, later, "s1"))!.pointsId, "s1");
    assert.equal(await resultsSeason(db, later, "s9"), null);
    assert.equal(await resultsSeason(db, END - DAY, "s1"), null, "not before its end");
    const s1pub = await seasonResultsView(db, (await resultsSeason(db, later, "s1"))!);
    assert.deepEqual([s1pub.state, s1pub.manifestSha256], ["final", (await storedManifest(db, s, "final"))!.sha256]);
    // Nothing is carried twice: a season after s2 sees only s2's own leftovers — and a share of s1 returned late (after
    // s2's Final) is carried by that one.
    const s3 = { pointsId: "s3", startsAt: END2 + 1 };
    const before = await fundCarry(db, s3);
    assert.deepEqual(before.parts.map((p) => p.seasonId), ["s2"]);
    assert.equal(before.total, BigInt(m2.body.totals.unallocated));
    const aRow = (await seasonPayouts(db, "s1", { kind: "spoils" })).find((r) => r.userId === a.id)!;
    await db.execute(sql`update season_payouts set status = 'returned' where id = ${aRow.id}`);
    const after = await fundCarry(db, s3);
    assert.equal(after.total, before.total + aRow.amount);
    assert.deepEqual(after.parts.find((p) => p.seasonId === "s1"), { seasonId: "s1", unallocated: 0n, returned: aRow.amount, returnedIds: [aRow.id], manifest: false });
    // S2 ended without results yet: the default stays on S1 (the latest with a manifest).
    await db.execute(sql`delete from season_manifests where season_id = 's2'`);
    assert.equal((await resultsSeason(db, later))!.pointsId, "s1");
  });
});

describe("the review, the Provisional and the Final (GS §7.2, §7.4, §1)", () => {
  test("Z-9 removes the lower sister; another rule needs a confirmed flag and A-14; the gates of the Provisional and the Final", async () => {
    const s = await seasonRow();
    const tags = ["AAA", "BBB", "CCC", "DDD"];
    const gs: string[] = [];
    const leaders: string[] = [];
    for (const [k, tag] of tags.entries()) {
      const a = await eligible();
      const b = await eligible();
      const g = await guild(tag, [a.id, b.id]);
      await earn(a.id, g, 4_000 - k * 500);
      await earn(b.id, g, 1_000);
      gs.push(g);
      leaders.push(a.id);
    }
    // Before T: no review.
    assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: gs[0]!, check: "flags", ok: true }, new Date(END - H)), { ok: false, error: "not_in_review" });
    assert.equal((await reviewState(db, s, END - H)).phase, "live");
    assert.equal((await reviewState(db, s, END + H)).phase, "grace");
    await db.transaction((tx) => writeDraftResults(tx, s, new Date(T.draftAt)));
    let st = await reviewState(db, s, T.draftAt + H);
    assert.equal(st.phase, "review");
    assert.deepEqual(st.guilds.map((g) => [g.place, g.tag]), [[1, "AAA"], [2, "BBB"], [3, "CCC"], [4, "DDD"]]);
    assert.equal(st.guilds[0]!.checks.length, 10);
    assert.deepEqual(st.guilds[3]!.checks.map((c) => c.n), [1, 3, 4, 6, 9], "places 4–10: items 1, 3, 4, 6, 9");
    assert.match(st.guilds[0]!.checks.find((c) => c.key === "eligibility")!.info!, /с правом: 2/);
    assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: gs[3]!, check: "replays", ok: true }, new Date(T.draftAt + H)), { ok: false, error: "bad_check" });
    // Z-9: a confirmed sister pair AAA–BBB removes BBB (the lower one); CCC and DDD move up.
    await db.execute(sql`insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, season_id, user_ids, status)
      values ('Z-9', 'sister_guilds', 'pair', ${`${gs[0]}:${gs[1]}`}, 'self', 's:s1', 's1', '{}'::uuid[], 'confirmed')`);
    st = await reviewState(db, s, T.draftAt + H);
    assert.equal(st.sisters[0]!.removes, gs[1]);
    assert.equal(st.complete, false, "a sister to remove: not complete");
    assert.deepEqual(await removeGuild(db, admin, s, { guildId: gs[0]!, rule: "Z-9" }, new Date(T.draftAt + H)), { ok: false, error: "not_sister" }, "the upper one stays");
    assert.deepEqual(await applySisterRule(db, admin, s, new Date(T.draftAt + H)), { ok: true, removed: [gs[1]!] });
    st = await reviewState(db, s, T.draftAt + 2 * H);
    assert.deepEqual(st.guilds.map((g) => [g.place, g.tag]), [[1, "AAA"], [2, "CCC"], [3, "DDD"]]);
    assert.deepEqual(st.removed.map((r) => [r.tag, r.rule]), [["BBB", "Z-9"]]);
    // A guild-wide removal under another rule: a confirmed flag of that guild and A-14.
    assert.deepEqual(await removeGuild(db, admin, s, { guildId: gs[3]!, rule: "A-1" }, new Date(T.draftAt + H)), { ok: false, error: "needs_flag" });
    const f = await db.execute<{ id: number }>(sql`insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, season_id, user_ids, guild_id, status)
      values ('A-1', 'loot_rate', 'guild', ${gs[3]!}, 'self', 's:s1', 's1', ${`{${leaders[3]}}`}::uuid[], ${gs[3]!}::uuid, 'open') returning id`);
    const flagId = Number(f.rows[0]!.id);
    assert.deepEqual(await removeGuild(db, admin, s, { guildId: gs[3]!, rule: "A-1", flagId }, new Date(T.draftAt + H)), { ok: false, error: "flag_not_confirmed" });
    await db.execute(sql`update integrity_flags set status = 'confirmed' where id = ${flagId}`);
    const noEvidence = await removeGuild(db, admin, s, { guildId: gs[3]!, rule: "A-1", flagId }, new Date(T.draftAt + H));
    assert.deepEqual(noEvidence, { ok: false, error: "guild_sanction", missing: ["evidence"] }, "the leader is flagged (involvement), no evidence of its side");
    assert.deepEqual(await removeGuild(db, admin, s, { guildId: gs[3]!, rule: "A-1", flagId, replayRoutes: true }, new Date(T.draftAt + H)), { ok: true });
    assert.deepEqual(await restoreGuild(db, admin, s, { guildId: gs[3]!, note: "appeal granted" }, new Date(T.draftAt + 2 * H)), { ok: true });
    assert.deepEqual(await restoreGuild(db, admin, s, { guildId: gs[3]! }, new Date(T.draftAt + 2 * H)), { ok: false, error: "not_removed" });
    // The Provisional: not before T+5 d, not with the checklist open.
    assert.deepEqual(await goProvisional(db, admin, s, new Date(T.provisionalAt - H)), { ok: false, error: "too_early" });
    assert.deepEqual(await goProvisional(db, admin, s, new Date(T.provisionalAt)), { ok: false, error: "review_incomplete" });
    await reviewAll(s, T.provisionalAt);
    const prov = await goProvisional(db, admin, s, new Date(T.provisionalAt + DAY));
    assert.ok(prov.ok);
    assert.equal((await reviewState(db, s, T.provisionalAt + DAY)).phase, "provisional");
    // The Final: from T+8 d, after the 72 h of appeals, without an open appeal.
    const fund = 90_000n * SPOILS;
    assert.deepEqual(await finalizeSeason(db, admin, s, { fundExtraBase: fund, reason: "seed" }, new Date(T.finalAt - H)), { ok: false, error: "too_early" });
    assert.deepEqual(await finalizeSeason(db, admin, s, { fundExtraBase: fund, reason: "seed" }, new Date(T.finalAt + H)), { ok: false, error: "appeal_window" }, "72 h from the Provisional at T+6 d");
    assert.deepEqual(await finalizeSeason(db, admin, s, { fundExtraBase: fund }, new Date(T.finalAt + 2 * DAY)), { ok: false, error: "bad_fund" }, "an addition needs a public reason");
    const sanction = await db.execute<{ id: number }>(sql`insert into user_sanctions (user_id, kind, scope, season_id, reason, source)
      values (${leaders[2]!}::uuid, 'warn', 'account', null, 'test', 'admin') returning id`);
    await db.execute(sql`insert into sanction_appeals (sanction_id, user_id, text) values (${sanction.rows[0]!.id}, ${leaders[2]!}::uuid, 'not me')`);
    const blocked = await finalizeSeason(db, admin, s, { fundExtraBase: fund, reason: "seed" }, new Date(T.finalAt + 2 * DAY));
    assert.deepEqual(blocked, { ok: false, error: "open_appeals", detail: "1" });
    await db.execute(sql`update sanction_appeals set status = 'upheld'`);
    const fin = await finalizeSeason(db, admin, s, { fundExtraBase: fund, reason: "seed" }, new Date(T.finalAt + 2 * DAY));
    assert.ok(fin.ok && !fin.existed);
    const m = (await storedManifest(db, s, "final"))!.body;
    assert.deepEqual(m.places.map((p) => p.guildId), [gs[0], gs[2], gs[3]]);
    assert.deepEqual(m.removed, [{ guildId: gs[1], rule: "Z-9" }]);
    assert.deepEqual(m.lines.filter((l) => l.kind === "nft").map((l) => l.tier).sort(), ["bronze", "bronze", "gold", "gold", "silver", "silver"]);
    // The season row is final with a public changelog line; the results are final; the prize tags are held for good.
    resetSeasonCache();
    assert.equal((await listSeasons(db)).find((x) => x.pointsId === "s1")!.status, "final");
    const log = await db.execute<{ param: string; new_value: unknown }>(sql`select param, new_value from season_rules_changelog where season_id = 's1' order by id`);
    assert.deepEqual(log.rows.map((x) => x.param), ["status", "prize_fund"]);
    const results = await db.execute<{ tag: string; status: string; prize_rank: number | null }>(sql`
      select g.tag, r.status, r.prize_rank from season_results r join guilds g on g.id = r.guild_id order by r.pos`);
    assert.deepEqual(results.rows.map((x) => [x.tag, x.status, x.prize_rank]), [["AAA", "final", 1], ["BBB", "removed", null], ["CCC", "final", 2], ["DDD", "final", 3]]);
    const holds = await db.execute<{ tag: string; reason: string; until: Date | null }>(sql`select tag, reason, until from guild_tag_holds order by tag`);
    assert.deepEqual(holds.rows.map((x) => [x.tag, x.reason, x.until]), [["AAA", "prize", null], ["CCC", "prize", null], ["DDD", "prize", null]]);
    assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: gs[0]!, check: "flags", ok: false }, new Date(T.finalAt + 3 * DAY)), { ok: false, error: "not_in_review" });
    const audit = await db.execute<{ action: string }>(sql`select distinct action from admin_audit order by 1`);
    assert.deepEqual(audit.rows.map((x) => x.action), ["season_final", "season_provisional", "season_review_check", "season_review_remove", "season_review_restore"]);
  });

  test("a removal during the appeals returns the results to a draft; the Provisional again restarts the 72 h", async () => {
    const s = await seasonRow();
    const gs: string[] = [];
    for (const [k, tag] of ["PA", "PB"].entries()) {
      const a = await eligible();
      const g = await guild(tag, [a.id]);
      await earn(a.id, g, 3_000 - k * 500);
      gs.push(g);
    }
    await db.transaction((tx) => writeDraftResults(tx, s, new Date(T.draftAt)));
    await reviewAll(s, T.draftAt + H);
    assert.ok((await goProvisional(db, admin, s, new Date(T.provisionalAt))).ok);
    await db.execute(sql`insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, season_id, user_ids, status)
      values ('Z-9', 'sister_guilds', 'pair', ${`${gs[0]}:${gs[1]}`}, 'self', 's:s1', 's1', '{}'::uuid[], 'confirmed')`);
    assert.deepEqual(await applySisterRule(db, admin, s, new Date(T.provisionalAt + DAY)), { ok: true, removed: [gs[1]!] });
    assert.equal(await storedManifest(db, s, "provisional"), null, "the provisional manifest is withdrawn");
    assert.equal((await reviewState(db, s, T.provisionalAt + DAY)).phase, "review");
    const again = await goProvisional(db, admin, s, new Date(T.provisionalAt + 2 * DAY));
    assert.ok(again.ok, "the checklist of the remaining guild is still complete");
    assert.equal((await storedManifest(db, s, "provisional"))!.createdAt, T.provisionalAt + 2 * DAY);
    assert.deepEqual(await finalizeSeason(db, admin, s, { fundExtraBase: SPOILS, reason: "seed" }, new Date(T.provisionalAt + 2 * DAY + SEASON_RULES.APPEAL_MS - 1)), { ok: false, error: "appeal_window" });
    assert.ok((await finalizeSeason(db, admin, s, { fundExtraBase: SPOILS, reason: "seed" }, new Date(T.provisionalAt + 2 * DAY + SEASON_RULES.APPEAL_MS))).ok);
  });

  test("the checklist's data hints (GS §7.4): flags by side, wallet roots and dev_h, spikes and the uncontested share, passive deaths, donation reasons", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const b = await eligible();
    const g = await guild("HNT", [a.id, b.id]);
    await earn(a.id, g, 1_200);
    await earn(b.id, g, 1_200);
    await earn(a.id, g, 6_000, [7]); // one week far above the guild's median week
    // 1. Open flags: one of the guild's own side, one of the victim side (A-2: a signal).
    await db.execute(sql`insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, season_id, user_ids, guild_id, status)
      values ('A-2', 'pvp_matrix', 'guild', ${`${g}>x`}, 'killer', 's:s1', 's1', '{}'::uuid[], ${g}::uuid, 'open'),
             ('A-2', 'passive_victim', 'user', ${`${a.id}<x`}, 'victim', 's:s1', 's1', ${`{${a.id}}`}::uuid[], null, 'open')`);
    // 3. A shared funding root (before the link) and a shared device hash on two days.
    const funder = Keypair.generate().publicKey.toBase58();
    for (const u of [a, b]) {
      await db.execute(sql`insert into wallet_roots (wallet, status, path, root) values (${u.wallet}, 'resolved', ${JSON.stringify([{ wallet: funder, sig: "x", at: START }])}::jsonb, ${funder})`);
      for (const d of [1, 2]) {
        await db.execute(sql`insert into session_marks (user_id, day, kind, hash, salt) values (${u.id}::uuid, ${new Date(T.draftAt - d * DAY).toISOString().slice(0, 10)}::date, 'dev', 'devhash1', 'salt1')`);
      }
    }
    // 4. Donations: uncontested rows (×0.5) and a late spike (A-12) over small earlier ones.
    const week = (at: number) => new Date(START + Math.floor((at - START) / WEEK) * WEEK).toISOString().slice(0, 10);
    const donate = async (u: string, raw: number, at: number, reason: string | null) =>
      db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at, zero_reason)
        values ('s1', ${g}::uuid, ${u}::uuid, 'donate', ${randomUUID()}, ${raw}, ${reason === "uncontested" ? raw / 2 : reason ? 0 : raw}, ${week(at)}::date, ${new Date(at)}, ${reason})`);
    // Weeks 1 and 3: an uncontested haul worth more than the week's other points (A-6 over half).
    for (const k of [1, 2, 3, 4]) await donate(b.id, k % 2 ? 600 : 30, inWeek(k), k % 2 ? "uncontested" : null);
    await donate(b.id, 300, END - 10 * H, null);
    await donate(a.id, 30, inWeek(5), "late_donation");
    // 5. Ranked kills by the guild's sessions: two victims never shot (passive), one fought back.
    for (const [k, shots] of [0, 0, 5].entries()) {
      const match = randomUUID();
      const killerEntry = randomUUID();
      const victimEntry = randomUUID();
      const victim = await user();
      const at = new Date(inWeek(3, k * H));
      await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, guild_id, status, created_at) values (${killerEntry}::uuid, ${match}::uuid, 1, ${a.id}::uuid, ${g}::uuid, 'exited', ${new Date(at.getTime() - H)})`);
      await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, status, created_at) values (${victimEntry}::uuid, ${match}::uuid, 1, ${victim}::uuid, 'exited', ${new Date(at.getTime() - H)})`);
      await db.execute(sql`insert into raid_exits (entry_id, match_id, user_id, exit, report, at) values (${victimEntry}::uuid, ${match}::uuid, ${victim}::uuid, 'dead',
        ${JSON.stringify({ stats: { shotsFired: shots, dmgDealt: shots * 10 } })}::jsonb, ${at})`);
      await db.execute(sql`insert into pvp_kills (killer_id, victim_id, match_id, entry_id, ranked, at) values (${a.id}::uuid, ${victim}::uuid, ${match}::uuid, ${killerEntry}::uuid, true, ${at})`);
    }
    await db.transaction((tx) => writeDraftResults(tx, s, new Date(T.draftAt)));
    const st = await reviewState(db, s, T.draftAt + H);
    const info = (key: string) => st.guilds[0]!.checks.find((c) => c.key === key)!.info!;
    assert.match(info("flags"), /открытых флагов гильдии и участников: 2 — сторона убийцы и своя: 1; сторона жертвы \(A-2: сигнал, не провал\): 1/);
    assert.match(info("links"), /пар с общим корнем кошелька: 1; пар с общим dev_h: 1; корень найден у 2 из 2/);
    assert.match(info("score_mix"), /всплески \(неделя > 3× медианы недель гильдии\): \d{4}-\d{2}-\d{2}/);
    assert.match(info("score_mix"), /неоспоренное: [\d.]+% очков, недель > 50% \(A-6\): 2/);
    assert.match(info("score_mix"), /донат-всплески последних 72 ч \(A-12\): 1/);
    assert.match(info("pvp"), /пассивные смерти жертв \(без выстрела и урона\): 2 из 3 убийств с отчётом жертвы \(66\.7%; всего убийств 3\)/);
    assert.match(info("resources"), /uncontested «Uncontested event ×0\.5» ×2/);
    assert.match(info("resources"), /late_donation «[^»]+» ×1/);
    assert.match(info("resources"), /WP-10: единиц засчитано \d+, проходят P-4 \d+/);
  });

  test("the draft is never rewritten over a Provisional or a Final (the «Пересчитать черновик» button)", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const g = await guild("DRF", [a.id]);
    await earn(a.id, g, 2_000);
    assert.deepEqual(await redraftResults(db, admin, s, new Date(END - H)), { ok: false, error: "not_in_review" }, "not before T");
    assert.deepEqual(await redraftResults(db, admin, s, new Date(T.draftAt)), { ok: true, rows: 1 });
    await reviewAll(s, T.draftAt + H);
    assert.ok((await goProvisional(db, admin, s, new Date(T.provisionalAt))).ok);
    const statuses = async () => (await db.execute<{ status: string }>(sql`select distinct status from season_results where season_id = 's1'`)).rows.map((x) => x.status);
    // During the appeals: refused, the results stay Provisional with their manifest.
    assert.deepEqual(await redraftResults(db, admin, s, new Date(T.provisionalAt + H)), { ok: false, error: "not_draft" });
    assert.deepEqual(await statuses(), ["provisional"]);
    assert.ok(await storedManifest(db, s, "provisional"));
    await assert.rejects(db.transaction((tx) => writeDraftResults(tx, s, new Date(T.provisionalAt + H))), /results are provisional/, "the writer itself refuses too");
    assert.deepEqual(await statuses(), ["provisional"]);
    // The cron in the appeals writes no draft either.
    const run = await runSeasonFinal(db, new Date(T.provisionalAt + 2 * H));
    assert.deepEqual([run[0]!.phase, run[0]!.draft], ["provisional", undefined]);
    // After the Final: refused, the results stay final.
    assert.ok((await finalizeSeason(db, admin, s, { fundExtraBase: SPOILS, reason: "seed" }, new Date(T.provisionalAt + SEASON_RULES.APPEAL_MS))).ok);
    assert.deepEqual(await redraftResults(db, admin, s, new Date(T.finalAt + DAY)), { ok: false, error: "not_draft" });
    assert.deepEqual(await statuses(), ["final"]);
    const audit = await db.execute<{ n: number }>(sql`select count(*)::int as n from admin_audit where action = 'season_review_draft'`);
    assert.equal(audit.rows[0]!.n, 1, "one draft rewrite, one admin_audit row");
  });

  test("the Final re-reads the checklist: an item marked ✗ during the appeals stops it until it is ✓ again", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const g = await guild("CHK", [a.id]);
    await earn(a.id, g, 2_000);
    await db.transaction((tx) => writeDraftResults(tx, s, new Date(T.draftAt)));
    await reviewAll(s, T.draftAt + H);
    assert.ok((await goProvisional(db, admin, s, new Date(T.provisionalAt))).ok);
    // A reviewer finds something in a replay during the appeals.
    assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: g, check: "replays", ok: false, note: "route in replay" }, new Date(T.provisionalAt + DAY)), { ok: true });
    const at = new Date(T.finalAt + DAY);
    assert.deepEqual(await finalizeSeason(db, admin, s, { fundExtraBase: SPOILS, reason: "seed" }, at), { ok: false, error: "review_incomplete" });
    assert.equal(await storedManifest(db, s, "final"), null);
    assert.equal((await seasonPayouts(db, "s1")).length, 0);
    // Checked again: ✓ — the Final goes through. The mark takes the season-end lock the Final writes under: it lands
    // before the Final's re-check under that lock or after the Final, never between the Final's check and its commit.
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("select pg_advisory_xact_lock(hashtext($1))", ["season_end:s1"]);
      let done = false;
      const mark = markReviewCheck(db, admin, s, { guildId: g, check: "replays", ok: true, note: "a normal route" }, new Date(T.finalAt + DAY)).then((x) => ((done = true), x));
      await new Promise((ok) => setTimeout(ok, 300));
      assert.equal(done, false, "the mark waits for the season-end lock");
      await c.query("commit");
      assert.deepEqual(await mark, { ok: true });
    } finally {
      c.release();
    }
    assert.ok((await finalizeSeason(db, admin, s, { fundExtraBase: SPOILS, reason: "seed" }, new Date(T.finalAt + DAY + H))).ok);
    // After the Final the review takes no mark.
    assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: g, check: "replays", ok: false, note: "late" }, new Date(T.finalAt + 2 * DAY)), { ok: false, error: "not_in_review" });
  });

  test("places 4–10 get the season cosmetic by the same Z list; the approval grants it", async () => {
    const s = await seasonRow();
    const gs: Array<{ g: string; ok: string; no: string }> = [];
    for (let k = 0; k < 5; k++) {
      const ok = await eligible();
      const no = await eligible({ sessions: 2 });
      const g = await guild(`C${k}`, [ok.id, no.id]);
      await earn(ok.id, g, 5_000 - k * 100);
      gs.push({ g, ok: ok.id, no: no.id });
    }
    await toFinal(s, 10_000n * SPOILS);
    const cos = await seasonPayouts(db, "s1", { kind: "cosmetic" });
    assert.deepEqual(cos.map((r) => [r.place, r.userId]), [[4, gs[3]!.ok], [5, gs[4]!.ok]]);
    const ap = await approvePayouts(db, admin, s, { ids: cos.map((r) => r.id), screened: false });
    assert.deepEqual(ap, { ok: true, approved: 0, granted: 2, held: 0 }, "no wallet, no money: no screening");
    const unlocks = await db.execute<{ user_id: string; reward_id: string; source: string }>(sql`select user_id::text as user_id, reward_id, source from pass_unlocks order by user_id`);
    assert.deepEqual(unlocks.rows.map((x) => [x.reward_id, x.source]), [["t-s1-top10", "season"], ["t-s1-top10", "season"]]);
    assert.ok((await seasonPayouts(db, "s1", { kind: "cosmetic" })).every((r) => r.status === "sent"));
    // A title for every season of the catalog: a later season's approval never fails for a missing one.
    assert.deepEqual(["s1", "s2", "s12"].map((id) => seasonCosmeticId({ pointsId: id })), ["t-s1-top10", "t-s2-top10", "t-s12-top10"]);
  });

  test("the public results: tag, nick, %, amount and the sorted signatures — never a wallet", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const b = await eligible();
    const g = await guild("PUB", [a.id, b.id]);
    await earn(a.id, g, 3_000);
    await earn(b.id, g, 1_000);
    assert.equal((await seasonResultsView(db, s)).state, "none");
    await toFinal(s, 40_000n * SPOILS);
    const ids = (await seasonPayouts(db, "s1", { kind: "spoils" })).map((r) => r.id);
    await approvePayouts(db, admin, s, { ids, screened: true });
    const pool = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    const sb = await buildSpoilsBatch(db, s, { pool, mint, decimals: 6, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 50 });
    assert.ok(sb.ok);
    const sigs = sb.batch.txs.map((_, k) => sigOf("2", k));
    const cluster = fakeChain(new Map(sb.batch.txs.map((t, k) => [sigs[k]!, landedTx(t.base64)] as const)), { pool, mint, decimals: 6, collection: null });
    for (const [k, t] of sb.batch.txs.entries()) assert.ok((await recordSent(db, admin, s, { ids: t.payoutIds, proof: sigs[k]! }, new Date(), cluster)).ok);
    const v = await seasonResultsView(db, s);
    assert.equal(v.state, "final");
    assert.equal(v.fund, "40000");
    assert.deepEqual(v.places.map((p) => [p.place, p.tag, p.recipients]), [[1, "PUB", 2], [2, null, 0], [3, null, 0]]);
    assert.deepEqual(v.recipients.map((r) => [r.tag, r.sharePct, r.amount, r.nft]), [["PUB", 50, "10000", "gold"], ["PUB", 25, "5000", "gold"]]);
    assert.deepEqual(v.signatures, [...sigs].sort());
    assert.equal(v.cluster, "mainnet");
    assert.equal(txExplorerUrl("abc", v.cluster), "https://solscan.io/tx/abc");
    assert.equal(explorerCluster("https://api.devnet.solana.com"), "devnet");
    assert.equal(txExplorerUrl("abc", explorerCluster("https://devnet.helius-rpc.com/?api-key=x")), "https://solscan.io/tx/abc?cluster=devnet", "a devnet dry run links to devnet");
    const text = JSON.stringify(v);
    for (const id of [a.id, b.id]) {
      const w = (await db.execute<{ w: string }>(sql`select wallet_pubkey as w from users where id = ${id}::uuid`)).rows[0]!.w;
      assert.ok(!text.includes(w), "no wallet on the public page");
    }
    assert.match(v.manifestSha256!, /^[0-9a-f]{64}$/);
  });

  test("cron season-final: the draft at T+24 h, the Provisional once the checklist is complete, then the holds", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const g = await guild("CRN", [a.id]);
    await earn(a.id, g, 2_000);
    assert.deepEqual(await runSeasonFinal(db, new Date(T.draftAt - H)), []);
    const r1 = await runSeasonFinal(db, new Date(T.draftAt + H));
    assert.deepEqual(r1.map((x) => [x.seasonId, x.phase, x.draft]), [["s1", "review", 1]]);
    const r2 = await runSeasonFinal(db, new Date(T.provisionalAt + H));
    assert.equal(r2[0]!.provisional, "review_incomplete");
    await reviewAll(s, T.provisionalAt + H);
    const r3 = await runSeasonFinal(db, new Date(T.provisionalAt + 2 * H));
    assert.match(String(r3[0]!.provisional), /^[0-9a-f]{64}$/);
    const r4 = await runSeasonFinal(db, new Date(T.provisionalAt + 3 * H));
    assert.equal(r4[0]!.phase, "provisional", "the Final is Vlad's: the cron waits");
    assert.ok((await finalizeSeason(db, admin, s, { fundExtraBase: SPOILS, reason: "seed" }, new Date(T.provisionalAt + 2 * H + SEASON_RULES.APPEAL_MS))).ok);
    const r5 = await runSeasonFinal(db, new Date(T.finalAt + 4 * H));
    assert.deepEqual([r5[0]!.phase, r5[0]!.returned], ["final", 0]);
  });

  test("the fund snapshot: the season's pool splits paid before T", async () => {
    const s = await seasonRow();
    const u = await user();
    const intent = async (paidAt: number | null, pool: number, seasonId = "s1") => {
      const id = randomUUID();
      await db.execute(sql`insert into spoils_intents (id, user_id, reason, ref_id, season_id, amount_base, splits, status, created_at, expires_at, paid_at)
        values (${id}::uuid, ${u}::uuid, 'season_pass', ${randomUUID()}, ${seasonId}, ${pool * 2}, '[]'::jsonb, ${paidAt === null ? "pending" : "granted"},
          ${new Date(START)}, ${new Date(START + DAY)}, ${paidAt === null ? null : new Date(paidAt)})`);
      await db.execute(sql`insert into spoils_pay_splits (intent_id, idx, kind, wallet, amount_base, settlement, season_id)
        values (${id}::uuid, 0, 'owner', null, ${pool}, 'onchain', ${seasonId}), (${id}::uuid, 1, 'pool', null, ${pool}, 'owed_to_pool', ${seasonId})`);
    };
    await intent(START + DAY, 1_000);
    await intent(END - 1, 2_000);
    await intent(END, 4_000); // at T: not in
    await intent(null, 8_000); // never paid
    await intent(START + DAY, 16_000, "s2"); // another season
    assert.equal(await fundSnapshot(db, s), 3_000n);
  });
});

describe("migration 041 and the routes", () => {
  test("migration 041 extends and is idempotent", async () => {
    const file = readFileSync(new URL("../../../migrations/041_season_payouts.sql", import.meta.url), "utf8");
    const body = file.replace(/^begin;$/gm, "").replace(/^commit;$/gm, "");
    assert.doesNotMatch(body, /^\s*(begin|commit)\s*;/im);
    assert.match(file, /set local lock_timeout = '2s'/);
    assert.doesNotMatch(body.replace(/^--.*$/gm, ""), /\bdrop table\b|\bdrop column\b|\btruncate\b/i);
    const c: PoolClient = await pool.connect();
    try {
      await c.query("begin");
      await c.query(body);
      await c.query(body);
      const t = await c.query("select table_name from information_schema.tables where table_name in ('season_payouts', 'season_nft_mints', 'season_manifests') order by 1");
      assert.deepEqual(t.rows.map((x) => x.table_name), ["season_manifests", "season_nft_mints", "season_payouts"]);
      const u = (await c.query("insert into users (email, password_hash, nickname, deposit_address) values ('m41@test.local', 'x', 'm41', 'dep-m41') returning id")).rows[0].id;
      await c.query("insert into pass_unlocks (user_id, reward_id, source) values ($1, 't-s1-top10', 'season')", [u]);
      await c.query("savepoint x");
      await assert.rejects(c.query("insert into season_payouts (season_id, user_id, kind, guild_id, place, amount_base, manifest_sha256) values ('s1', $1, 'nft', $1, 1, 5, 'h')", [u]), /season_payouts_amount/);
      await c.query("rollback to savepoint x");
      await assert.rejects(c.query("insert into season_payouts (season_id, user_id, kind, guild_id, place, status, manifest_sha256) values ('s1', $1, 'spoils', $1, 1, 'sent', 'h')", [u]), /season_payouts_sent/);
      await c.query("rollback to savepoint x");
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  test("routes: admins read, only INTEGRITY_WRITERS write; the batch reads the chain (fake RPC); results and NFT metadata are public; the cron needs its secret", async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    const rpcHits: string[] = [];
    // The fake cluster: the transactions that landed (getTransaction jsonParsed), the block height, and the pool wallet's
    // history (with memos).
    const txs = new Map<string, unknown>();
    let height = 4_900;
    let poolHistory: Array<{ signature: string; err: unknown; memo: string | null; blockTime: number }> = [];
    const rpc: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const b = JSON.parse(raw) as { id: number; method: string; params: unknown[] };
        rpcHits.push(b.method);
        const result =
          b.method === "getLatestBlockhash" ? { value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: height + 100 } }
          : b.method === "getBlockHeight" ? height
          : b.method === "getTokenAccountsByOwner" ? { value: [{ account: { data: { parsed: { info: { mint: (b.params[1] as { mint: string }).mint, owner: b.params[0], tokenAmount: { amount: "999999999999999" } } } } } }] }
          : b.method === "getTransaction" ? (txs.get(b.params[0] as string) ?? null)
          : b.method === "getSignaturesForAddress" ? (b.params[0] === process.env.SPOILS_SEASON_POOL_WALLET ? poolHistory : [])
          : null;
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result }));
      });
    });
    await new Promise<void>((ok) => rpc.listen(0, "127.0.0.1", ok));
    const env = { ...process.env };
    // A keyed endpoint (the key in the query): it must never reach a response or a page.
    process.env.SEASON_PAYOUT_RPC_URL = `http://127.0.0.1:${(rpc.address() as { port: number }).port}/?api-key=SECRET-RPC-KEY`;
    const pool58 = Keypair.generate().publicKey.toBase58();
    process.env.SPOILS_SEASON_POOL_WALLET = pool58;
    process.env.SPOILS_OWNER_WALLET = Keypair.generate().publicKey.toBase58();
    try {
      const { callRoute, seal } = await import("../integrity/route-harness");
      type H = (req: Request, ctx: never) => Promise<Response>;
      const review = await import("../../app/api/admin/season/review/route");
      const finalize = (await import("../../app/api/admin/season/finalize/route")).POST as H;
      const approve = (await import("../../app/api/admin/season/approve/route")).POST as H;
      const manifest = await import("../../app/api/admin/season/payout-manifest/route");
      const results = (await import("../../app/api/season/results/route")).GET as H;
      const nft = (await import("../../app/api/season/nft/[season]/[tier]/route")).GET as unknown as (req: Request, ctx: { params: Promise<{ season: string; tier: string }> }) => Promise<Response>;
      const cron = (await import("../../app/api/cron/season-final/route")).GET as H;

      const s = await seasonRow();
      const a = await eligible();
      const g = await guild("RTE", [a.id]);
      await earn(a.id, g, 2_000);
      await db.execute(sql`update users set role = 'admin' where id = ${admin.id}::uuid`);
      const token = await seal({ userId: admin.id, nickname: "vlad", epoch: 0, authAt: Date.now() });
      const player = await user();
      const playerToken = await seal({ userId: player, nickname: "p", epoch: 0, authAt: Date.now() });
      // The routes read the real clock (Date.now()): this test season ended in August 2026, so «now» is past its Final.
      delete process.env.INTEGRITY_WRITERS;
      assert.equal((await callRoute(review.GET as H, "/api/admin/season/review", { token: playerToken })).status, 404, "admins only");
      const st = await callRoute(review.GET as H, "/api/admin/season/review", { token });
      assert.equal(st.status, 200);
      assert.equal(st.body.seasonId, "s1");
      const ro = await callRoute(review.POST as H, "/api/admin/season/review", { token, body: { action: "draft" } });
      assert.deepEqual([ro.status, ro.body.error], [403, "read_only"]);
      process.env.INTEGRITY_WRITERS = admin.id;
      const draft = await callRoute(review.POST as H, "/api/admin/season/review", { token, body: { action: "draft" } });
      assert.deepEqual([draft.status, draft.body.rows], [200, 1]);
      const bad = await callRoute(review.POST as H, "/api/admin/season/review", { token, body: { action: "check", guildId: g, check: "nope", ok: true } });
      assert.deepEqual([bad.status, bad.body.error], [400, "bad_check"]);
      // The Provisional and the Final through the lib (their dates are the season's, not today's); the payouts via routes.
      await reviewAll(s, T.provisionalAt);
      assert.ok((await goProvisional(db, admin, s, new Date(T.provisionalAt))).ok);
      const early = await callRoute(finalize, "/api/admin/season/finalize", { token, body: { fundExtra: "-5" } });
      assert.deepEqual([early.status, early.body.error], [400, "bad_fund"]);
      const fin = await callRoute(finalize, "/api/admin/season/finalize", { token, body: { fundExtra: "1000.5", reason: "seed" } });
      assert.equal(fin.status, 200, JSON.stringify(fin.body));
      assert.equal(fin.body.fund, "1000500000");
      const list = await callRoute(manifest.GET as H, "/api/admin/season/payout-manifest", { token });
      const rows = (list.body.payouts as { rows: Array<{ id: number; kind: string; status: string }> }).rows;
      assert.deepEqual(rows.map((r) => [r.kind, r.status]).sort(), [["nft", "draft"], ["spoils", "draft"]]);
      const ap = await callRoute(approve, "/api/admin/season/approve", { token, body: { action: "approve", ids: rows.map((r) => r.id), screened: true } });
      assert.deepEqual([ap.status, ap.body.approved], [200, 2]);
      const batch = await callRoute(manifest.POST as H, "/api/admin/season/payout-manifest", { token, body: { kind: "spoils" } });
      assert.equal(batch.status, 200, JSON.stringify(batch.body));
      const b = batch.body.batch as { batchId: string; txs: Array<{ base64: string; payoutIds: number[]; memo: string }>; validUntilHeight: number };
      assert.equal(b.validUntilHeight, 5_000);
      assert.equal(batch.body.cluster, "mainnet", "the wallet's chain, from the cluster — not the RPC URL");
      assert.ok(!JSON.stringify(batch.body).includes("SECRET-RPC-KEY") && !("rpc" in batch.body), "the RPC key never leaves the server");
      assert.equal(rpcLabel(process.env.SEASON_PAYOUT_RPC_URL!), `127.0.0.1:${(rpc.address() as { port: number }).port}`);
      assert.ok(Transaction.from(Buffer.from(b.txs[0]!.base64, "base64")).feePayer!.equals(new PublicKey(pool58)));
      const noNft = await callRoute(manifest.POST as H, "/api/admin/season/payout-manifest", { token, body: { kind: "nft" } });
      assert.deepEqual([noNft.status, noNft.body.error], [503, "no_config"]);
      // The wallet broadcast it; the cluster does not know the signature yet: 202 pending — the page asks again.
      const unconfirmed = await callRoute(approve, "/api/admin/season/approve", { token, body: { action: "sent", ids: b.txs[0]!.payoutIds, proof: "7".repeat(88) } });
      assert.deepEqual([unconfirmed.status, unconfirmed.body.error], [202, "pending"]);
      txs.set("7".repeat(88), landedTx(b.txs[0]!.base64, { err: { InstructionError: [1, "Custom"] } }));
      const failed = await callRoute(approve, "/api/admin/season/approve", { token, body: { action: "sent", ids: b.txs[0]!.payoutIds, proof: "7".repeat(88) } });
      assert.deepEqual([failed.status, failed.body.error], [400, "tx_failed"]);
      // A confirmed transaction that is not this batch's (a mistyped or unrelated signature): refused with the reason.
      txs.set("6".repeat(88), landedTx(b.txs[0]!.base64, { memo: "spoils:prize:s1:bother:000" }));
      const other = await callRoute(approve, "/api/admin/season/approve", { token, body: { action: "sent", ids: b.txs[0]!.payoutIds, proof: "6".repeat(88) } });
      assert.deepEqual([other.status, other.body.error], [400, "tx_mismatch"]);
      assert.match(String(other.body.message), /не транзакция этих выплат/);
      // The page closed before the confirmation; the blockhash expires. The next build first checks the expired batch on
      // chain: its memo is on a pool wallet transaction → the row is sent with that signature, never batched again.
      height = 5_000 + EXPIRY_MARGIN_BLOCKS + 1;
      poolHistory = [
        { signature: "8".repeat(88), err: { InstructionError: [0, "x"] }, memo: `[${b.txs[0]!.memo.length}] ${b.txs[0]!.memo}`, blockTime: Math.floor(Date.now() / 1000) },
        { signature: "7".repeat(88), err: null, memo: `[${b.txs[0]!.memo.length}] ${b.txs[0]!.memo}`, blockTime: Math.floor(Date.now() / 1000) },
      ];
      txs.set("7".repeat(88), landedTx(b.txs[0]!.base64)); // it landed after all (a retry of the wallet)
      const again = await callRoute(manifest.POST as H, "/api/admin/season/payout-manifest", { token, body: { kind: "spoils" } });
      assert.deepEqual([again.status, again.body.error, (again.body.reconciled as { landed: number[] }).landed], [400, "nothing", b.txs[0]!.payoutIds]);
      const paid = (await seasonPayouts(db, "s1", { kind: "spoils" }))[0]!;
      assert.deepEqual([paid.status, paid.txSig], ["sent", "7".repeat(88)], "the successful transaction's signature, not the failed one's");
      const sent = await callRoute(approve, "/api/admin/season/approve", { token, body: { action: "sent", ids: b.txs[0]!.payoutIds, proof: "7".repeat(88) } });
      assert.deepEqual([sent.status, sent.body.sent], [200, 0], "the same proof again is a no-op");
      assert.ok(["getLatestBlockhash", "getBlockHeight", "getTokenAccountsByOwner", "getTransaction", "getSignaturesForAddress"].every((m) => rpcHits.includes(m)));
      assert.ok(!rpcHits.includes("sendTransaction"), "the server never sends");
      // A Final is never rewritten as a draft (the «Пересчитать черновик» button).
      const redraft = await callRoute(review.POST as H, "/api/admin/season/review", { token, body: { action: "draft" } });
      assert.deepEqual([redraft.status, redraft.body.error], [400, "not_draft"]);
      const st2 = await db.execute<{ status: string }>(sql`select distinct status from season_results where season_id = 's1'`);
      assert.deepEqual(st2.rows.map((x) => x.status), ["final"]);
      const pub = await callRoute(results, "/api/season/results", {});
      assert.deepEqual([pub.status, pub.body.state, pub.body.signatures, pub.body.seasons], [200, "final", ["7".repeat(88)], [{ id: "s1", name: "Season 1 — Founders", state: "final" }]]);
      const byId = await callRoute(results, "/api/season/results?season=s1", {});
      assert.deepEqual([byId.status, byId.body.seasonId, byId.body.cluster], [200, "s1", "mainnet"]);
      assert.equal((await callRoute(results, "/api/season/results?season=s9", {})).status, 404);
      const meta = await nft(new Request("http://localhost/api/season/nft/s1/gold"), { params: Promise.resolve({ season: "s1", tier: "gold" }) });
      assert.equal(meta.status, 200);
      assert.equal(((await meta.json()) as { name: string }).name, "SPOILS Season 1 Gold");
      const none = await nft(new Request("http://localhost/api/season/nft/s1/x"), { params: Promise.resolve({ season: "s1", tier: "x" }) });
      assert.equal(none.status, 404);
      assert.equal((await cron(new Request("http://localhost/api/cron/season-final"), undefined as never)).status, 401);
      const ok = await cron(new Request("http://localhost/api/cron/season-final", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }), undefined as never);
      assert.equal(ok.status, 200);
    } finally {
      for (const k of ["SEASON_PAYOUT_RPC_URL", "SPOILS_SEASON_POOL_WALLET", "SPOILS_OWNER_WALLET", "INTEGRITY_WRITERS"]) {
        if (env[k] === undefined) delete process.env[k];
        else process.env[k] = env[k];
      }
      await new Promise<void>((ok) => rpc.close(() => ok()));
    }
  });
});

/** A session of `u` for guild g at `at`: its entry, a counted row of `points`, and its replay unless `replay` is false. */
async function played(u: string, g: string, points: number, at: number, o: { replay?: boolean; week?: string; source?: "extract" | "boss" } = {}): Promise<string> {
  const match = randomUUID();
  const entry = randomUUID();
  await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, guild_id, status, created_at)
    values (${entry}::uuid, ${match}::uuid, 1, ${u}::uuid, ${g}::uuid, 'exited', ${new Date(at - H)})`);
  const week = o.week ?? new Date(START + Math.floor((at - START) / WEEK) * WEEK).toISOString().slice(0, 10);
  await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
    values ('s1', ${g}::uuid, ${u}::uuid, ${o.source ?? "extract"}, ${entry}, ${points}, ${points}, ${week}::date, ${new Date(at)})`);
  if (o.replay !== false) {
    await db.execute(sql`insert into replays (match_id, cycle_id, shard, map_id, started_at) values (${match}::uuid, 1, 0, 'steppe', ${new Date(at - H)})`);
  }
  return match;
}

const quiet = async () => {};

describe("replays as review evidence (GS §8.5, §7.4 p. 7)", () => {
  test("the nightly run pins the season's own weeks: a season started on a Thursday; after T its last week, also once the next season runs", async () => {
    const start = Date.UTC(2026, 4, 7); // a Thursday
    const end = start + SEASON_RULES.LENGTH_DAYS * DAY;
    await db.execute(sql`
      insert into seasons (id, name, starts_at, ends_at, rules_version, roster_lock_at, status)
      values ('s1', 'Season 1 — Founders', ${new Date(start)}, ${new Date(end)}, '1.0-draft', ${new Date(end - SEASON_RULES.ROSTER_LOCK_DAYS * DAY)}, 'live')`);
    resetSeasonCache();
    const s = (await listSeasons(db)).find((x) => x.pointsId === "s1")!;
    const week1 = new Date(start).toISOString().slice(0, 10);
    const lastWeek = new Date(start + Math.floor((end - 1 - start) / WEEK) * WEEK).toISOString().slice(0, 10);
    assert.equal(lastFullWeek(new Date(start + 8 * DAY)), "2026-05-04", "the old Monday calendar names a week the board never writes");
    assert.equal(lastFullSeasonWeek(s, start + 3 * DAY), null, "no week has ended yet");
    assert.equal(lastFullSeasonWeek(s, start + 8 * DAY), week1);
    assert.equal(lastFullSeasonWeek(s, end + DAY), lastWeek, "after T: the last week, which ends with the season");
    const s2 = { ...s, id: "s2", pointsId: "s2", startsAt: end, endsAt: end + SEASON_RULES.LENGTH_DAYS * DAY, status: "live" as const };
    assert.deepEqual(
      weeklyPinTargets(s2, [s, s2], end + 8 * DAY).map((t) => [t.season.pointsId, t.week]),
      [["s2", new Date(end).toISOString().slice(0, 10)], ["s1", lastWeek]],
      "S2 runs and S1 is not final yet: both",
    );
    assert.deepEqual(weeklyPinTargets(s2, [{ ...s, status: "final" }, s2], end + 8 * DAY).map((t) => t.season.pointsId), ["s2"], "a final season is never pinned again");

    const u = await user();
    const g = randomUUID();
    await db.execute(sql`insert into guilds (id, name, tag) values (${g}::uuid, 'Thursday', 'THU')`);
    await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points) values ('s1', ${g}::uuid, ${week1}::date, 100)`);
    const m = await played(u, g, 100, start + DAY, { week: week1 });
    const run = await runIntegrity(db, { now: new Date(start + 8 * DAY), season: s, detectors: [], alert: quiet });
    assert.equal(run.pins.weekly, 1, "the Monday calendar pinned nothing here");
    const pins = await db.execute<{ match_id: string; ref: string; until: Date | null }>(sql`select match_id::text as match_id, ref, until from replay_pins where reason = 'weekly'`);
    assert.deepEqual(pins.rows.map((x) => [x.match_id, x.ref]), [[m, weeklyPinRef(week1, g, u)]]);
    assert.equal(new Date(pins.rows[0]!.until!).getTime(), end + INTEGRITY.REPLAYS.FLAG_PIN_DAYS * DAY);
  });

  test("the Final releases the weekly pins of guilds outside its top 10 — not their flag pins, not another season's, not a removed guild's — and they are not pinned again", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const g = await guild("PIN", [a.id]);
    await earn(a.id, g, 2_000);
    const weeks = seasonWeekDates(s);
    const lastWeek = weeks.at(-1)!;
    assert.equal(weeks.length, Math.floor((END - 1 - START) / WEEK) + 1);
    // OUT disbanded before T: on the board, never a place — outside the final top 10.
    const outsider = await user();
    const x = randomUUID();
    await db.execute(sql`insert into guilds (id, name, tag, disbanded_at) values (${x}::uuid, 'Outside', 'OUT', ${new Date(END - 2 * DAY)})`);
    await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points) values ('s1', ${g}::uuid, ${lastWeek}::date, 500), ('s1', ${x}::uuid, ${lastWeek}::date, 400)`);
    const mA = await played(a.id, g, 300, END - DAY);
    const mX = await played(outsider, x, 200, END - DAY);
    await pinReplay(db, { matchId: mX, reason: "flag", ref: "77", until: null });
    await pinReplay(db, { matchId: mX, reason: "weekly", ref: weeklyPinRef("2025-12-01", x, outsider), until: null });
    // The run after T pins the ended season's last week.
    const r1 = await runIntegrity(db, { now: new Date(END + DAY), season: s, detectors: [], alert: quiet });
    assert.equal(r1.pins.weekly, 2);
    await toFinal(s, 10_000n * SPOILS);
    const left = (await db.execute<{ match_id: string; reason: string; ref: string }>(sql`select match_id::text as match_id, reason, ref from replay_pins`)).rows;
    const has = (reason: string, ref: string) => left.some((p) => p.reason === reason && p.ref === ref);
    assert.ok(has("weekly", weeklyPinRef(lastWeek, g, a.id)), "the top 10 keep theirs to the season end + FLAG_PIN_DAYS");
    assert.ok(!has("weekly", weeklyPinRef(lastWeek, x, outsider)), "outside the top 10: released at the Final");
    assert.ok(left.some((p) => p.reason === "flag" && p.match_id === mX), "a flag pin of the same replay stays");
    assert.ok(has("weekly", weeklyPinRef("2025-12-01", x, outsider)), "a week of another season is not this Final's");
    assert.ok(left.some((p) => p.match_id === mA));
    const audit = await db.execute<{ n: number }>(sql`select (new_value->>'pinsReleased')::int as n from admin_audit where action = 'season_final'`);
    assert.equal(audit.rows[0]!.n, 1);
    // The nightly run after the Final never pins the final season again.
    const fin = (await listSeasons(db)).find((z) => z.pointsId === "s1")!;
    assert.equal(fin.status, "final");
    const r2 = await runIntegrity(db, { now: new Date(T.finalAt + 2 * DAY), season: fin, detectors: [], alert: quiet });
    assert.equal(r2.pins.weekly, 0);
    // A guild the review removed is in the Final's `keep` (evidence of its removal): its pins stay.
    await pinReplay(db, { matchId: mX, reason: "weekly", ref: weeklyPinRef(lastWeek, x, outsider), until: null });
    assert.equal(await releaseWeeklyPins(db, [lastWeek], [g, x]), 0);
    assert.equal(await releaseWeeklyPins(db, [lastWeek], [g]), 1);
    // A pin without a guild in its ref (the old `<week>:<user>` form) is never released.
    await pinReplay(db, { matchId: mX, reason: "weekly", ref: `${lastWeek}:${outsider}`, until: null });
    assert.equal(await releaseWeeklyPins(db, [lastWeek], [g]), 0);
  });

  test("checklist item 7: the sessions to watch still have a replay, are linked and pinned by the cron; ✓ with nothing to watch needs a note", async () => {
    const s = await seasonRow();
    const a = await eligible();
    const b = await eligible();
    const g = await guild("RPL", [a.id]);
    const h = await guild("NOR", [b.id]);
    await earn(a.id, g, 2_000);
    await earn(b.id, h, 1_000);
    // RPL: 8 sessions; the two most profitable have lost their replays (weeks out of the weekly top 10).
    const ms: string[] = [];
    for (let k = 0; k < 8; k++) ms.push(await played(a.id, g, 10 * (k + 1), inWeek(1 + k), { replay: k < 6 }));
    await db.transaction((tx) => writeDraftResults(tx, s, new Date(T.draftAt)));
    const read = async (at: number) => (await reviewState(db, s, at)).guilds.find((x) => x.guildId === g)!;
    const r1 = await read(T.draftAt + H);
    assert.deepEqual(r1.sessions.filter((x) => x.pick === "top").map((x) => x.matchId), [ms[5], ms[4], ms[3]], "the most profitable that still have a replay");
    assert.deepEqual(new Set(r1.sessions.filter((x) => x.pick === "random").map((x) => x.matchId)), new Set([ms[0], ms[1], ms[2]]));
    assert.ok(r1.sessions.every((x) => !x.pinned));
    const info = r1.checks.find((c) => c.key === "replays")!.info!;
    assert.match(info, /сессий с очками: 8, с реплеем: 6/);
    assert.match(info, /закреплено 0 из 6/);
    assert.match(info, /более доходных без реплея: 2/);
    // The cron pins them for the review: reason admin, ref review:s1, to the season end + FLAG_PIN_DAYS.
    const run = await runSeasonFinal(db, new Date(T.draftAt + 2 * H));
    assert.equal(run[0]!.pinned, 6);
    const r2 = await read(T.draftAt + 3 * H);
    assert.ok(r2.sessions.every((x) => x.pinned));
    assert.deepEqual(r2.sessions.map((x) => x.matchId), r1.sessions.map((x) => x.matchId), "the same picks on every read");
    const pins = await db.execute<{ reason: string; ref: string; until: Date }>(sql`select reason, ref, until from replay_pins`);
    assert.equal(pins.rows.length, 6);
    assert.ok(pins.rows.every((p) => p.reason === "admin" && p.ref === "review:s1" && new Date(p.until).getTime() === END + INTEGRITY.REPLAYS.FLAG_PIN_DAYS * DAY));
    // The retention deletes an unpinned replay: the picks stay the same.
    await db.execute(sql`delete from replays where match_id not in (select match_id from replay_pins)`);
    assert.deepEqual((await read(T.draftAt + 4 * H)).sessions.map((x) => x.matchId), r1.sessions.map((x) => x.matchId));
    // NOR has no session with a replay: ✓ needs a note; RPL's does not.
    const at = new Date(T.draftAt + 4 * H);
    assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: h, check: "replays", ok: true }, at), { ok: false, error: "no_replays" });
    assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: h, check: "replays", ok: true, note: "no session with points" }, at), { ok: true });
    assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: g, check: "replays", ok: true }, at), { ok: true });
    assert.deepEqual(await markReviewCheck(db, admin, s, { guildId: h, check: "replays", ok: false }, at), { ok: true }, "✗ needs no replay");
    // The admin page links every session to its replay.
    const page = readFileSync(new URL("../../app/admin/season/page.tsx", import.meta.url), "utf8");
    assert.ok(page.includes("href={`/admin/replays/${x.matchId}`}"));
  });

  test("checklist item 4 compares each week with that week's top REVIEW_MEDIAN_TOP (reviewWeekTop)", async () => {
    const s = await seasonRow();
    const [a, b, c] = [await eligible(), await eligible(), await eligible()];
    const ga = await guild("MXA", [a.id]);
    const gb = await guild("MXB", [b.id]);
    const gc = await guild("MXC", [c.id]);
    await earn(a.id, ga, 3_000);
    await earn(b.id, gb, 2_000);
    await earn(c.id, gc, 1_000);
    // MXA's week 3: a boss haul no other guild of that week's top has.
    const week3 = new Date(START + 2 * WEEK).toISOString().slice(0, 10);
    await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('s1', ${ga}::uuid, ${a.id}::uuid, 'boss', ${randomUUID()}, 600, 600, ${week3}::date, ${new Date(inWeek(3))})`);
    await db.transaction((tx) => writeDraftResults(tx, s, new Date(T.draftAt)));
    const st = await reviewState(db, s, T.draftAt + H);
    const mix = (g: string) => st.guilds.find((x) => x.guildId === g)!.checks.find((x) => x.key === "score_mix")!.info!;
    assert.match(mix(ga), new RegExp(`по неделям против медианы топ-${SEASON_RULES.REVIEW_MEDIAN_TOP} недели: ${week3} boss [\\d.]+% \\(медиана 0%\\)`));
    assert.match(mix(gb), /по неделям против медианы топ-\d+ недели: превышений нет/);
  });
});

describe("the recipient's own prizes (GS §7.5: what each waits for and until when)", () => {
  test("Provisional, then waiting for a wallet with its date, a manual check, paid with its transaction, returned", async () => {
    const s = await seasonRow();
    const a = await eligible(); // a wallet and a payout address by T−14
    const b = await eligible({ walletAt: null }); // neither: the NFT only, waiting for a wallet
    const c = await eligible();
    const g = await guild("MINE", [a.id, b.id, c.id]);
    await earn(a.id, g, 2_000);
    await earn(b.id, g, 1_000);
    await earn(c.id, g, 1_500);
    assert.deepEqual(await myPrizes(db, b.id, T.draftAt + H), [], "nothing before the Provisional");
    // The season's pool (paid before T): the Provisional splits it without Vlad's addition.
    const intent = randomUUID();
    await db.execute(sql`insert into spoils_intents (id, user_id, reason, ref_id, season_id, amount_base, splits, status, created_at, expires_at, paid_at)
      values (${intent}::uuid, ${c.id}::uuid, 'season_pass', ${randomUUID()}, 's1', ${(20_000n * SPOILS).toString()}::bigint, '[]'::jsonb, 'granted', ${new Date(START)}, ${new Date(START + DAY)}, ${new Date(START + DAY)})`);
    await db.execute(sql`insert into spoils_pay_splits (intent_id, idx, kind, wallet, amount_base, settlement, season_id)
      values (${intent}::uuid, 0, 'owner', null, ${(10_000n * SPOILS).toString()}::bigint, 'onchain', 's1'), (${intent}::uuid, 1, 'pool', null, ${(10_000n * SPOILS).toString()}::bigint, 'owed_to_pool', 's1')`);
    await db.transaction((tx) => writeDraftResults(tx, s, new Date(T.draftAt)));
    await reviewAll(s, T.draftAt + H);
    assert.ok((await goProvisional(db, admin, s, new Date(T.provisionalAt))).ok);
    const pv = await myPrizes(db, b.id, T.provisionalAt + H);
    assert.deepEqual(pv.map((p) => [p.kind, p.state, p.action, p.tier, p.place, p.tag, p.seasonName]), [["nft", "provisional", "link_wallet", "gold", 1, "MINE", "Season 1 — Founders"]]);
    const pa = await myPrizes(db, a.id, T.provisionalAt + H);
    assert.deepEqual(pa.map((p) => [p.kind, p.state, p.action]), [["spoils", "provisional", null], ["nft", "provisional", null]]);
    assert.match(pa[0]!.amount!, /^\d{1,3}(,\d{3})*(\.\d+)?$/);

    const f = await finalizeSeason(db, admin, s, { fundExtraBase: 100_000n * SPOILS, reason: "seed" }, new Date(T.finalAt + H));
    assert.ok(f.ok);
    const fin = (await storedManifest(db, s, "final"))!;
    const now = T.finalAt + 2 * H;
    const fb = await myPrizes(db, b.id, now);
    assert.deepEqual(fb.map((p) => [p.kind, p.state, p.action]), [["nft", "waiting_you", "link_wallet"]]);
    assert.equal(fb[0]!.deadline, new Date(fin.createdAt + SEASON_RULES.PRIZE.NFT_WALLET_WAIT_DAYS * DAY).toISOString());
    assert.deepEqual((await myPrizes(db, a.id, now)).map((p) => [p.kind, p.state, p.deadline]), [["nft", "preparing", null], ["spoils", "preparing", null]]);
    assert.ok((await myPrizes(db, a.id, now)).find((p) => p.kind === "spoils")!.amount!.includes(","), "grouped by thousands");

    // a re-links another wallet: the share waits for the player (its address lost its link), the NFT for Vlad's check.
    await db.execute(sql`update users set wallet_pubkey = ${wallet()}, wallet_linked_at = ${new Date(now)} where id = ${a.id}::uuid`);
    // b links a wallet after the Final: no longer the player's step — Vlad's manual check (late_wallet), no date.
    await db.execute(sql`update users set wallet_pubkey = ${wallet()}, wallet_linked_at = ${new Date(now)} where id = ${b.id}::uuid`);
    await recheckHolds(db, s, new Date(now + H));
    const ra = await myPrizes(db, a.id, now + 2 * H);
    assert.deepEqual(ra.map((p) => [p.kind, p.state, p.action]), [["nft", "checking", null], ["spoils", "waiting_you", "relink_dest"]]);
    assert.equal(ra[1]!.deadline, new Date(fin.createdAt + SEASON_RULES.PRIZE.UNCLAIMED_DAYS * DAY).toISOString());
    assert.deepEqual((await myPrizes(db, b.id, now + 2 * H)).map((p) => [p.state, p.deadline]), [["checking", null]]);

    // c is paid: the wallet transaction links to the payout cluster, an iDos transfer to nothing.
    const sig = sigOf("P", 1);
    await db.execute(sql`update season_payouts set status = 'sent', tx_sig = case when kind = 'nft' then ${sig} else 'idos:ref-1' end where user_id = ${c.id}::uuid`);
    const rc = await myPrizes(db, c.id, now + 2 * H, "devnet");
    assert.deepEqual(rc.map((p) => [p.kind, p.state, p.txUrl]), [["nft", "paid", `https://solscan.io/tx/${sig}?cluster=devnet`], ["spoils", "paid", null]]);

    // UNCLAIMED_DAYS after the Final the share that waited for a's address is returned; the NFT under the check is not.
    await expirePayouts(db, s, new Date(fin.createdAt + (SEASON_RULES.PRIZE.UNCLAIMED_DAYS + 1) * DAY));
    assert.deepEqual((await myPrizes(db, a.id, fin.createdAt + (SEASON_RULES.PRIZE.UNCLAIMED_DAYS + 1) * DAY)).map((p) => [p.kind, p.state]), [["nft", "checking"], ["spoils", "returned"]]);
    // Nothing of anyone else, never a wallet.
    const outsider = await user();
    assert.deepEqual(await myPrizes(db, outsider, now), []);
    assert.ok(!JSON.stringify(ra).includes("sol:"));
  });
});

