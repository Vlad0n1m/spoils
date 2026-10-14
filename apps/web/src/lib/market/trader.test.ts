/**
 * The CR trader under loot v2 (WP-3, docs/HEX_WORLD.md §10.11–§10.12) against the isolated test
 * database: repair binds the item and lowers its maximum (Worn finds are never repaired), CR cosmetics
 * are bought once through pass_unlocks (source 'cr'); both idempotent on the request id.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/market/trader.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { COSMETICS, ITEM_SINKS, crCosmetics, repairQuote, type WearableKind } from "@extract/shared";
import { creditLedger, itemEvents, items, passUnlocks, users } from "../../db/schema";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { buyCrCosmetic, repairItem } from "./trader";
import { equipCosmetic } from "../quests/quests";
import { getStash } from "../inventory/stash";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(() => resetDb(db));

const credits = async (id: string) => Number((await db.select({ c: users.credits }).from(users).where(eq(users.id, id)))[0]!.c);
const item = async (id: string) => (await db.select().from(items).where(eq(items.id, id)))[0]!;
const setCredits = (id: string, cr: number) => db.update(users).set({ credits: cr }).where(eq(users.id, id));

describe("repair (HW §10.12)", () => {
  test("restores to the new maximum for CR, binds the item, journals it; a replay charges nothing", async () => {
    const u = await makeUser(db);
    await setCredits(u, 5_000);
    const rifle = await makeItem(db, { def: "rifle", rarity: 2, dur: 40, ownerId: u });
    const q = repairQuote("rifle", 2, 40, 100)!;
    assert.deepEqual(q, { restored: 60, cr: 60 * ITEM_SINKS.REPAIR_CR_PER_POINT.weapon[2]!, maxAfter: 100 - ITEM_SINKS.REPAIR_MAX_DECAY * 60 });
    const req = randomUUID();
    const r = await repairItem(db, u, rifle, req);
    assert.deepEqual(r, { ok: true, applied: true, credits: 5_000 - q.cr, itemId: rifle, durability: q.maxAfter, maxDurability: q.maxAfter, bound: true, cr: q.cr });
    const it = await item(rifle);
    assert.deepEqual([it.durability, it.maxDurability, it.bound, it.state, it.ownerId], [q.maxAfter, q.maxAfter, true, "in_stash", u]);
    const ev = await db.select().from(itemEvents).where(and(eq(itemEvents.itemId, rifle), eq(itemEvents.reason, "repair")));
    assert.deepEqual(ev.map((e) => [e.refId, e.durability]), [[`repair:${req}`, q.maxAfter]]);
    const again = await repairItem(db, u, rifle, req);
    assert.ok(again.ok && !again.applied && again.cr === 0);
    assert.equal(await credits(u), 5_000 - q.cr);
    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, u));
    assert.deepEqual(ledger.map((l) => [l.reason, l.delta]), [["repair", -q.cr]]);
    // A second repair of the now full item has nothing to restore.
    assert.deepEqual(await repairItem(db, u, rifle, randomUUID()), { ok: false, code: "full" });
  });

  test("armor and backpacks by level; a Worn find, someone else's item, a listed item and short CR are refused with nothing charged", async () => {
    const u = await makeUser(db);
    await setCredits(u, 1_000);
    const vest = await makeItem(db, { def: "armor_3", dur: 50, ownerId: u });
    const r = await repairItem(db, u, vest, randomUUID());
    assert.ok(r.ok);
    assert.equal(r.ok && r.cr, Math.ceil(50 * ITEM_SINKS.REPAIR_CR_PER_POINT.armor[3]!));

    const worn = await makeItem(db, { def: "smg", rarity: 1, dur: 50, ownerId: u, bound: true });
    await db.update(items).set({ mintClass: "worn" }).where(eq(items.id, worn));
    assert.deepEqual(await repairItem(db, u, worn, randomUUID()), { ok: false, code: "worn" });
    const other = await makeItem(db, { def: "smg", rarity: 1, dur: 50, ownerId: await makeUser(db) });
    assert.deepEqual(await repairItem(db, u, other, randomUUID()), { ok: false, code: "not_found" });
    const listed = await makeItem(db, { def: "smg", rarity: 1, dur: 50, ownerId: u, state: "listed" });
    assert.deepEqual(await repairItem(db, u, listed, randomUUID()), { ok: false, code: "not_in_stash" });
    assert.deepEqual(await repairItem(db, u, listed, "nope"), { ok: false, code: "bad_request" });
    const before = await credits(u);
    const sniper = await makeItem(db, { def: "sniper", rarity: 3, dur: 1, ownerId: u });
    assert.deepEqual(await repairItem(db, u, sniper, randomUUID()), { ok: false, code: "insufficient_credits" });
    assert.equal(await credits(u), before);
    const s = await item(sniper);
    assert.deepEqual([s.durability, s.bound], [1, false], "nothing changed");
  });

  test("the stash tells the client what it may repair (and at what price) and which finds are Worn", async () => {
    const u = await makeUser(db);
    const rifle = await makeItem(db, { def: "rifle", rarity: 2, dur: 40, ownerId: u });
    const full = await makeItem(db, { def: "rifle", rarity: 0, dur: 100, ownerId: u });
    const worn = await makeItem(db, { def: "smg", rarity: 1, dur: 50, ownerId: u, bound: true });
    await db.update(items).set({ mintClass: "worn", origin: "mint" }).where(eq(items.id, worn));
    const found = await makeItem(db, { def: "armor_2", dur: 60, ownerId: u });
    await db.update(items).set({ mintClass: "tradable", origin: "mint" }).where(eq(items.id, found));
    const listed = await makeItem(db, { def: "smg", rarity: 1, dur: 50, ownerId: u, state: "listed" });
    const st = (await getStash(db, u))!;
    const by = new Map(st.uniques.map((x) => [x.id, x]));
    const q = repairQuote("rifle", 2, 40, 100)!;
    assert.deepEqual([by.get(rifle)!.mintClass, by.get(rifle)!.repair], [null, { cr: q.cr, maxAfter: q.maxAfter, binds: true }]);
    assert.equal(by.get(full)!.repair, null, "nothing to restore");
    assert.deepEqual([by.get(worn)!.mintClass, by.get(worn)!.repair], ["worn", null], "Worn: never repaired");
    assert.deepEqual([by.get(found)!.mintClass, by.get(found)!.repair?.binds], ["tradable", true]);
    assert.equal(by.get(listed)!.repair, null, "only from the stash");
    // The offer is what the trader then charges.
    const r = await repairItem(db, u, rifle, randomUUID());
    assert.ok(r.ok && r.cr === by.get(rifle)!.repair!.cr && r.maxDurability === by.get(rifle)!.repair!.maxAfter);
    const after = (await getStash(db, u))!.uniques.find((x) => x.id === rifle)!;
    assert.deepEqual([after.bound, after.repair], [true, null], "repaired to its new maximum: nothing left to repair");
  });
});

describe("CR cosmetics (HW §10.11)", () => {
  test("the catalog is titles, kill-feed sprays and banners the store does not sell; a purchase grants a pass_unlocks row of source 'cr' once; then it is worn", async () => {
    const list = crCosmetics();
    const kinds = new Set(["title", "spray", "banner"]);
    assert.ok(list.length > 0 && list.every((c) => c.grant === "cr" && kinds.has(c.kind) && (c.cr ?? 0) > 0));
    for (const k of kinds) assert.ok(list.some((c) => c.kind === k), `the catalog has a ${k}`);
    for (const k of kinds) await buyOnce(list.find((c) => c.kind === k)!);
  });

  async function buyOnce(pick: (typeof COSMETICS)[string]) {
    const u = await makeUser(db);
    await setCredits(u, pick.cr! + 10);
    const req = randomUUID();
    // Not owned yet: it cannot be worn.
    assert.deepEqual(await equipCosmetic(db, u, pick.kind as WearableKind, pick.id), { ok: false, code: "locked" });
    assert.deepEqual(await buyCrCosmetic(db, u, pick.id, req), { ok: true, applied: true, credits: 10, id: pick.id });
    assert.deepEqual(await buyCrCosmetic(db, u, pick.id, req), { ok: true, applied: false, credits: 10, id: pick.id }, "a double click");
    assert.deepEqual(await buyCrCosmetic(db, u, pick.id, randomUUID()), { ok: false, code: "owned" });
    const rows = await db.select().from(passUnlocks).where(eq(passUnlocks.userId, u));
    assert.deepEqual(rows.map((r) => [r.rewardId, r.source]), [[pick.id, "cr"]]);
    assert.equal(await credits(u), 10);
    // Owned: worn through the same equip as the level rewards (users.title / spray / kill_banner).
    const worn = await equipCosmetic(db, u, pick.kind as WearableKind, pick.id);
    assert.ok(worn.ok && worn.equipped[pick.kind as WearableKind] === pick.id, JSON.stringify(worn));
    const off = await equipCosmetic(db, u, pick.kind as WearableKind, null);
    assert.ok(off.ok && off.equipped[pick.kind as WearableKind] === null);
  }

  test("not for sale: an unknown id or a cosmetic of another grant; short CR charges nothing", async () => {
    const u = await makeUser(db);
    await setCredits(u, 100);
    const notCr = Object.values(COSMETICS).find((c) => c.grant !== "cr")!;
    assert.deepEqual(await buyCrCosmetic(db, u, notCr.id, randomUUID()), { ok: false, code: "bad_item" });
    assert.deepEqual(await buyCrCosmetic(db, u, "t-nope", randomUUID()), { ok: false, code: "bad_item" });
    assert.deepEqual(await buyCrCosmetic(db, u, crCosmetics()[0]!.id, "x"), { ok: false, code: "bad_request" });
    assert.deepEqual(await buyCrCosmetic(db, u, crCosmetics()[0]!.id, randomUUID()), { ok: false, code: "insufficient_credits" });
    assert.equal(await credits(u), 100);
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from pass_unlocks where user_id = ${u}`);
    assert.equal(Number(n.rows[0]!.n), 0);
  });
});

describe("CR cosmetics: concurrency (review)", () => {
  test("two clicks with different request ids at once charge once: the second answers owned, no CR lost", async () => {
    const u = await makeUser(db);
    const pick = crCosmetics()[0]!;
    await setCredits(u, pick.cr! * 3);
    // Hold the user row while three clicks start, so every one of them reads "not owned" before any can charge.
    const hold = await pool.connect();
    await hold.query("begin");
    await hold.query("select 1 from users where id = $1 for update", [u]);
    const pending = Promise.all([buyCrCosmetic(db, u, pick.id, randomUUID()), buyCrCosmetic(db, u, pick.id, randomUUID()), buyCrCosmetic(db, u, pick.id, randomUUID())]);
    await new Promise((r) => setTimeout(r, 300));
    await hold.query("commit");
    hold.release();
    const rs = await pending;
    assert.equal(rs.filter((r) => r.ok && r.applied).length, 1, JSON.stringify(rs));
    assert.equal(rs.filter((r) => !r.ok && r.code === "owned").length, 2, JSON.stringify(rs));
    assert.equal(await credits(u), pick.cr! * 2, "charged once");
    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, u));
    assert.equal(ledger.length, 1);
  });
});
