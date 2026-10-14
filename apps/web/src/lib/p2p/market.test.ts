/**
 * Player market in SPOILS against `extract_test` (migrations 029 + 031): list → reserve (payment intent
 * with p2p splits) → the buyer's wallet pays (fixture transaction, fake RPC) → the real grant moves the
 * item once. Also: listing rules, own lot, linked wallets, reservations, cancel / expiry, iDos refusal.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/p2p/market.test.ts
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { ITEM_SINKS } from "@extract/shared";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import type { SpoilsPayConfig } from "../spoils-pay/config";
import { INTENT_TTL_MS, PayError, confirmWalletPayment, payIntentWithIdos, type IntentDto } from "../spoils-pay/ledger";
import type { PayRpc } from "../spoils-pay/rpc";
import { payMemo, splitAmounts, p2pSplits, spoilsToBase } from "../spoils-pay/rules";
import { paymentTxFixture } from "../spoils-pay/test-fixtures";
import {
  P2P,
  browseP2pListings,
  cancelP2pListing,
  createP2pListing,
  expireP2pListings,
  myP2pListings,
  releaseP2pReservation,
  reserveP2pListing,
} from "./market";

const { db, pool: pgPool } = openTestDb();
before(() => lockTestDb(pgPool));
after(() => closeTestDb(pgPool));

const MINT = "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";
const addr = () => Keypair.generate().publicKey.toBase58();
const OWNER = addr();
const POOL = addr();
const CFG: SpoilsPayConfig = { mint: MINT, decimals: 6, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rpcUrl: "http://fake", seasonId: "t1", wallets: { owner: OWNER, pool: POOL } };
const NOW = new Date("2026-10-14T12:00:00Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);
const LIST = { sellUnlockLevel: 1, now: NOW };

beforeEach(async () => {
  await db.execute(sql`truncate table spoils_listings, spoils_pay_splits, spoils_payments, spoils_intents, spoils_season_pool cascade`);
  await resetDb(db);
});

async function player(wallet: string | null = addr()): Promise<{ id: string; wallet: string | null }> {
  const id = await makeUser(db);
  if (wallet) await db.execute(sql`update users set wallet_pubkey = ${wallet} where id = ${id}`);
  return { id, wallet };
}

const reserve = (buyer: string, lot: string, now = NOW) => reserveP2pListing(db, buyer, lot, { cfg: CFG, now: () => now });

/** A wallet backend whose chain holds a correct payment of `intent` by `payer` under a fresh signature. */
function paidChain(intent: IntentDto, payer: string) {
  const s = bs58.encode(Keypair.generate().secretKey);
  const legs = intent.splits.map((x) => ({ wallet: x.wallet!, amount: BigInt(Math.round(Number(x.spoils) * 1e6)) }));
  const tx = paymentTxFixture({ payer, mint: MINT, legs, memo: payMemo(intent.id) });
  const rpc = { getTransaction: async (sg: string) => (sg === s ? tx : null) } as unknown as PayRpc;
  return { s, deps: { cfg: CFG, rpc, now: () => NOW, confirmTimeoutMs: 20, pollMs: 5 } };
}

const itemRow = async (id: string) =>
  (await db.execute<{ state: string; owner_id: string | null }>(sql`select state, owner_id from items where id = ${id}`)).rows[0]!;
const lotRow = async (id: string) =>
  (await db.execute<{ status: string; buyer_id: string | null }>(sql`select status, buyer_id from spoils_listings where id = ${id}`)).rows[0]!;

async function listed(seller: { id: string }, price = 10_000, def = "rifle") {
  const item = await makeItem(db, { def, rarity: 1, ownerId: seller.id });
  const r = await createP2pListing(db, seller.id, item, price, LIST);
  assert.ok(r.ok, JSON.stringify(r));
  return { item, lot: r.listingId };
}

test("split math: 95 % to the seller, the 5 % fee 50/50 owner / pool, sums exact", () => {
  for (const whole of [1, 7, 999, 10_000, 1_234_567]) {
    const total = spoilsToBase(whole);
    const [seller, owner, pool] = splitAmounts(total, p2pSplits(addr()));
    assert.equal(seller! + owner! + pool!, total);
    assert.equal(seller, (total * 9_500n) / 10_000n);
    assert.equal(pool, (total * 250n) / 10_000n);
    assert.ok(owner! >= pool!);
  }
});

test("listing → reservation → wallet payment → the item moves to the buyer once", async () => {
  const seller = await player();
  const buyer = await player();
  const { item, lot } = await listed(seller, 20_000);
  assert.equal((await itemRow(item)).state, "listed");

  const r = await reserve(buyer.id, lot);
  assert.ok(r.ok);
  const it = r.intent;
  assert.equal(it.reason, "p2p");
  assert.equal(it.spoils, "20000");
  assert.deepEqual(it.splits.map((s) => [s.kind, s.wallet, s.spoils]), [["recipient", seller.wallet, "19000"], ["owner", OWNER, "500"], ["pool", POOL, "500"]]);
  // The same buyer again gets the same intent back.
  const again = await reserve(buyer.id, lot);
  assert.ok(again.ok && again.intent.id === it.id && again.resumed);
  // Another buyer is blocked while the reservation is live.
  const other = await player();
  assert.deepEqual(await reserve(other.id, lot), { ok: false, code: "reserved" });
  // The seller cannot pull the lot from under a paying buyer.
  assert.deepEqual(await cancelP2pListing(db, seller.id, lot, NOW), { ok: false, code: "reserved" });

  const { s, deps } = paidChain(it, buyer.wallet!);
  const [a, b] = await Promise.all([
    confirmWalletPayment(db, deps, buyer.id, it.id, { signature: s }),
    confirmWalletPayment(db, deps, buyer.id, it.id, { signature: s }),
  ]);
  assert.equal(a.status, "granted");
  assert.equal(b.status, "granted");
  assert.deepEqual(await itemRow(item), { state: "in_stash", owner_id: buyer.id });
  assert.deepEqual(await lotRow(lot), { status: "sold", buyer_id: buyer.id });
  const moves = await db.execute<{ n: number }>(sql`select count(*)::int as n from item_events where item_id = ${item} and reason = 'p2p_buy'`);
  assert.equal(moves.rows[0]!.n, 1);
  // Sold: nobody can reserve it again.
  assert.deepEqual(await reserve(other.id, lot), { ok: false, code: "gone" });
  assert.equal((await browseP2pListings(db, { viewerId: null, now: NOW })).length, 0);
  assert.equal((await myP2pListings(db, seller.id, 50, NOW))[0]!.status, "sold");
});

test("a lot cannot be bought by its seller", async () => {
  const seller = await player();
  const { lot } = await listed(seller);
  assert.deepEqual(await reserve(seller.id, lot), { ok: false, code: "own_listing" });
  assert.equal(await releaseP2pReservation(db, seller.id, lot), false);
});

test("listing needs a linked wallet; buying needs one too, and the seller still linked", async () => {
  const noWallet = await player(null);
  const item = await makeItem(db, { def: "armor_2", rarity: 1, ownerId: noWallet.id });
  assert.deepEqual(await createP2pListing(db, noWallet.id, item, 1_000, LIST), { ok: false, code: "no_wallet" });
  assert.equal((await itemRow(item)).state, "in_stash");

  const seller = await player();
  const { lot } = await listed(seller);
  assert.deepEqual(await reserve(noWallet.id, lot), { ok: false, code: "no_wallet" });
  await db.execute(sql`update users set wallet_pubkey = null where id = ${seller.id}`);
  const buyer = await player();
  assert.deepEqual(await reserve(buyer.id, lot), { ok: false, code: "seller_no_wallet" });
});

test("listing rules: bound, trade lock, broken, worn down, junk, not owned, bad price, level, max active lots", async () => {
  const s = await player();
  const mk = (v: Parameters<typeof makeItem>[1]) => makeItem(db, { ownerId: s.id, ...v });
  const code = async (item: string, price = 1_000, opts = LIST) => {
    const r = await createP2pListing(db, s.id, item, price, opts);
    return r.ok ? "ok" : r.code;
  };
  assert.equal(await code(await mk({ def: "rifle", bound: true })), "bound");
  assert.equal(await code(await mk({ def: "rifle", lockRaids: 2 })), "trade_locked");
  assert.equal(await code(await mk({ def: "rifle", dur: 0 })), "broken");
  assert.equal(await code(await mk({ def: "rifle", dur: ITEM_SINKS.LIST_MIN_DUR * 100 - 1 })), "worn_down", "loot v2: below LIST_MIN_DUR");
  assert.equal(await code(await mk({ def: "junk_gpu" })), "not_tradable");
  assert.equal(await code(await makeItem(db, { def: "rifle", ownerId: (await player()).id })), "not_found");
  assert.equal(await code(await mk({ def: "rifle" }), 0), "bad_price");
  assert.equal(await code(await mk({ def: "rifle" }), 1.5), "bad_price");
  assert.equal(await code(await mk({ def: "rifle" }), 1_000, { sellUnlockLevel: 5, now: NOW }), "level_locked");
  for (let i = 0; i < P2P.MAX_ACTIVE; i++) assert.equal(await code(await mk({ def: "pistol" })), "ok");
  assert.equal(await code(await mk({ def: "pistol" })), "too_many_listings");
});

test("P2P cannot be paid from the iDos balance (the seller needs ServerGrantPolicy Backed)", async () => {
  const seller = await player();
  const buyer = await player();
  const { lot } = await listed(seller);
  const r = await reserve(buyer.id, lot);
  assert.ok(r.ok);
  await assert.rejects(
    payIntentWithIdos(db, buyer.id, { titleId: "T", userId: "U", ticket: "t".repeat(40) }, r.intent.id, { now: () => NOW }),
    (e: unknown) => e instanceof PayError && e.code === "idos_unsupported",
  );
});

test("a lapsed reservation frees the lot: the next buyer takes over, the old intent is cancelled", async () => {
  const seller = await player();
  const a = await player();
  const b = await player();
  const { item, lot } = await listed(seller);
  const ra = await reserve(a.id, lot);
  assert.ok(ra.ok);
  // Still inside TTL + grace: blocked.
  assert.deepEqual(await reserve(b.id, lot, at(INTENT_TTL_MS + 60_000)), { ok: false, code: "reserved" });
  const later = at(INTENT_TTL_MS + P2P.GRACE_MS + 1_000);
  const rb = await reserve(b.id, lot, later);
  assert.ok(rb.ok && rb.intent.id !== ra.intent.id);
  const old = await db.execute<{ status: string }>(sql`select status from spoils_intents where id = ${ra.intent.id}`);
  assert.equal(old.rows[0]!.status, "cancelled");
  // The old buyer's late payment proof is refused (its intent is cancelled); b's pays and gets the item.
  const late = paidChain(ra.intent, a.wallet!);
  await assert.rejects(confirmWalletPayment(db, late.deps, a.id, ra.intent.id, { signature: late.s }), (e: unknown) => e instanceof PayError && e.code === "not_pending");
  const ok = paidChain(rb.intent, b.wallet!);
  assert.equal((await confirmWalletPayment(db, ok.deps, b.id, rb.intent.id, { signature: ok.s })).status, "granted");
  assert.deepEqual(await itemRow(item), { state: "in_stash", owner_id: b.id });
});

test("a signed payment in flight keeps the lot reserved past the TTL", async () => {
  const seller = await player();
  const a = await player();
  const b = await player();
  const { lot } = await listed(seller);
  const ra = await reserve(a.id, lot);
  assert.ok(ra.ok);
  await db.execute(sql`update spoils_intents set last_signature = 'sig-in-flight', backend = 'wallet' where id = ${ra.intent.id}`);
  assert.deepEqual(await reserve(b.id, lot, at(INTENT_TTL_MS + P2P.GRACE_MS + 60_000)), { ok: false, code: "reserved" });
  assert.equal(await expireP2pListings(db, at(P2P.TTL_MS + 1_000)), 0);
});

test("the buyer can release an unsigned reservation; cancel and 7-day expiry return the item", async () => {
  const seller = await player();
  const buyer = await player();
  const { item, lot } = await listed(seller);
  const r = await reserve(buyer.id, lot);
  assert.ok(r.ok);
  assert.equal(await releaseP2pReservation(db, buyer.id, lot), true);
  assert.deepEqual(await cancelP2pListing(db, seller.id, lot, NOW), { ok: true });
  assert.deepEqual(await itemRow(item), { state: "in_stash", owner_id: seller.id });
  assert.equal((await lotRow(lot)).status, "cancelled");

  const second = await listed(seller);
  assert.equal(await expireP2pListings(db, at(P2P.TTL_MS - 1_000)), 0);
  assert.equal(await expireP2pListings(db, at(P2P.TTL_MS + 1_000)), 1);
  assert.deepEqual(await itemRow(second.item), { state: "in_stash", owner_id: seller.id });
  assert.equal((await lotRow(second.lot)).status, "expired");
  const other = await player();
  assert.deepEqual(await cancelP2pListing(db, other.id, second.lot, NOW), { ok: false, code: "not_yours" });
});

test("browse: filters by category, sorts by price, shows reservations", async () => {
  const seller = await player();
  const buyer = await player();
  const cheap = await listed(seller, 3_000, "pistol");
  await listed(seller, 9_000, "armor_2");
  await listed(seller, 5_000, "rifle");
  const all = await browseP2pListings(db, { viewerId: buyer.id, now: NOW });
  assert.deepEqual(all.map((l) => l.price), [3_000, 5_000, 9_000]);
  assert.deepEqual((await browseP2pListings(db, { viewerId: buyer.id, cat: "armor", now: NOW })).map((l) => l.item.def), ["armor_2"]);
  await reserve(buyer.id, cheap.lot);
  const mine = (await browseP2pListings(db, { viewerId: buyer.id, now: NOW })).find((l) => l.id === cheap.lot)!;
  assert.equal(mine.reservedByMe, true);
  const theirs = (await browseP2pListings(db, { viewerId: null, now: NOW })).find((l) => l.id === cheap.lot)!;
  assert.equal(theirs.reserved, true);
});
