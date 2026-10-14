/**
 * B6 invariant check (and loot v2's mint_conservation / closed_states, WP-3) against the isolated test
 * database (see inventory/test-db.ts).
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/admin/invariants.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { BUDGET, WORLD, type EntryRequest, type ExitFind, type MatchEndReport, type ShardOpenRequest, type SettledItem } from "@extract/shared";
import { invariantRuns, items, listings, moneyLedger, users } from "../../db/schema";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { lockLoadout } from "../inventory/loadout";
import { applyEnd, applyExit } from "../inventory/raids";
import { enterRaid, openShard } from "../inventory/world";
import { toRaidDur } from "../economy/value";
import { alertInvariantFailures, checkInvariants, CHECKS, runInvariants, type InvariantRun } from "./invariants";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table invariant_runs`);
});

let cycle = 640_200;
async function shard(): Promise<string> {
  const startsAt = Date.now();
  const req: ShardOpenRequest = {
    matchId: randomUUID(),
    cycleId: cycle++,
    shard: 0,
    roomId: "room1",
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

async function enter(matchId: string, userId: string, loadoutId = ""): Promise<EntryRequest> {
  const e: EntryRequest = { matchId, entryId: randomUUID(), userId, loadoutId, atMs: 60_000, targets: 30, bossAlive: true };
  const r = await enterRaid(db, e);
  assert.equal(r.status, "accepted", r.reason);
  return e;
}

/** Extracts `e` with these loot v2 finds (each found by the extractor in this entry). */
async function extractFinds(e: EntryRequest, found: Array<SettledItem & { src?: ExitFind["src"]; cls?: ExitFind["cls"] }>) {
  const r = await applyExit(db, {
    matchId: e.matchId,
    userId: e.userId,
    entryId: e.entryId,
    exit: "extract",
    enteredAtMs: e.atMs,
    atMs: e.atMs + 600_000,
    kills: 0,
    level: 1,
    extracted: found.map(({ src: _s, cls: _c, ...it }) => it),
    lost: [],
    destroyed: [],
    finds: found.map((f) => ({ uid: f.uid, src: f.src ?? "mint", cls: f.cls ?? "tradable", tier: 2, by: e.userId, entry: e.entryId, atMs: 120_000 })),
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 },
  });
  assert.equal(r.status, "applied");
}

function endOf(matchId: string, over: Partial<MatchEndReport> = {}): MatchEndReport {
  return { matchId, mapId: "steppe", matchSeed: 7, startedAt: Date.now() - 600_000, endedAt: Date.now(), participants: [], leftOnMap: [], minted: [], ...over };
}

/**
 * A small live-like world built only through the real services (loot v2): player A extracted three
 * finds (two budget mints and a Worn field armor), locked the pistol and is back on a running shard
 * with it; player B is on the free kit.
 */
async function liveWorld() {
  const a = await makeUser(db, "inv_a");
  const first = await shard();
  const e1 = await enter(first, a);
  const pistol = randomUUID();
  const rifle = randomUUID();
  await extractFinds(e1, [
    { uid: pistol, def: "pistol", qty: 1, rarity: 1, dur: 90 },
    { uid: rifle, def: "rifle", qty: 1, rarity: 2, dur: 80 },
    { uid: randomUUID(), def: "armor_1", qty: 1, rarity: 0, dur: toRaidDur("armor_1", 60), src: "field", cls: "worn" },
  ]);
  const lock = await lockLoadout(db, a, [{ key: "w1", itemId: pistol, def: "pistol", qty: 1 }]);
  assert.ok(lock.ok, JSON.stringify(lock));
  const matchId = await shard();
  await enter(matchId, a, lock.ok ? lock.loadoutId : "");
  const b = await makeUser(db, "inv_b");
  await enter(matchId, b);
  return { a, b, pistol, rifle, matchId, firstMatch: first };
}

const byKey = (run: InvariantRun, key: string) => {
  const c = run.checks.find((x) => x.key === key);
  assert.ok(c, key);
  return c;
};

describe("invariant check (B6)", () => {
  test("an empty and a live-like database pass every check; the run is stored and no alert fires", async () => {
    const empty = await checkInvariants(db);
    assert.ok(empty.ok, JSON.stringify(empty.checks.filter((c) => c.status !== "ok")));

    const w = await liveWorld();
    const found = await db.execute<{ n: number }>(sql`select count(*)::int as n from item_events where reason in ('mint_found', 'field_found')`);
    assert.equal(Number(found.rows[0]!.n), 3, "the finds have journal rows, so mint_conservation has rows");
    assert.ok(w.rifle);
    let alerts = 0;
    const run = await runInvariants(db, "test", { alert: async () => void alerts++ });
    assert.ok(run.ok, JSON.stringify(run.checks.filter((c) => c.status !== "ok"), null, 1));
    assert.equal(run.checks.length, CHECKS.length);
    assert.equal(alerts, 0);
    const [row] = await db.select().from(invariantRuns).where(eq(invariantRuns.id, run.id));
    assert.ok(row && row.ok && row.trigger === "test" && row.failed === 0 && row.checks.length === CHECKS.length);
    assert.match(byKey(run, "state_counts").detail ?? "", /in_raid \d+\/\d+/);
    assert.match(byKey(run, "mint_conservation").detail ?? "", /строк находок 2/);
  });

  test("injected dupes and mismatches are each found with the offending ids", async () => {
    const w = await liveWorld();
    const [stashItem] = await db.select().from(items).where(sql`${items.ownerId} = ${w.a} and ${items.state} = 'in_stash'`).limit(1);
    const [found] = await db.select().from(items).where(eq(items.id, w.rifle));

    // A duplicated item: a copy of a stash item with no journal entry.
    const [dupe] = await db
      .insert(items)
      .values({ defId: stashItem!.defId, rarity: stashItem!.rarity, state: "in_stash", ownerId: w.a, origin: stashItem!.origin })
      .returning({ id: items.id });
    // A find moved to another stash without its journal entry.
    await db.update(items).set({ ownerId: w.b }).where(eq(items.id, found!.id));
    // A row back in the closed lost pool (loot v2 never writes it).
    const [pooled] = await db.insert(items).values({ defId: "smg", state: "lost_pool", origin: "seed" }).returning({ id: items.id });
    // A stash item that also points at the running raid.
    await db.update(items).set({ matchId: w.matchId }).where(eq(items.id, stashItem!.id));
    // The locked pistol back in the stash while its loadout still lists it (stash and raid at once).
    await db.update(items).set({ state: "in_stash", loadoutId: null }).where(eq(items.id, w.pistol));
    // CR and money without a ledger row; a negative balance.
    await db.update(users).set({ credits: sql`${users.credits} + 500` }).where(eq(users.id, w.a));
    await db.update(users).set({ balanceCents: -7n }).where(eq(users.id, w.b));
    // The house pays someone, and a sale whose sides do not net to zero.
    await db.insert(moneyLedger).values({ account: "house", deltaMinor: -100n, reason: "payout", refId: "inj-payout" });
    await db.insert(moneyLedger).values({ account: w.a, deltaMinor: 50n, reason: "sale", refId: "inj-sale" });
    await db.insert(moneyLedger).values({ account: "ghost", deltaMinor: 1n, reason: "dev_topup", refId: "inj-ghost" });
    // A listing over an item that is not listed; a raid that claims one more release than its entries.
    const [stray] = await db
      .insert(listings)
      .values({ itemId: dupe!.id, sellerId: w.a, template: "x", priceMinor: 10n, status: "active", expiresAt: new Date(Date.now() + 3_600_000) })
      .returning({ id: listings.id });
    await db.execute(sql`update raids set pool_released = pool_released + 1 where match_id = ${w.matchId}`);

    let alerted: InvariantRun | null = null;
    const run = await runInvariants(db, "test", { alert: async (r) => void (alerted = r) });
    assert.equal(run.ok, false);
    assert.ok(alerted, "the alert hook fires on a failed run");
    const has = (key: string, id: string) => {
      const c = byKey(run, key);
      assert.equal(c.status, "fail", `${key}: ${JSON.stringify(c)}`);
      assert.ok(c.sample.includes(id), `${key} sample ${JSON.stringify(c.sample)} lacks ${id}`);
    };
    has("item_journal", dupe!.id);
    has("item_journal", found!.id);
    has("state_counts", "in_stash");
    has("state_counts", "lost_pool");
    has("closed_states", pooled!.id);
    has("closed_states", `lot:${stray!.id}`);
    has("item_placement", stashItem!.id);
    has("stash_vs_raid", w.pistol);
    has("credits_ledger", w.a);
    has("money_ledger", w.b);
    has("non_negative", `user:${w.b}`);
    has("money_paired", "inj-sale");
    has("money_accounts", "ghost");
    has("listings", dupe!.id);
    has("pool", `raid:${w.matchId}`);
    const house = byKey(run, "house_only_receives");
    assert.equal(house.status, "fail");
    assert.ok(house.sample.some((s) => s.startsWith("ledger:")));
    assert.ok(stray);

    const [row] = await db.select().from(invariantRuns).where(eq(invariantRuns.id, run.id));
    assert.equal(row!.ok, false);
    assert.equal(row!.failed, run.checks.filter((c) => c.status !== "ok").length);
  });

  test("mint_conservation: a settled room's rows from budget finds never exceed its reported account; a room that minted with no account fails", async () => {
    const a = await makeUser(db);
    const finds = (n: number) => Array.from({ length: n }, () => ({ uid: randomUUID(), def: "smg", qty: 1, rarity: 1, dur: 90 }));
    // Honest room: 2 finds, account minted 2 of a 2.4 budget (spent 2). A field find is outside the budget.
    const ok = await shard();
    await extractFinds(await enter(ok, a), [...finds(2), { uid: randomUUID(), def: "armor_1", qty: 1, rarity: 0, dur: 40, src: "field", cls: "worn" }]);
    await applyEnd(db, endOf(ok, { mint: { budget: 2.4, spent: 2, minted: 2, legendary: 0 } }));
    // A room whose rows exceed what it reported.
    const over = await shard();
    await extractFinds(await enter(over, a), finds(3));
    await applyEnd(db, endOf(over, { mint: { budget: 2.4, spent: 2, minted: 2, legendary: 0 } }));
    // A room that spent more slots than its budget.
    const spent = await shard();
    await extractFinds(await enter(spent, a), finds(1));
    await applyEnd(db, endOf(spent, { mint: { budget: 1.5, spent: 3, minted: 3, legendary: 0 } }));
    // A room that settled with finds but without an account (an old server's report or a bug).
    const none = await shard();
    await extractFinds(await enter(none, a), finds(1));
    await applyEnd(db, endOf(none));
    // A running room is not judged yet.
    await extractFinds(await enter(await shard(), a), finds(1));
    const c = byKey(await checkInvariants(db), "mint_conservation");
    assert.equal(c.status, "fail");
    assert.deepEqual(c.sample, [`match:${over}`, `match:${spent}`, `match:${none}`].sort());
    assert.match(c.detail ?? "", /комнат 5, строк находок 8/);
    assert.ok(BUDGET.HARD_CAP_PER_ROOM >= 3);
  });

  test("samples are bounded at 10 while the count is exact", async () => {
    const u = await makeUser(db);
    await db.insert(items).values(Array.from({ length: 25 }, () => ({ defId: "rifle", state: "in_stash" as const, ownerId: u, origin: "seed" as const })));
    const c = byKey(await checkInvariants(db), "item_journal");
    assert.equal(c.count, 25);
    assert.equal(c.sample.length, 10);
  });

  test("a check that errors is reported as error; the others still run in the same snapshot", async () => {
    const boom = { key: "boom", title: "boom", run: async (tx: Parameters<(typeof CHECKS)[number]["run"]>[0]) => {
      await tx.execute(sql`select 1 / 0`);
      return { count: 0, sample: [] };
    } };
    const run = await checkInvariants(db, [boom, ...CHECKS.slice(0, 2)]);
    assert.equal(run.checks[0]!.status, "error");
    assert.match(run.checks[0]!.detail ?? "", /division by zero/);
    assert.deepEqual(run.checks.slice(1).map((c) => c.status), ["ok", "ok"]);
    assert.equal(run.failed, 1);
  });

  test("the checks only read: a run changes nothing but invariant_runs", async () => {
    await liveWorld();
    const snap = async () =>
      (await db.execute<{ s: string }>(sql`select
        (select md5(string_agg(i::text, '' order by id)) from items i) ||
        (select count(*) from item_events) || (select md5(string_agg(u.credits || ':' || u.balance_cents, '' order by id)) from users u) ||
        (select count(*) from money_ledger) || (select count(*) from credit_ledger) as s`)).rows[0]!.s;
    const before = await snap();
    await runInvariants(db, "test", { alert: async () => undefined });
    assert.equal(await snap(), before);
  });

  test("alert hook: logs a line and posts the text to ALERT_WEBHOOK_URL; without it only logs", async () => {
    const got: string[] = [];
    const srv = createServer((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", () => {
        got.push(b);
        res.end("ok");
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const run: InvariantRun = {
      startedAt: new Date(),
      finishedAt: new Date(),
      durationMs: 1,
      ok: false,
      failed: 1,
      checks: [{ key: "credits_ledger", title: "t", status: "fail", count: 2, sample: ["u1", "u2"], ms: 1 }],
    };
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      await alertInvariantFailures(run, { ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/hook` });
      await alertInvariantFailures(run, {});
    } finally {
      console.error = orig;
      srv.close();
    }
    assert.equal(got.length, 1);
    const body = JSON.parse(got[0]!) as { text: string; content: string };
    assert.match(body.text, /credits_ledger: 2 \(e\.g\. u1, u2\)/);
    assert.equal(body.content, body.text);
    assert.equal(errors.filter((e) => e.startsWith("[invariants] FAILED credits_ledger=2")).length, 2);
    assert.ok(errors.every((e) => !e.includes(String(port))), "the webhook URL is never logged");
  });
});
