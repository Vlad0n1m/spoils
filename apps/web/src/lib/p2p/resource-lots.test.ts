/**
 * Resource lots of the player market (WP-10; docs/HEX_WORLD.md §9.8: 5–100 units of one def, the usual fee; lib/p2p/
 * resource-lots.ts) against the package's own test database: list (the bounds, the non-scoring units first, the open
 * lots limit shared with gear), the units' `listed` state, cancel and lazy expiry back to the stash, reserve → the
 * buyer's wallet pays (fixture transaction, fake RPC) → the real `p2p_res` grant moves the units once with clean =
 * false, the stash's Resources section (resource_stash_v) on both sides; CR lots (pivot 21.10): no wallet, bought at once,
 * the fee burned.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_10_events \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/p2p/resource-lots.test.ts
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { RES_MARKET } from "@extract/shared";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import type { SpoilsPayConfig } from "../spoils-pay/config";
import { confirmWalletPayment, type IntentDto } from "../spoils-pay/ledger";
import type { PayRpc } from "../spoils-pay/rpc";
import { payMemo } from "../spoils-pay/rules";
import { paymentTxFixture } from "../spoils-pay/test-fixtures";
import { getStash } from "../inventory/stash";
import { P2P, createP2pListing } from "./market";
import { P2P_RES_REASON, browseResourceLots, buyCrResourceLot, cancelResourceLot, createResourceLot, expireResourceLots, myResourceLots, reserveResourceLot } from "./resource-lots";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));

const MINT = "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";
const addr = () => Keypair.generate().publicKey.toBase58();
const CFG: SpoilsPayConfig = { mint: MINT, decimals: 6, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rpcUrl: "http://fake", seasonId: "t1", wallets: { owner: addr() } };
const NOW = new Date("2026-10-14T12:00:00Z");
const LIST = { sellUnlockLevel: 1, now: NOW };

beforeEach(async () => {
  await db.execute(sql`truncate table resource_listings, resource_units, spoils_listings, spoils_pay_splits, spoils_payments, spoils_intents, spoils_season_pool cascade`);
  await resetDb(db);
});

async function player(wallet: string | null = addr()): Promise<{ id: string; wallet: string | null }> {
  const id = await makeUser(db);
  if (wallet) await db.execute(sql`update users set wallet_pubkey = ${wallet} where id = ${id}`);
  return { id, wallet };
}

/** `n` stashed units of `def` of `owner`; `own` — carried out by him for his guild (they would score), else bought / foreign. */
async function stashUnits(owner: string, n: number, o: { def?: string; w?: number; own?: boolean; ev?: string; from?: number; at?: Date } = {}): Promise<string> {
  const ev = o.ev ?? randomUUID();
  const g = randomUUID();
  for (let k = 0; k < n; k++) {
    await db.execute(sql`
      insert into resource_units (event_id, seq, world_id, def, w, state, minted_to, mint_guild, acq, owner, extracted_by, extracted_guild_id, extracted_at, clean)
      values (${ev}::uuid, ${(o.from ?? 1) + k}, 'eu1', ${o.def ?? "res_oil"}, ${o.w ?? 1}, 'in_stash', ${owner}::uuid, ${g}::uuid,
        ${o.own === false ? "{mint,ground_gift}" : "{mint}"}::text[], ${owner}::uuid, ${owner}::uuid, ${g}::uuid, ${o.at ?? NOW}, true)`);
  }
  return ev;
}

const unitStates = async (owner: string | null, listing?: string) =>
  (await db.execute<{ state: string; n: number }>(sql`
    select state, count(*)::int as n from resource_units where ${listing ? sql`listing_id = ${listing}::uuid` : sql`owner = ${owner}::uuid`} group by state order by state`)).rows.map((r) => [r.state, Number(r.n)]);

function paidChain(intent: IntentDto, payer: string) {
  const s = bs58.encode(Keypair.generate().secretKey);
  const legs = intent.splits.map((x) => ({ wallet: x.wallet!, amount: BigInt(Math.round(Number(x.spoils) * 1e6)) }));
  const tx = paymentTxFixture({ payer, mint: MINT, legs, memo: payMemo(intent.id) });
  const rpc = { getTransaction: async (sg: string) => (sg === s ? tx : null) } as unknown as PayRpc;
  return { s, deps: { cfg: CFG, rpc, now: () => NOW, confirmTimeoutMs: 20, pollMs: 5 } };
}

test("list: RES_MARKET bounds, enough units, a wallet; the units that would not score go first; they turn `listed`", async () => {
  const seller = await player();
  await stashUnits(seller.id, 8, { own: true, at: new Date(NOW.getTime() - 3_600_000) });
  const foreign = await stashUnits(seller.id, 4, { own: false });
  assert.deepEqual(await createResourceLot(db, seller.id, { resource: "oil", units: RES_MARKET.LOT_MIN - 1, price: 100 }, LIST), { ok: false, code: "bad_units" });
  assert.deepEqual(await createResourceLot(db, seller.id, { resource: "oil", units: RES_MARKET.LOT_MAX + 1, price: 100 }, LIST), { ok: false, code: "bad_units" });
  assert.deepEqual(await createResourceLot(db, seller.id, { resource: "gold", units: 5, price: 100 }, LIST), { ok: false, code: "not_enough" });
  assert.deepEqual(await createResourceLot(db, seller.id, { resource: "uranium", units: 5, price: 100 }, LIST), { ok: false, code: "bad_resource" });
  assert.deepEqual(await createResourceLot(db, seller.id, { resource: "oil", units: 5, price: 1.5 }, LIST), { ok: false, code: "bad_price" });
  const noWallet = await player(null);
  await stashUnits(noWallet.id, 5);
  assert.deepEqual(await createResourceLot(db, noWallet.id, { resource: "oil", units: 5, price: 100 }, LIST), { ok: false, code: "no_wallet" });
  const r = await createResourceLot(db, seller.id, { resource: "oil", units: 6, price: 600 }, LIST);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.units, 6);
  assert.equal(r.bp, 6);
  // The 4 foreign units first, then 2 of his own.
  const picked = await db.execute<{ event_id: string; n: number }>(sql`
    select event_id::text as event_id, count(*)::int as n from resource_units where listing_id = ${r.listingId}::uuid and state = 'listed' group by event_id`);
  assert.equal(picked.rows.find((x) => x.event_id === foreign)?.n, 4);
  assert.deepEqual(await unitStates(seller.id), [["in_stash", 6], ["listed", 6]]);
  // The stash shows them: 6 in the stash (all his own), 6 on the market.
  const st = await getStash(db, seller.id, NOW);
  assert.deepEqual(st!.resources, [{ resource: "oil", def: "res_oil", units: 6, bp: 6, own: 6, listed: 6, donateBy: null }]);
  // The open lots limit counts gear and resources together.
  await db.execute(sql`update users set level = 50 where id = ${seller.id}`);
  for (let i = 0; i < P2P.MAX_ACTIVE - 1; i++) {
    const item = await makeItem(db, { def: "rifle", rarity: 1, ownerId: seller.id });
    assert.ok((await createP2pListing(db, seller.id, item, 1_000, LIST)).ok);
  }
  assert.deepEqual(await createResourceLot(db, seller.id, { resource: "oil", units: 5, price: 500 }, LIST), { ok: false, code: "too_many_listings" });
  // … both ways: the gear side counts the resource lot too (it did not — a seller could hold MAX_ACTIVE of each).
  const extra = await makeItem(db, { def: "rifle", rarity: 1, ownerId: seller.id });
  assert.deepEqual(await createP2pListing(db, seller.id, extra, 1_000, LIST), { ok: false, code: "too_many_listings" });
});

test("cancel and lazy expiry give the units back; a lot can be bought once: the units move with clean = false", async () => {
  const seller = await player();
  const buyer = await player();
  await stashUnits(seller.id, 30);
  const a = await createResourceLot(db, seller.id, { resource: "oil", units: 10, price: 1_000 }, LIST);
  assert.ok(a.ok);
  assert.deepEqual(await cancelResourceLot(db, buyer.id, a.listingId, NOW), { ok: false, code: "not_yours" });
  assert.deepEqual(await cancelResourceLot(db, seller.id, a.listingId, NOW), { ok: true });
  assert.deepEqual(await unitStates(seller.id), [["in_stash", 30]]);
  const b = await createResourceLot(db, seller.id, { resource: "oil", units: 10, price: 1_000 }, LIST);
  assert.ok(b.ok);
  assert.equal(await expireResourceLots(db, new Date(NOW.getTime() + P2P.TTL_MS + 1_000)), 1);
  assert.deepEqual(await unitStates(seller.id), [["in_stash", 30]]);
  // Browse, reserve, pay: the grant moves the 12 units once.
  const c = await createResourceLot(db, seller.id, { resource: "oil", units: 12, price: 1_200 }, LIST);
  assert.ok(c.ok);
  const board = await browseResourceLots(db, { viewerId: buyer.id, now: NOW });
  assert.equal(board.length, 1);
  assert.deepEqual([board[0]!.resource, board[0]!.units, board[0]!.bp, board[0]!.price, board[0]!.mine], ["oil", 12, 12, 1_200, false]);
  assert.deepEqual(await reserveResourceLot(db, seller.id, c.listingId, { cfg: CFG, now: () => NOW }), { ok: false, code: "own_listing" });
  const rs = await reserveResourceLot(db, buyer.id, c.listingId, { cfg: CFG, now: () => NOW });
  assert.ok(rs.ok, JSON.stringify(rs));
  assert.equal(rs.intent.reason, P2P_RES_REASON);
  assert.equal(rs.intent.splits.find((x) => x.kind === "recipient")?.wallet, seller.wallet);
  assert.deepEqual(await cancelResourceLot(db, seller.id, c.listingId, NOW), { ok: false, code: "reserved" });
  const { s, deps } = paidChain(rs.intent, buyer.wallet!);
  const [x, y] = await Promise.all([
    confirmWalletPayment(db, deps, buyer.id, rs.intent.id, { signature: s }),
    confirmWalletPayment(db, deps, buyer.id, rs.intent.id, { signature: s }),
  ]);
  assert.equal(x.status, "granted");
  assert.equal(y.status, "granted");
  assert.deepEqual(await unitStates(buyer.id), [["in_stash", 12]]);
  assert.deepEqual(await unitStates(seller.id), [["in_stash", 18]]);
  const rows = await db.execute<{ clean: boolean; extracted_by: string; listing_id: string | null }>(sql`
    select clean, extracted_by::text as extracted_by, listing_id::text as listing_id from resource_units where owner = ${buyer.id}::uuid`);
  // GS P-4 p. 1–2: not carried out by the buyer, and clean = false — a bought unit never scores.
  assert.ok(rows.rows.every((u) => u.clean === false && u.extracted_by === seller.id && u.listing_id === null));
  const lot = await db.execute<{ status: string; buyer_id: string }>(sql`select status, buyer_id::text as buyer_id from resource_listings where id = ${c.listingId}::uuid`);
  assert.deepEqual(lot.rows[0], { status: "sold", buyer_id: buyer.id });
  assert.deepEqual((await getStash(db, buyer.id, NOW))!.resources, [{ resource: "oil", def: "res_oil", units: 12, bp: 12, own: 0, listed: 0, donateBy: null }]);
  assert.equal((await myResourceLots(db, seller.id, 50, NOW)).find((l) => l.id === c.listingId)!.status, "sold");
  assert.deepEqual(await reserveResourceLot(db, buyer.id, c.listingId, { cfg: CFG, now: () => NOW }), { ok: false, code: "gone" });
});

test("CR resource lot: no wallet needed; bought at once for CR (fee burned), the units move with clean = false; refusals", async () => {
  const seller = await player(null);
  const buyer = await player(null);
  await db.execute(sql`update users set credits = 3000 where id = ${buyer.id}`);
  await stashUnits(seller.id, 12);
  const sellerBefore = Number((await db.execute<{ credits: string }>(sql`select credits from users where id = ${seller.id}`)).rows[0]!.credits);
  const lot = await createResourceLot(db, seller.id, { resource: "oil", units: 10, price: 2_000, currency: "cr" }, LIST);
  assert.ok(lot.ok, JSON.stringify(lot));
  const [dto] = await browseResourceLots(db, { viewerId: buyer.id, resource: null, now: NOW });
  assert.equal(dto!.currency, "cr");
  // The SPOILS rails refuse a CR lot; the seller cannot buy his own.
  const viaRails = await reserveResourceLot(db, buyer.id, lot.listingId, { cfg: CFG, now: () => NOW });
  assert.equal(!viaRails.ok && viaRails.code, "cr_lot");
  assert.deepEqual(await buyCrResourceLot(db, seller.id, lot.listingId, NOW), { ok: false, code: "own_listing" });
  const poor = await player(null);
  await db.execute(sql`update users set credits = 10 where id = ${poor.id}`);
  assert.deepEqual(await buyCrResourceLot(db, poor.id, lot.listingId, NOW), { ok: false, code: "no_credits" });
  const r = await buyCrResourceLot(db, buyer.id, lot.listingId, NOW);
  assert.deepEqual(r, { ok: true, listingId: lot.listingId, units: 10, price: 2_000, credits: 1_000 });
  const sellerAfter = Number((await db.execute<{ credits: string }>(sql`select credits from users where id = ${seller.id}`)).rows[0]!.credits);
  assert.equal(sellerAfter - sellerBefore, 1_900);
  const moved = await db.execute<{ n: number; clean: boolean }>(sql`select count(*)::int as n, bool_or(clean) as clean from resource_units where owner = ${buyer.id}::uuid and state = 'in_stash'`);
  assert.deepEqual({ n: Number(moved.rows[0]!.n), clean: moved.rows[0]!.clean }, { n: 10, clean: false });
  assert.deepEqual(await buyCrResourceLot(db, poor.id, lot.listingId, NOW), { ok: false, code: "gone" });
  // A SPOILS lot is never bought with CR.
  const walleted = await player();
  await stashUnits(walleted.id, 5);
  const sp = await createResourceLot(db, walleted.id, { resource: "oil", units: 5, price: 500 }, LIST);
  assert.ok(sp.ok);
  assert.deepEqual(await buyCrResourceLot(db, buyer.id, sp.listingId, NOW), { ok: false, code: "spoils_lot" });
});
