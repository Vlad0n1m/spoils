/**
 * A-12 late_spike on real guild_donations rows (WP-12's loader, detectors/loaders/late-spike.ts; GS §8.3):
 * the season window (from its start to the end + SEASON_RULES.DONATE_GRACE_MS, never past `now`), the BP
 * mapping (numeric(14, 2) → number, ids, times, order), nothing without an end date; the detector over the
 * loaded rows, and the nightly run raising the guild's flag from them.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_12_guild_base \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/integrity/detectors/loaders/late-spike.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "late-spike-test-secret-0123456789abcdef";
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.SESSION_SECRET ??= "late-spike-test-session-secret-0123456789";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { INTEGRITY, SEASON_RULES } from "@extract/shared";
import { closeTestDb, lockTestDb, openTestDb, resetDb } from "../../../inventory/test-db";
import type { SeasonInfo } from "../../../season/config";
import { runIntegrity } from "../../run";
import { lateSpikeDetector } from "../events";
import { EVENT_LOADERS } from "../loaders";
import type { DetectorContext, DetectorResult } from "../types";
import { lateSpikeLoader } from "./late-spike";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  // guild_donations has no FK to users or guilds (rows outlive both), so resetDb's cascade leaves it.
  await db.execute(sql`truncate table guild_donations, integrity_flags restart identity cascade`);
});

const H = 3_600_000;
const DAY = 24 * H;
const END = Date.UTC(2027, 0, 22);
const START = END - SEASON_RULES.LENGTH_DAYS * DAY;
const GRACE_END = END + SEASON_RULES.DONATE_GRACE_MS;
const G1 = randomUUID();
const G2 = randomUUID();
const A = randomUUID();
const B = randomUUID();

const ctx = (now: number, endsAt: number | null = END): DetectorContext => ({
  db,
  now: new Date(now),
  seasonId: "s1",
  seasonEndsAt: endsAt,
  rosterLockAt: endsAt === null ? null : endsAt - SEASON_RULES.ROSTER_LOCK_DAYS * DAY,
});

/** A donation row as WP-10's POST /api/guild/base/donate writes it. */
async function donate(guildId: string, userId: string, bp: number | string, at: number, units = 1) {
  await db.execute(sql`
    insert into guild_donations (guild_id, user_id, request_id, resource, units, bp, at)
    values (${guildId}::uuid, ${userId}::uuid, ${randomUUID()}, 'oil', ${units}, ${bp}, ${new Date(at)})`);
}

describe("A-12 late_spike loader on guild_donations (WP-12)", () => {
  test("the season window: from its start to the end + the donate grace, never past now; nothing without an end", async () => {
    await donate(G1, A, 5, START - 1); // before the season
    await donate(G1, A, 6, START); // its first instant
    await donate(G1, A, 7, END - H);
    await donate(G1, A, 8, END + H); // the donate grace after T
    await donate(G1, A, 9, GRACE_END); // the grace's last instant
    await donate(G1, A, 10, GRACE_END + 1); // after the grace
    const all = await lateSpikeLoader(ctx(GRACE_END + DAY));
    assert.deepEqual(all.map((r) => r.bp), [6, 7, 8, 9]);
    // A run before the grace is over reads up to `now`.
    assert.deepEqual((await lateSpikeLoader(ctx(END))).map((r) => r.bp), [6, 7]);
    // The preseason (no end date): nothing, the table is not read.
    assert.deepEqual(await lateSpikeLoader(ctx(GRACE_END + DAY, null)), []);
  });

  test("the BP mapping: numeric(14, 2) to a number, the ids and the time as written, by time then id", async () => {
    const at = END - 10 * DAY;
    await donate(G2, B, "12.50", at + 1, 3);
    await donate(G1, A, "0.25", at);
    await donate(G1, B, 1_234_567.89, at + 1);
    const rows = await lateSpikeLoader(ctx(END));
    assert.deepEqual(rows, [
      { guildId: G1, userId: A, bp: 0.25, at },
      { guildId: G2, userId: B, bp: 12.5, at: at + 1 },
      { guildId: G1, userId: B, bp: 1_234_567.89, at: at + 1 },
    ]);
    assert.ok(rows.every((r) => typeof r.bp === "number"));
  });

  test("the registered loader feeds the rule: a donation in the last 72 h above 3× the guild's median flags the guild", async () => {
    assert.equal(EVENT_LOADERS.late_spike, lateSpikeLoader, "registered in detectors/loaders.ts");
    for (const [i, bp] of [10, 12, 8].entries()) await donate(G1, B, bp, END - 20 * DAY + i * H);
    await donate(G1, A, 10 * INTEGRITY.A12.MEDIAN_MULT + 1, END - 5 * H); // 3× the median 10 is 30: 31 is a spike
    await donate(G2, B, 10, END - 20 * DAY);
    await donate(G2, A, 10 * INTEGRITY.A12.MEDIAN_MULT, END - 5 * H); // exactly 3×: not a spike
    const r = (await lateSpikeDetector.run(ctx(GRACE_END + H))) as DetectorResult;
    assert.equal(r.status ?? "ok", "ok");
    assert.equal(r.drafts.length, 1);
    assert.equal(r.drafts[0]!.subjectId, G1);
    assert.deepEqual(r.drafts[0]!.userIds, [A]);
  });

  test("the nightly run raises the late_spike flag from the rows (a season with an end date)", async () => {
    for (const [i, bp] of [10, 12, 8].entries()) await donate(G1, B, bp, END - 20 * DAY + i * H);
    await donate(G1, A, 100, END - 2 * H);
    const season: SeasonInfo = {
      id: "s1", pointsId: "s1", name: "Season 1", startsAt: END - SEASON_RULES.LENGTH_DAYS * 86_400_000, endsAt: END, preseason: false,
      rosterLockAt: END - SEASON_RULES.ROSTER_LOCK_DAYS * 86_400_000, status: "live", rulesVersion: "", rulesSha256: null,
    };
    const run = await runIntegrity(db, { now: new Date(GRACE_END + H), season, alert: async () => {} });
    const d = run.detectors.find((x) => x.name === "late_spike");
    assert.equal(d?.status, "ok");
    assert.equal(d?.created, 1);
    const f = await db.execute<{ detector: string; subject_id: string }>(sql`
      select detector, subject_id::text as subject_id from integrity_flags where detector = 'late_spike'`);
    assert.deepEqual(f.rows, [{ detector: "late_spike", subject_id: G1 }]);
  });
});
