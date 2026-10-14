/**
 * The public "Economy changes" journal (HW §10.15): economy_param_log steps newest first, the values in force,
 * the regulator's facts from the rules book; and the GET /api/economy/changes route. DB-backed (test-db.ts).
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { REGULATOR } from "@extract/shared";
import { economyParamLog } from "../../db/schema";
import { closeTestDb, lockTestDb, openTestDb, resetDb } from "../inventory/test-db";
import { ECONOMY_CHANGES_MAX, economyChanges, emptyEconomyChanges } from "./changes";
import { PARAM, mintMultParam, setParam } from "./params";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(async () => {
  await closeTestDb(pool);
  // The route reads @/db/client: end its pool too, so the run exits at once.
  await (globalThis as { pool?: { end(): Promise<void> } }).pool?.end();
});
beforeEach(() => resetDb(db));

const NOW = new Date("2026-10-14T12:00:00Z");
const day = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

test("economyChanges: steps newest first with tier and M/D; values in force; the book's regulator facts", async () => {
  await db.insert(economyParamLog).values([
    { key: mintMultParam(2), fromValue: 1, toValue: 1.05, reason: "regulator", data: { md: 0.71, mintedRv: 710, destroyedRv: 1000, destroyed: 60 }, at: day(3) },
    { key: PARAM.AUTOSELL_MULT, fromValue: 1, toValue: 0.95, reason: "autosell", data: { veterans: 60 }, at: day(2) },
    { key: mintMultParam(2), fromValue: 1.05, toValue: 0.9975, reason: "regulator", data: { md: 0.99 }, at: day(1) },
    { key: mintMultParam(4), fromValue: 1, toValue: 1.2, reason: "manual", data: null, at: day(1) },
    { key: mintMultParam(3), fromValue: 1, toValue: 1.05, reason: "regulator", data: { md: 0.5 }, at: new Date(NOW.getTime() + 60_000) }, // after now: not yet
  ]);
  await setParam(db, mintMultParam(2), 0.9975);
  await setParam(db, mintMultParam(4), 1.2);
  await setParam(db, PARAM.AUTOSELL_MULT, 0.95);

  const r = await economyChanges(db, { now: NOW });
  assert.deepEqual(r.mintMult, { 1: 1, 2: 0.9975, 3: 1, 4: 1.2 });
  assert.equal(r.autosellMult, 0.95);
  assert.deepEqual([r.target, r.range, r.windowDays, r.minDestroyed], [REGULATOR.TARGET, REGULATOR.RANGE, REGULATOR.WINDOW_DAYS, REGULATOR.MIN_DESTROYED]);
  assert.equal(r.stepPct, Math.round((REGULATOR.STEP_UP - 1) * 100));
  assert.deepEqual(
    r.steps.map((s) => [s.key, s.tier, s.from, s.to, s.reason, s.md]),
    [
      [mintMultParam(4), 4, 1, 1.2, "manual", null],
      [mintMultParam(2), 2, 1.05, 0.9975, "regulator", 0.99],
      [PARAM.AUTOSELL_MULT, null, 1, 0.95, "autosell", null],
      [mintMultParam(2), 2, 1, 1.05, "regulator", 0.71],
    ], // same-time rows: the later insert first (id desc)
  );
  assert.ok(r.steps.every((s, i) => i === 0 || r.steps[i - 1]!.at >= s.at), "newest first");

  const one = await economyChanges(db, { now: NOW, limit: 1 });
  assert.equal(one.steps.length, 1);
  const clamped = await economyChanges(db, { now: NOW, limit: 10_000 });
  assert.ok(clamped.steps.length <= ECONOMY_CHANGES_MAX);
  assert.equal((await economyChanges(db, { now: NOW, limit: 0 })).steps.length, 1, "limit at least 1");
});

test("economyChanges: an empty journal reads the defaults; the empty DTO matches", async () => {
  const r = await economyChanges(db, { now: NOW });
  assert.deepEqual(r.steps, []);
  assert.deepEqual(r.mintMult, { 1: 1, 2: 1, 3: 1, 4: 1 });
  assert.equal(r.autosellMult, 1);
  const e = emptyEconomyChanges(NOW.getTime());
  assert.deepEqual({ ...e, generatedAt: 0 }, { ...r, generatedAt: 0 });
});

test("GET /api/economy/changes: public, cached at the edge, limit from the query", async () => {
  await db.insert(economyParamLog).values([
    { key: mintMultParam(2), fromValue: 1, toValue: 1.05, reason: "regulator", data: { md: 0.7 }, at: day(2) },
    { key: mintMultParam(2), fromValue: 1.05, toValue: 1.1025, reason: "regulator", data: { md: 0.75 }, at: day(1) },
  ]);
  const { GET } = await import("../../app/api/economy/changes/route");
  const res = await GET(new Request("http://x/api/economy/changes?limit=1"));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") ?? "", /s-maxage=60/);
  const body = (await res.json()) as { steps: Array<{ to: number }> };
  assert.deepEqual(body.steps.map((s) => s.to), [1.1025]);
  const bad = await GET(new Request("http://x/api/economy/changes?limit=abc"));
  assert.equal(((await bad.json()) as { steps: unknown[] }).steps.length, 2);
});
