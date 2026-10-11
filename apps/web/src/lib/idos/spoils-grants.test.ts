/**
 * SPOILS task grants against the isolated `extract_test` database (see inventory/test-db.ts; needs
 * migration 021) and a fake iDos: who gets a grant, the title budget, the flush (execute → claim →
 * claimed / iou), an expired ticket, concurrent flushes, a backlog on one slot.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/idos/spoils-grants.test.ts
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { enqueueSpoilsGrants, flushSpoilsGrants, spoilsQuestInfo } from "./spoils-grants";
import { spoilsConfig, type SpoilsConfig } from "./spoils-rules";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table spoils_grants, spoils_grant_days`);
});

const CFG: SpoilsConfig = { enabled: true, minLevel: 3, minAgeH: 24, dailyGrants: 300, awardKey: "k" };
const NOW = new Date("2026-10-10T12:00:00Z");
const TICKET = "T".repeat(40);

async function linkedUser(opts: { idos?: boolean; ageH?: number } = {}): Promise<string> {
  const id = await makeUser(db);
  const created = new Date(NOW.getTime() - (opts.ageH ?? 48) * 3_600_000);
  await db.execute(sql`update users set created_at = ${created}, idos_user_id = ${opts.idos === false ? null : `8YECHSD4/idos_${id.slice(0, 8)}`} where id = ${id}`);
  return id;
}

/** An exit that finished `completed` at `now`: its quest_log rows (as advanceQuestsForExit writes them), then the hook. */
async function enqueue(userId: string, completed: Array<{ slot: number; id: "extract_twice" | "containers_10" }>, level = 5, cfg = CFG, now = NOW) {
  return db.transaction(async (tx) => {
    const day = now.toISOString().slice(0, 10);
    for (const c of completed) {
      await tx.execute(sql`insert into quest_log (user_id, day, slot, quest_id, xp, at) values (${userId}, ${day}::date, ${c.slot}, ${c.id}, 100, ${now})
        on conflict (user_id, day, slot) do nothing`);
    }
    return enqueueSpoilsGrants(tx, userId, completed, level, now, cfg);
  });
}

type Grant = { grant_id: string; status: string; amount_hint: number | null; lease_until: Date | null; attempts: number; last_error: string | null };
async function grants(userId: string): Promise<Grant[]> {
  const r = await db.execute<Grant>(sql`select grant_id, status, amount_hint, lease_until, attempts, last_error from spoils_grants where user_id = ${userId} order by grant_id`);
  return r.rows.map((g) => ({ ...g, amount_hint: g.amount_hint === null ? null : Number(g.amount_hint) }));
}

/** A fake iDos: Execute answers `exec`, ClaimQuestReward pays `claim` of Main or Main_IOU. */
function fakeIdos(o: { exec?: unknown; execStatus?: number; claimCurrency?: string; claimStatus?: number; delayMs?: number } = {}) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = url.includes("CloudCode/Execute") ? "execute" : "claim";
    calls.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
    if (path === "execute") {
      const status = o.execStatus ?? 200;
      const body = status === 401 ? { Success: false, Error: "Session expired" } : { Success: true, Data: { FunctionResult: o.exec ?? { ok: true } } };
      return new Response(JSON.stringify(body), { status });
    }
    const status = o.claimStatus ?? 200;
    const body =
      status === 401
        ? { Success: false, Error: "Session expired" }
        : { Success: true, Data: { Resources: { Grant: { Standard: { Entries: [{ CurrencyID: o.claimCurrency ?? "Main", Amount: 25 }] } } } } };
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test("enqueue: linked, level and age pass; ranks by order of completion, not slot", async () => {
  const u = await linkedUser();
  const ids = await enqueue(u, [{ slot: 0, id: "extract_twice" }, { slot: 2, id: "containers_10" }]);
  assert.deepEqual(ids, [`2026-10-10:1:${u}`, `2026-10-10:2:${u}`]);
  // A replay of the same slot on the same day adds nothing and gives the budget back.
  assert.deepEqual(await enqueue(u, [{ slot: 0, id: "extract_twice" }]), []);
  const g = await grants(u);
  assert.deepEqual(g.map((x) => x.status), ["pending", "pending"]);
  const day = await db.execute<{ grants: number }>(sql`select grants from spoils_grant_days where day = '2026-10-10'`);
  assert.equal(Number(day.rows[0]!.grants), 2);
  const row = await db.execute<{ metric: string; quest_slot: number; task_slot: number; amount_hint: number; idos_user_id: string }>(
    sql`select metric, quest_slot, task_slot, amount_hint, idos_user_id from spoils_grants where grant_id = ${ids[1]!}`,
  );
  assert.equal(row.rows[0]!.metric, "spoils_slot2");
  assert.equal(Number(row.rows[0]!.quest_slot), 2);
  assert.equal(Number(row.rows[0]!.task_slot), 2);
  assert.equal(Number(row.rows[0]!.amount_hint), 200);
  assert.ok(row.rows[0]!.idos_user_id.startsWith("8YECHSD4/"));
});

test("enqueue: the 1st / 2nd / 3rd task of the day across exits pays 100 / 200 / 500", async () => {
  const u = await linkedUser();
  const info0 = await spoilsQuestInfo(db, u, "2026-10-10", [], 5, NOW, CFG);
  assert.equal(info0!.nextReward, 100);
  // A task finished while below the level still takes its place in the order.
  assert.deepEqual(await enqueue(u, [{ slot: 1, id: "containers_10" }], 2), []);
  assert.deepEqual(await enqueue(u, [{ slot: 2, id: "extract_twice" }], 5, CFG, new Date("2026-10-10T13:00:00Z")), [`2026-10-10:2:${u}`]);
  const info = await spoilsQuestInfo(db, u, "2026-10-10", [], 5, NOW, CFG);
  assert.equal(info!.nextReward, 500);
  assert.deepEqual(info!.today[2], { status: "pending", spoils: 200 });
  assert.deepEqual(await enqueue(u, [{ slot: 0, id: "extract_twice" }], 5, CFG, new Date("2026-10-10T14:00:00Z")), [`2026-10-10:3:${u}`]);
  const r = await db.execute<{ metric: string; amount_hint: number }>(sql`select metric, amount_hint from spoils_grants where grant_id = ${`2026-10-10:3:${u}`}`);
  assert.deepEqual([r.rows[0]!.metric, Number(r.rows[0]!.amount_hint)], ["spoils_slot3", 500]);
  assert.equal((await spoilsQuestInfo(db, u, "2026-10-10", [], 5, NOW, CFG))!.nextReward, null);
});

test("enqueue: nothing when off, unlinked, low level or a new account", async () => {
  const done = [{ slot: 0, id: "extract_twice" as const }];
  const a = await linkedUser();
  assert.deepEqual(await enqueue(a, done, 5, { ...CFG, enabled: false }), []);
  assert.deepEqual(await enqueue(a, done, 2), []);
  assert.deepEqual(await enqueue(await linkedUser({ idos: false }), done), []);
  assert.deepEqual(await enqueue(await linkedUser({ ageH: 2 }), done), []);
  const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from spoils_grants`);
  assert.equal(Number(n.rows[0]!.n), 0);
});

test("default config (Vlad 11.10): a level-1 account made an hour ago earns from its first task; the sheet says so", async () => {
  const cfg = { ...spoilsConfig({ SPOILS_REWARDS_ENABLED: "1" }), awardKey: "k" };
  const u = await linkedUser({ ageH: 1 });
  assert.deepEqual(await enqueue(u, [{ slot: 0, id: "extract_twice" }], 1, cfg), [`2026-10-10:1:${u}`]);
  const info = await spoilsQuestInfo(db, u, "2026-10-10", [], 1, NOW, cfg);
  assert.deepEqual([info!.eligibleNow, info!.why, info!.minAgeH], [true, null, 0]);
  // With an age gate set by the env, the sheet names it (the "too_new" line).
  const gated = await spoilsQuestInfo(db, u, "2026-10-10", [], 5, NOW, CFG);
  assert.deepEqual([gated!.eligibleNow, gated!.why, gated!.minAgeH], [false, "too_new", 24]);
});

test("enqueue: the title's daily budget", async () => {
  const cfg = { ...CFG, dailyGrants: 2 };
  const a = await linkedUser();
  const b = await linkedUser();
  assert.equal((await enqueue(a, [{ slot: 0, id: "extract_twice" }], 5, cfg)).length, 1);
  assert.equal((await enqueue(b, [{ slot: 0, id: "extract_twice" }, { slot: 1, id: "containers_10" }], 5, cfg)).length, 1);
  // The next UTC day has its own budget.
  assert.equal((await enqueue(a, [{ slot: 1, id: "containers_10" }], 5, cfg, new Date("2026-10-11T01:00:00Z"))).length, 1);
});

test("flush: execute then claim → claimed with the amount; IOU → iou", async () => {
  const u = await linkedUser();
  await enqueue(u, [{ slot: 0, id: "extract_twice" }]);
  const idos = fakeIdos();
  const r = await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: NOW, fetchImpl: idos.fetchImpl });
  assert.deepEqual(r, { claimed: 1, iou: 0, failed: 0 });
  assert.deepEqual(idos.calls.map((c) => c.path), ["execute", "claim"]);
  assert.deepEqual(idos.calls[0]!.body.FunctionParameter, { k: "k", grantId: `2026-10-10:1:${u}`, metric: "spoils_slot1", value: 1 });
  assert.equal(idos.calls[1]!.body.QuestID, "spoils_slot1");
  const [g] = await grants(u);
  assert.equal(g!.status, "claimed");
  assert.equal(g!.amount_hint, 25);
  assert.equal(g!.lease_until, null);

  const v = await linkedUser();
  await enqueue(v, [{ slot: 1, id: "containers_10" }]);
  const r2 = await flushSpoilsGrants(db, v, TICKET, { cfg: CFG, now: NOW, fetchImpl: fakeIdos({ claimCurrency: "Main_IOU" }).fetchImpl });
  assert.equal(r2.iou, 1);
  assert.equal((await grants(v))[0]!.status, "iou");
  const info = await spoilsQuestInfo(db, v, "2026-10-10", [], 5, NOW, CFG);
  assert.deepEqual(info!.today[1], { status: "iou", spoils: 25 });
  assert.equal(info!.iou, 1);
});

test("flush: an expired ticket keeps the grants; the next flush sends them", async () => {
  const u = await linkedUser();
  await enqueue(u, [{ slot: 0, id: "extract_twice" }, { slot: 1, id: "containers_10" }]);
  const r = await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: NOW, fetchImpl: fakeIdos({ execStatus: 401 }).fetchImpl });
  assert.equal(r.stopped, "invalid_session");
  assert.deepEqual((await grants(u)).map((g) => [g.status, g.lease_until, g.attempts]), [["pending", null, 0], ["pending", null, 0]]);
  // Claim expired after a successful execute: the grant stays `sent` and is claimed next time.
  const r2 = await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: NOW, fetchImpl: fakeIdos({ claimStatus: 401 }).fetchImpl });
  assert.equal(r2.stopped, "invalid_session");
  assert.deepEqual((await grants(u)).map((g) => g.status), ["sent", "pending"]);
  const idos = fakeIdos({ exec: { duplicate: true } });
  const r3 = await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: NOW, fetchImpl: idos.fetchImpl });
  assert.equal(r3.claimed, 2);
  assert.deepEqual(idos.calls.map((c) => c.path), ["claim", "execute", "claim"]);
});

test("flush: concurrent calls send each grant once", async () => {
  const u = await linkedUser();
  await enqueue(u, [{ slot: 0, id: "extract_twice" }, { slot: 1, id: "containers_10" }]);
  const idos = fakeIdos({ delayMs: 30 });
  const rs = await Promise.all([1, 2, 3].map(() => flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: NOW, fetchImpl: idos.fetchImpl })));
  assert.equal(rs.reduce((s, r) => s + r.claimed, 0), 2);
  assert.equal(idos.calls.filter((c) => c.path === "execute").length, 2);
  assert.deepEqual((await grants(u)).map((g) => g.status), ["claimed", "claimed"]);
});

test("flush: a backlog on one slot goes out one grant a day", async () => {
  const u = await linkedUser({ ageH: 200 });
  await enqueue(u, [{ slot: 0, id: "extract_twice" }], 5, CFG, new Date("2026-10-08T12:00:00Z"));
  await enqueue(u, [{ slot: 0, id: "extract_twice" }], 5, CFG, new Date("2026-10-09T12:00:00Z"));
  const idos = fakeIdos();
  const r = await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: NOW, fetchImpl: idos.fetchImpl });
  assert.equal(r.claimed, 1);
  assert.deepEqual((await grants(u)).map((g) => [g.grant_id.slice(0, 10), g.status, g.lease_until]), [
    ["2026-10-08", "claimed", null],
    ["2026-10-09", "pending", null],
  ]);
  // Same day again: slot 1 already went out today.
  const r2 = await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: NOW, fetchImpl: idos.fetchImpl });
  assert.equal(r2.claimed, 0);
  const r3 = await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: new Date("2026-10-11T08:00:00Z"), fetchImpl: idos.fetchImpl });
  assert.equal(r3.claimed, 1);
});

test("flush: script errors count attempts, then fail", async () => {
  const u = await linkedUser();
  await enqueue(u, [{ slot: 0, id: "extract_twice" }]);
  await db.execute(sql`update spoils_grants set attempts = 7`);
  const r = await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: NOW, fetchImpl: fakeIdos({ exec: { reason: "forbidden" } }).fetchImpl });
  assert.equal(r.failed, 1);
  const [g] = await grants(u);
  assert.equal(g!.status, "failed");
  assert.match(g!.last_error ?? "", /forbidden/);
});
