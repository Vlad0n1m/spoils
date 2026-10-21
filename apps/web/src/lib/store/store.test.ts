/**
 * SPOILS store against `extract_test` (migrations 029 + 031): a purchase is a payment intent (reason
 * "store"), paid here through the iDos backend with a fake payer or the wallet backend with a fixture
 * transaction; the real grant handler (grants.ts → store/grant.ts) delivers once.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/store/store.test.ts
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { STORE, storeProduct } from "@extract/shared";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import type { payLegs } from "../idos/store-pay";
import type { SpoilsPayConfig } from "../spoils-pay/config";
import { confirmWalletPayment, payIntentWithIdos, retryGrants } from "../spoils-pay/ledger";
import type { PayRpc } from "../spoils-pay/rpc";
import { payMemo } from "../spoils-pay/rules";
import { paymentTxFixture } from "../spoils-pay/test-fixtures";
import { createP2pListing } from "../p2p/market";
import { quoteStore, quoteStoreProducts, startStorePurchase } from "./store";
import { createIntent } from "../spoils-pay/ledger";

const { db, pool: pgPool } = openTestDb();
before(() => lockTestDb(pgPool));
after(() => closeTestDb(pgPool));

const MINT = "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";
const addr = () => Keypair.generate().publicKey.toBase58();
const CFG: SpoilsPayConfig = { mint: MINT, decimals: 6, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rpcUrl: "http://fake", seasonId: "t1", wallets: { owner: addr() } };
const NOW = new Date("2026-10-14T12:00:00Z");
/** $1 = 250 000 SPOILS. */
const PRICE = { usd: 0.000004, at: NOW.getTime() };
const deps = { cfg: CFG, price: async () => PRICE, now: () => NOW, samples: null };
const PLAYER = { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) };

beforeEach(async () => {
  await db.execute(sql`truncate table spoils_listings, spoils_pay_splits, spoils_payments, spoils_intents, spoils_season_pool, pass_unlocks cascade`);
  await resetDb(db);
});

function fakePay() {
  const calls: string[] = [];
  const pay = (async (_p, orderId, legs) => {
    calls.push(orderId);
    const total = legs.reduce((s, l) => s + l.spoils, 0);
    return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
  }) as typeof payLegs;
  return { pay, calls };
}

const count = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: number }>(q)).rows[0]?.n ?? 0);

async function buy(userId: string, product: string, requestId = randomUUID()) {
  const r = await startStorePurchase(db, userId, product, requestId, deps);
  assert.ok(r.ok, JSON.stringify(r));
  return r.intent;
}

test("quotes (HW §10.14): GET /api/store shows the guarded price a purchase asks; while the guard pauses, no price and priceMoving", async () => {
  const u = await makeUser(db);
  const steady = Array.from({ length: 360 }, (_, i) => ({ at: NOW.getTime() - i * 60_000, usd: PRICE.usd }));
  const samples = async () => steady;
  const p = storeProduct("rifle")!;
  // A spot 10 % over the TWAPs: the card shows what the intent asks (at the TWAP), not the spot's smaller amount.
  const spot = { usd: PRICE.usd * 1.1, at: NOW.getTime() };
  const q = await quoteStore(db, null, spot, { now: NOW, samples });
  const shown = q.products.find((x) => x.id === p.id)!.spoils;
  const asked = await createIntent(db, { userId: u, reason: "store", refId: `rifle.${randomUUID()}`, usdCents: p.usdCents }, { cfg: CFG, price: async () => spot, now: () => NOW, samples });
  assert.equal(String(shown), asked.spoils);
  assert.equal(q.priceMoving, false);
  // ×2: purchases pause; the store says so before anyone presses Buy.
  const moving = await quoteStore(db, null, { usd: PRICE.usd * 2, at: NOW.getTime() }, { now: NOW, samples });
  assert.equal(moving.priceMoving, true);
  assert.equal(moving.pausedLabel, "Token price is moving — try again in a few minutes");
  assert.ok(moving.products.every((x) => x.spoils === null));
  assert.equal(moving.priceAt, null);
});

test("quotes: USD → SPOILS at the live rate, rounded up to 1 000; no price → null", () => {
  const q = quoteStoreProducts(PRICE.usd);
  const smg = q.find((p) => p.id === "smg")!;
  assert.equal(smg.usdCents, 150);
  assert.equal(smg.spoils, 375_000);
  assert.equal(q.find((p) => p.id === "pistol")!.spoils, 125_000);
  assert.ok(quoteStoreProducts(null).every((p) => p.spoils === null));
  assert.ok(q.some((p) => !p.onSale));
  // Starter packs (21.10): the price of the parts shows next to the pack's.
  assert.deepEqual(
    q.filter((p) => p.section === "kit").map((p) => [p.id, p.usdCents, p.partsUsdCents]),
    [["scout_kit", 125, 175], ["raider_kit", 400, 500], ["veteran_kit", 750, 950]],
  );
  assert.equal(q.find((p) => p.id === "pistol")!.partsUsdCents, null);
});

test("starter packs: the Scout and Veteran packs deliver their gun, armor, backpack and ammo, trade-locked", async () => {
  for (const [id, want, ammo] of [
    ["scout_kit", [["armor_1", 0], ["backpack_1", 0], ["pistol", 0]], 60],
    ["veteran_kit", [["armor_3", 2], ["backpack_3", 2], ["rifle", 2]], 180],
  ] as const) {
    const u = await makeUser(db);
    const it = await buy(u, id, randomUUID());
    const { pay } = fakePay();
    assert.equal((await payIntentWithIdos(db, u, PLAYER, it.id, { pay, now: () => NOW })).status, "granted");
    const rows = await db.execute<{ def_id: string; rarity: number; lock_raids: number; bound: boolean }>(
      sql`select def_id, rarity, lock_raids, bound from items where owner_id = ${u} order by def_id`,
    );
    assert.deepEqual(rows.rows.map((x) => [x.def_id, x.rarity]), want.map((w) => [...w]), id);
    assert.ok(rows.rows.every((x) => x.lock_raids === STORE.LOCK_RAIDS && !x.bound), id);
    assert.equal(await count(sql`select qty as n from stash_stacks where user_id = ${u} and def_id = 'ammo_light'`), ammo);
  }
});

test("store purchase: intent at the USD price, all to the owner (21.10); paid → the starter pack lands once, trade-locked, not bound (21.10)", async () => {
  const u = await makeUser(db);
  const rid = randomUUID();
  const it = await buy(u, "raider_kit", rid);
  assert.equal(it.reason, "store");
  assert.equal(it.refId, `raider_kit.${rid}`);
  assert.equal(it.spoils, "1000000"); // $4
  assert.deepEqual(it.splits.map((s) => [s.kind, s.spoils]), [["owner", "1000000"]]);
  // Same request id → the same intent (a double click never makes two orders).
  assert.equal((await buy(u, "raider_kit", rid)).id, it.id);

  const { pay } = fakePay();
  const r = await payIntentWithIdos(db, u, PLAYER, it.id, { pay, now: () => NOW });
  assert.equal(r.status, "granted");
  const rows = await db.execute<{ def_id: string; rarity: number; origin: string; lock_raids: number; bound: boolean; state: string; durability: number }>(
    sql`select def_id, rarity, origin, lock_raids, bound, state, durability from items where owner_id = ${u} order by def_id`,
  );
  assert.deepEqual(
    rows.rows.map((x) => [x.def_id, x.rarity, x.origin, x.lock_raids, x.bound, x.state, x.durability]),
    [
      ["armor_2", 1, "primary_sale", STORE.LOCK_RAIDS, false, "in_stash", 100],
      ["backpack_2", 1, "primary_sale", STORE.LOCK_RAIDS, false, "in_stash", 100],
      ["smg", 1, "primary_sale", STORE.LOCK_RAIDS, false, "in_stash", 100],
    ],
  );
  assert.equal(await count(sql`select qty as n from stash_stacks where user_id = ${u} and def_id = 'ammo_light'`), 120);
  assert.equal(await count(sql`select count(*)::int as n from item_events where reason = 'grant' and ref_id = ${`store:${it.id}`}`), 3);

  // Replays never deliver again.
  assert.equal((await payIntentWithIdos(db, u, PLAYER, it.id, { pay, now: () => NOW })).status, "granted");
  assert.equal(await retryGrants(db), 0);
  assert.equal(await count(sql`select count(*)::int as n from items where owner_id = ${u}`), 3);
  assert.equal(await count(sql`select qty as n from stash_stacks where user_id = ${u} and def_id = 'ammo_light'`), 120);
});

test("store purchase from the wallet: verified transfer → one weapon; the same signature again changes nothing", async () => {
  const wallet = addr();
  const u = await makeUser(db);
  await db.execute(sql`update users set wallet_pubkey = ${wallet} where id = ${u}`);
  const it = await buy(u, "sniper");
  const s = bs58.encode(Keypair.generate().secretKey);
  const legs = it.splits.map((x) => ({ wallet: x.wallet!, amount: BigInt(Number(x.spoils) * 1e6) }));
  const tx = paymentTxFixture({ payer: wallet, mint: MINT, legs, memo: payMemo(it.id) });
  const rpc = { getTransaction: async (sg: string) => (sg === s ? tx : null) } as unknown as PayRpc;
  const wd = { cfg: CFG, rpc, now: () => NOW, confirmTimeoutMs: 20, pollMs: 5 };
  assert.equal((await confirmWalletPayment(db, wd, u, it.id, { signature: s })).status, "granted");
  assert.equal((await confirmWalletPayment(db, wd, u, it.id, { signature: s })).status, "granted");
  assert.equal(await count(sql`select count(*)::int as n from items where owner_id = ${u} and def_id = 'sniper'`), 1);
});

test("store cosmetic: owned after the purchase, a second purchase is refused", async () => {
  const u = await makeUser(db);
  const p = storeProduct("c_store_teal")!;
  const it = await buy(u, p.id);
  assert.equal(it.spoils, "250000"); // $1
  await payIntentWithIdos(db, u, PLAYER, it.id, { pay: fakePay().pay, now: () => NOW });
  assert.equal(await count(sql`select count(*)::int as n from pass_unlocks where user_id = ${u} and reward_id = ${p.cosmetic!} and source = 'store'`), 1);
  assert.deepEqual(await startStorePurchase(db, u, p.id, randomUUID(), deps), { ok: false, code: "owned" });
});

test("store: unknown, placeholder and bad request ids are refused before any intent", async () => {
  const u = await makeUser(db);
  assert.deepEqual(await startStorePurchase(db, u, "legendary_rifle", randomUUID(), deps), { ok: false, code: "bad_product" });
  assert.deepEqual(await startStorePurchase(db, u, "skin_placeholder_1", randomUUID(), deps), { ok: false, code: "not_on_sale" });
  assert.deepEqual(await startStorePurchase(db, u, "smg", "nope", deps), { ok: false, code: "bad_request" });
  assert.equal(await count(sql`select count(*)::int as n from spoils_intents`), 0);
});

test("trade lock: store gear cannot be listed until it was extracted in 3 raids", async () => {
  const u = await makeUser(db);
  await db.execute(sql`update users set wallet_pubkey = ${addr()} where id = ${u}`);
  const it = await buy(u, "pistol");
  await payIntentWithIdos(db, u, PLAYER, it.id, { pay: fakePay().pay, now: () => NOW });
  const item = (await db.execute<{ id: string }>(sql`select id from items where owner_id = ${u}`)).rows[0]!.id;
  assert.deepEqual(await createP2pListing(db, u, item, 5_000, { sellUnlockLevel: 1, now: NOW }), { ok: false, code: "trade_locked" });
  await db.execute(sql`update items set lock_raids = 0 where id = ${item}`);
  assert.equal((await createP2pListing(db, u, item, 5_000, { sellUnlockLevel: 1, now: NOW })).ok, true);
});
