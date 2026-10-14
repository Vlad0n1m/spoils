/**
 * Migration 033 (loot v2, WP-3) against the isolated test database: the file runs as psql would run it
 * (one simple-query batch), twice. The data steps close the old economy (HW §10.3): CR lots of players
 * back to their sellers, treasury lots and the lost pool / treasury destroyed, the SOL escrow's devnet
 * items destroyed, ALPHA finds bound (a P2P lot of one that no payment holds cancelled first, a held one
 * left for a later run). A re-run moves nothing; closed_states holds afterwards.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/inventory/migration-033.test.ts
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { itemEvents, items, listings, spoilsListings, type ItemState } from "../../db/schema";
import { checkInvariants } from "../admin/invariants";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "./test-db";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(async () => {
  await restoreNewerConstraints();
  await closeTestDb(pool);
});
beforeEach(async () => {
  await db.execute(sql`truncate table spoils_listings, spoils_intents cascade`);
  await resetDb(db);
});

const MIGRATION = readFileSync(new URL("../../../migrations/033_loot_v2.sql", import.meta.url), "utf8");

const ADD_CONSTRAINT = /alter table (\w+) add constraint (\w+)\b[^;]*;/gi;
/**
 * 033 re-creates CHECK constraints with the lists of its time (pass_unlocks_source); a later migration may widen
 * one again (038: 'workshop'). Once this file is done, the newest definition goes back, so the test files that run
 * after it on the same database see the current schema.
 */
async function restoreNewerConstraints(): Promise<void> {
  const dir = new URL("../../../migrations/", import.meta.url);
  const later = readdirSync(dir)
    .filter((f) => /^\d{3}_.+\.sql$/.test(f) && Number(f.slice(0, 3)) > 33)
    .sort()
    .map((f) => readFileSync(new URL(f, dir), "utf8"));
  for (const name of new Set([...MIGRATION.matchAll(ADD_CONSTRAINT)].map((m) => m[2]!))) {
    let newest: { table: string; stmt: string } | null = null;
    for (const text of later) for (const m of text.matchAll(ADD_CONSTRAINT)) if (m[2] === name) newest = { table: m[1]!, stmt: m[0] };
    if (newest) await pool.query(`alter table ${newest.table} drop constraint if exists ${name}; ${newest.stmt}`);
  }
}

/** An item with its journal row (the invariants read every item's journal). */
async function row(v: { def?: string; state: ItemState; owner?: string | null; origin?: "seed" | "alpha" | "mint"; bound?: boolean }): Promise<string> {
  const [r] = await db
    .insert(items)
    .values({ defId: v.def ?? "rifle", rarity: 1, durability: 80, state: v.state, ownerId: v.owner ?? null, origin: v.origin ?? "seed", bound: v.bound ?? false })
    .returning({ id: items.id });
  await db.insert(itemEvents).values({ itemId: r!.id, toState: v.state, toOwner: v.owner ?? null, reason: "grant", refId: "fixture", durability: 80 });
  return r!.id;
}

const state = async (id: string) => (await db.select().from(items).where(eq(items.id, id)))[0]!;
const reasons = async (id: string) => (await db.select().from(itemEvents).where(eq(itemEvents.itemId, id))).map((e) => e.reason).filter((r) => r !== "grant");
const later = () => new Date(Date.now() + 86_400_000);

test("033 closes the old economy once: CR lots, lost pool, treasury, onchain; ALPHA finds bound; a re-run moves nothing", async () => {
  const a = await makeUser(db);
  const b = await makeUser(db);
  // A player's CR lot and a treasury (NPC) lot.
  const crItem = await row({ state: "listed", owner: a });
  const [crLot] = await db.insert(listings).values({ itemId: crItem, sellerId: a, template: "rifle", priceMinor: 500n, status: "active", expiresAt: later() }).returning({ id: listings.id });
  const npcItem = await row({ state: "listed" });
  const [npcLot] = await db.insert(listings).values({ itemId: npcItem, sellerId: null, template: "rifle", priceMinor: 900n, status: "pending", expiresAt: later() }).returning({ id: listings.id });
  // The lost pool, the treasury, a devnet escrow item.
  const pooled = await row({ state: "lost_pool" });
  const taxed = await row({ state: "treasury" });
  const chain = await row({ state: "onchain", owner: b });
  // ALPHA finds: in a stash, on a P2P lot nobody pays, on a lot a buyer holds, already bound; a mint find.
  const alpha = await row({ state: "in_stash", owner: a, origin: "alpha" });
  const alphaLot = await row({ state: "listed", owner: a, origin: "alpha", def: "smg" });
  const [freeLot] = await db.insert(spoilsListings).values({ itemId: alphaLot, sellerId: a, template: "smg", priceSpoils: 1000, expiresAt: later() }).returning({ id: spoilsListings.id });
  const heldItem = await row({ state: "listed", owner: b, origin: "alpha", def: "sniper" });
  const [heldLot] = await db
    .insert(spoilsListings)
    .values({ itemId: heldItem, sellerId: b, template: "sniper", priceSpoils: 5000, expiresAt: later(), reservedBy: a, reservedUntil: new Date(Date.now() + 600_000) })
    .returning({ id: spoilsListings.id });
  const alreadyBound = await row({ state: "in_stash", owner: b, origin: "alpha", bound: true });
  const minted = await row({ state: "in_stash", owner: b, origin: "mint" });

  await pool.query(MIGRATION);

  const cr = await state(crItem);
  assert.deepEqual([cr.state, cr.ownerId], ["in_stash", a], "a player's CR lot: the item back to the seller");
  assert.deepEqual(await reasons(crItem), ["v2_market_closed"]);
  const lots = await db.select().from(listings);
  assert.ok(lots.every((l) => l.status === "cancelled" && l.closedAt), JSON.stringify(lots.map((l) => l.status)));
  assert.ok(crLot && npcLot);
  for (const [id, why] of [[npcItem, "v2_pool_closed"], [pooled, "v2_pool_closed"], [taxed, "v2_pool_closed"], [chain, "v2_devnet_closed"]] as const) {
    const it = await state(id);
    assert.deepEqual([it.state, it.ownerId, it.matchId, it.loadoutId], ["destroyed", null, null, null], id);
    assert.deepEqual(await reasons(id), [why], id);
  }
  // ALPHA: bound, the free lot cancelled first, the held one left alone.
  assert.deepEqual([(await state(alpha)).bound, await reasons(alpha)], [true, ["v2_alpha_bound"]]);
  const al = await state(alphaLot);
  assert.deepEqual([al.state, al.bound], ["in_stash", true]);
  assert.deepEqual(await reasons(alphaLot), ["p2p_cancel", "v2_alpha_bound"]);
  assert.equal((await db.select().from(spoilsListings).where(eq(spoilsListings.id, freeLot!.id)))[0]!.status, "cancelled");
  const held = await state(heldItem);
  assert.deepEqual([held.state, held.bound], ["listed", false], "a lot a payment holds: its grant moves it; a re-run binds it later");
  assert.equal((await db.select().from(spoilsListings).where(eq(spoilsListings.id, heldLot!.id)))[0]!.status, "active");
  assert.deepEqual(await reasons(alreadyBound), []);
  assert.deepEqual([(await state(minted)).bound, await reasons(minted)], [false, []], "only origin 'alpha' is bound");
  // The regulator's multipliers start at 1.
  const mm = await db.execute<{ key: string; value: unknown }>(sql`select key, value from economy_params where key like 'mint_mult_t%' order by key`);
  assert.deepEqual(mm.rows.map((r) => [r.key, r.value]), [["mint_mult_t1", 1], ["mint_mult_t2", 1], ["mint_mult_t3", 1], ["mint_mult_t4", 1]]);

  // A re-run moves nothing.
  const evBefore = (await db.select().from(itemEvents)).length;
  const versions = async () => (await db.select({ id: items.id, v: items.version }).from(items).orderBy(items.id)).map((x) => `${x.id}:${x.v}`);
  const vBefore = await versions();
  await pool.query(MIGRATION);
  assert.equal((await db.select().from(itemEvents)).length, evBefore);
  assert.deepEqual(await versions(), vBefore);

  // The held lot expires unsold: the next run binds the item too (the lot itself the market expires).
  await db.update(spoilsListings).set({ status: "expired", reservedBy: null, reservedUntil: null }).where(eq(spoilsListings.id, heldLot!.id));
  await db.update(items).set({ state: "in_stash" }).where(eq(items.id, heldItem));
  await db.insert(itemEvents).values({ itemId: heldItem, fromState: "listed", toState: "in_stash", fromOwner: b, toOwner: b, reason: "p2p_expire", refId: heldLot!.id });
  await pool.query(MIGRATION);
  assert.equal((await state(heldItem)).bound, true);

  const run = await checkInvariants(db);
  const bad = run.checks.filter((c) => c.status !== "ok").map((c) => `${c.key}: ${c.sample.join(",")}`);
  assert.deepEqual(bad, []);
});

test("033 binds the Raider kit's items bought before loot v2 (decision 22), found by their store grant; other store gear stays tradable", async () => {
  const a = await makeUser(db);
  /** A paid store intent for `product` and its granted items (lib/store/grant.ts: origin primary_sale, 'grant' store:<intent>). */
  const buy = async (product: string, defs: string[]) => {
    const r = await db.execute<{ id: string }>(sql`
      insert into spoils_intents (user_id, reason, ref_id, season_id, amount_base, splits, status, expires_at)
      values (${a}, 'store', ${`${product}.${crypto.randomUUID()}`}, 's0', 1000, '[]'::jsonb, 'granted', now() + interval '1 day')
      returning id`);
    const intent = r.rows[0]!.id;
    const ids: string[] = [];
    for (const def of defs) {
      const [it] = await db.insert(items).values({ defId: def, rarity: 1, durability: 100, state: "in_stash", ownerId: a, origin: "primary_sale", lockRaids: 0 }).returning({ id: items.id });
      await db.insert(itemEvents).values({ itemId: it!.id, toState: "in_stash", toOwner: a, reason: "grant", refId: `store:${intent}`, durability: 100 });
      ids.push(it!.id);
    }
    return ids;
  };
  const kit = await buy("raider_kit", ["smg", "armor_2", "backpack_2"]);
  const [lone] = await buy("armor_2", ["armor_2"]);
  // One kit item is on a P2P lot nobody pays for: cancelled first, then bound.
  await db.update(items).set({ state: "listed" }).where(eq(items.id, kit[0]!));
  const [lot] = await db.insert(spoilsListings).values({ itemId: kit[0]!, sellerId: a, template: "smg", priceSpoils: 1000, expiresAt: later() }).returning({ id: spoilsListings.id });

  await pool.query(MIGRATION);

  for (const id of kit) {
    const it = await state(id);
    assert.deepEqual([it.state, it.bound], ["in_stash", true], id);
  }
  assert.deepEqual(await reasons(kit[0]!), ["p2p_cancel", "v2_kit_bound"]);
  assert.deepEqual(await reasons(kit[1]!), ["v2_kit_bound"]);
  assert.equal((await db.select().from(spoilsListings).where(eq(spoilsListings.id, lot!.id)))[0]!.status, "cancelled");
  assert.deepEqual([(await state(lone!)).bound, await reasons(lone!)], [false, []], "a single store armor is not the kit");
  const n = (await db.select().from(itemEvents)).length;
  await pool.query(MIGRATION);
  assert.equal((await db.select().from(itemEvents)).length, n, "a re-run binds nothing twice");
});

test("033 on a database with nothing to close changes nothing", async () => {
  const a = await makeUser(db);
  const kept = await row({ state: "in_stash", owner: a });
  await pool.query(MIGRATION);
  const it = await state(kept);
  assert.deepEqual([it.state, it.ownerId, it.bound, it.version], ["in_stash", a, false, 0]);
  assert.deepEqual(await reasons(kept), []);
});
