/**
 * SPOILS payment ledger against the isolated `extract_test` database (see inventory/test-db.ts; needs
 * migration 029), a fake mainnet RPC serving fixture transactions and a fake iDos payer. Covers:
 * intent idempotency, the wallet backend (prepare, relay of the signed transaction, confirm by
 * signature), exactly-once grant (replays, concurrent confirms, duplicate payments), verification
 * failures through the service (signer not linked, wrong amount / mint, missing memo, reused
 * signature), grant errors and retries, the iDos backend (owed-to-pool, refund_owed, unsupported
 * splits) and the season pool balance; loot v2's intent price guard (HW §10.14) and the spoils-price cron.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/spoils-pay/ledger.test.ts
 * No network: nothing here talks to Solana or iDos.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Keypair, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import type { payLegs } from "../idos/store-pay";
import { adminSpoilsPay } from "./admin";
import type { SpoilsPayConfig } from "./config";
import type { GrantHandler } from "./grants";
import {
  PayError,
  confirmWalletPayment,
  createIntent,
  payIntentWithIdos,
  prepareWalletPayment,
  retryGrants,
  seasonPool,
  type WalletDeps,
} from "./ledger";
import type { PayRpc, SignatureStatus } from "./rpc";
import { p2pSplits, payMemo, usdCentsToSpoils } from "./rules";
import { PRICE_GUARD, guardedPrice, inJumpHour, priceGuardEnabled, quoteGuarded, samplePrice } from "./price-guard";
import { PARAM, setParam } from "../economy/params";
import { SHOP_GUARD } from "@extract/shared";
import { spoilsPriceSamples } from "../../db/schema";
import { paymentTxFixture, type FixtureLeg } from "./test-fixtures";

const { db, pool: pgPool } = openTestDb();
before(() => lockTestDb(pgPool));
after(() => closeTestDb(pgPool));

const MINT = "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";
const addr = () => Keypair.generate().publicKey.toBase58();
const OWNER = addr();
const POOL = addr();
const CFG: SpoilsPayConfig = { mint: MINT, decimals: 6, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rpcUrl: "http://fake", seasonId: "t1", wallets: { owner: OWNER, pool: POOL } };
const NOW = new Date("2026-10-13T12:00:00Z");
const PRICE = { usd: 0.000004, at: NOW.getTime() };
const sig = () => bs58.encode(Keypair.generate().secretKey); // 64 random bytes, signature-shaped

beforeEach(async () => {
  await db.execute(sql`truncate table guild_create_orders, season_passes, spoils_pay_splits, spoils_payments, spoils_intents, spoils_season_pool cascade`);
  await resetDb(db);
});

/** A fake mainnet RPC: transactions by signature, statuses, a token balance; records sends. */
function fakeRpc(o: { balance?: bigint } = {}) {
  const txs = new Map<string, unknown>();
  const statuses = new Map<string, SignatureStatus>();
  const sent: string[] = [];
  let onSend: ((b64: string) => void) | null = null;
  const rpc: PayRpc = {
    getTransaction: async (s) => txs.get(s) ?? null,
    sendTransaction: async (b64) => {
      sent.push(b64);
      onSend?.(b64);
      return "sent";
    },
    getSignatureStatus: async (s) => statuses.get(s) ?? null,
    getLatestBlockhash: async () => ({ blockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", lastValidBlockHeight: 1_000 }),
    getBlockHeight: async () => 900,
    getTokenBalance: async () => o.balance ?? 10n ** 15n,
    getSolBalance: async () => 1e9,
  };
  return { rpc, txs, statuses, sent, setOnSend: (f: (b64: string) => void) => (onSend = f) };
}

async function userWithWallet(wallet: string | null = addr()): Promise<{ id: string; wallet: string | null }> {
  const id = await makeUser(db);
  if (wallet) await db.execute(sql`update users set wallet_pubkey = ${wallet}, wallet_linked_at = now() where id = ${id}`);
  return { id, wallet };
}

function counter() {
  const calls: string[] = [];
  const handler: GrantHandler = async (tx, it) => {
    calls.push(it.id);
    await tx.execute(sql`select 1`);
    return { delivered: it.refId };
  };
  return { calls, handlers: { test: handler } };
}

const intentFor = (userId: string, o: { refId?: string; usdCents?: number; spoils?: number; splits?: ReturnType<typeof p2pSplits> } = {}) =>
  createIntent(
    db,
    { userId, reason: "test", refId: o.refId ?? randomUUID(), ...(o.spoils !== undefined ? { spoils: o.spoils } : { usdCents: o.usdCents ?? 1000 }), ...(o.splits ? { splits: o.splits } : {}) },
    { cfg: CFG, price: async () => PRICE, now: () => NOW, samples: null },
  );

/** The fixture of a correct payment of `intent` by `payer` (legs from the intent). */
function goodTx(intent: { id: string; splits: Array<{ wallet: string | null; spoils: string }> }, payer: string, patch: (l: FixtureLeg[]) => FixtureLeg[] = (l) => l, memo: string | null = payMemo(intent.id)) {
  const legs = intent.splits.map((s) => ({ wallet: s.wallet!, amount: BigInt(Math.round(Number(s.spoils) * 1e6)) }));
  return paymentTxFixture({ payer, mint: MINT, legs: patch(legs), memo });
}

const walletDeps = (rpc: PayRpc, handlers?: Record<string, GrantHandler>): WalletDeps => ({ cfg: CFG, rpc, handlers, now: () => NOW, confirmTimeoutMs: 50, pollMs: 5 });

async function rejects(p: Promise<unknown>, code: string, detail?: string) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof PayError, String(e));
    assert.equal(e.code, code);
    if (detail) assert.equal(e.detail, detail);
    return true;
  });
}

const count = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: number }>(q)).rows[0]?.n ?? 0);

// ------------------------------------------------------------------------------------------ intents

test("intent: USD converts at the live price, 50/50 split, idempotent per (reason, refId)", async () => {
  const u = await userWithWallet();
  const a = await intentFor(u.id, { refId: "guild:1" });
  assert.equal(a.spoils, "2500000"); // $10 at $0.000004
  assert.equal(a.status, "pending");
  assert.deepEqual(a.splits.map((s) => [s.kind, s.wallet, s.spoils]), [["owner", OWNER, "1250000"], ["pool", POOL, "1250000"]]);
  assert.equal(a.memo, `spoils:pay:${a.id}`);
  // Same reason + refId → the same intent (even if the price moved).
  const again = await createIntent(db, { userId: u.id, reason: "test", refId: "guild:1", usdCents: 1000 }, { cfg: CFG, price: async () => ({ usd: 1, at: 0 }) });
  assert.equal(again.id, a.id);
  assert.equal(again.spoils, "2500000");
  // Another player cannot take it over.
  const other = await userWithWallet();
  await rejects(createIntent(db, { userId: other.id, reason: "test", refId: "guild:1", usdCents: 1000 }, { cfg: CFG, price: async () => PRICE }), "ref_conflict");
  // No price → no intent.
  await rejects(createIntent(db, { userId: u.id, reason: "test", refId: "x", usdCents: 100 }, { cfg: CFG, price: async () => null }), "no_price");
  // Exact SPOILS + bad input.
  assert.equal((await intentFor(u.id, { spoils: 12_345 })).spoils, "12345");
  await rejects(createIntent(db, { userId: u.id, reason: "test", refId: "y", spoils: 1.5 }, { cfg: CFG }), "bad_request");
  await rejects(createIntent(db, { userId: u.id, reason: "test", refId: "z" }, { cfg: CFG }), "bad_request");
  await rejects(createIntent(db, { userId: u.id, reason: "Bad Reason", refId: "z", spoils: 5 }, { cfg: CFG }), "bad_request");
});

// ------------------------------------------------------------------------------------------ wallet backend

test("wallet: confirm by signature grants once; replays and concurrent confirms do not grant again", async () => {
  const u = await userWithWallet();
  const it = await intentFor(u.id);
  const { rpc, txs } = fakeRpc();
  const s = sig();
  txs.set(s, goodTx(it, u.wallet!));
  const { calls, handlers } = counter();
  const deps = walletDeps(rpc, handlers);

  const [r1, r2] = await Promise.all([
    confirmWalletPayment(db, deps, u.id, it.id, { signature: s }),
    confirmWalletPayment(db, deps, u.id, it.id, { signature: s }),
  ]);
  assert.equal(r1.status, "granted");
  assert.equal(r2.status, "granted", JSON.stringify(r2));
  const r3 = await confirmWalletPayment(db, deps, u.id, it.id, { signature: s });
  assert.equal(r3.status, "granted");
  assert.deepEqual(calls, [it.id]);
  assert.equal(await count(sql`select count(*)::int as n from spoils_payments where intent_id = ${it.id}`), 1);
  const splits = await db.execute<{ kind: string; settlement: string; amount_base: string; wallet: string }>(
    sql`select kind, settlement, amount_base::text, wallet from spoils_pay_splits where intent_id = ${it.id} order by idx`,
  );
  assert.deepEqual(splits.rows.map((r) => [r.kind, r.settlement, r.amount_base, r.wallet]), [
    ["owner", "onchain", "1250000000000", OWNER],
    ["pool", "onchain", "1250000000000", POOL],
  ]);
  assert.deepEqual(await seasonPool(db, "t1"), { seasonId: "t1", onchain: "1250000", owed: "0", moved: "0", total: "1250000" });
});

test("wallet: a transaction not yet on chain stays pending", async () => {
  const u = await userWithWallet();
  const it = await intentFor(u.id);
  const { rpc } = fakeRpc();
  const r = await confirmWalletPayment(db, walletDeps(rpc), u.id, it.id, { signature: sig() });
  assert.equal(r.status, "pending");
  assert.equal(r.intent.status, "pending");
});

test("wallet: verification failures never grant (signer not linked, wrong amount, wrong mint, missing memo, wrong destination)", async () => {
  const u = await userWithWallet();
  const it = await intentFor(u.id);
  const { rpc, txs } = fakeRpc();
  const { calls, handlers } = counter();
  const deps = walletDeps(rpc, handlers);
  const cases: Array<[unknown, string]> = [
    [goodTx(it, addr()), "signer_not_linked"],
    [goodTx(it, u.wallet!, (l) => [{ ...l[0]!, amount: l[0]!.amount - 1n }, l[1]!]), "wrong_amount"],
    [goodTx(it, u.wallet!, (l) => l.map((x) => ({ ...x, mint: addr() }))), "wrong_mint"],
    [goodTx(it, u.wallet!, (l) => l, null), "missing_memo"],
    [goodTx(it, u.wallet!, (l) => [l[0]!, { ...l[1]!, wallet: addr() }]), "wrong_destination"],
  ];
  for (const [tx, code] of cases) {
    const s = sig();
    txs.set(s, tx);
    await rejects(confirmWalletPayment(db, deps, u.id, it.id, { signature: s }), "verify_failed", code);
  }
  assert.deepEqual(calls, []);
  assert.equal(await count(sql`select count(*)::int as n from spoils_payments`), 0);
  assert.deepEqual((await seasonPool(db, "t1")).total, "0");
  // No linked wallet at all.
  const nw = await userWithWallet(null);
  const it2 = await intentFor(nw.id);
  await rejects(confirmWalletPayment(db, deps, nw.id, it2.id, { signature: sig() }), "no_wallet");
  // Someone else's intent is invisible.
  await rejects(confirmWalletPayment(db, deps, nw.id, it.id, { signature: sig() }), "not_found");
});

test("wallet: a signature that paid one intent cannot pay another", async () => {
  const u = await userWithWallet();
  const a = await intentFor(u.id);
  const b = await intentFor(u.id);
  const { rpc, txs } = fakeRpc();
  const deps = walletDeps(rpc, counter().handlers);
  const s = sig();
  txs.set(s, goodTx(a, u.wallet!));
  assert.equal((await confirmWalletPayment(db, deps, u.id, a.id, { signature: s })).status, "granted");
  // On chain the memo names A, so B's check refuses it…
  await rejects(confirmWalletPayment(db, deps, u.id, b.id, { signature: s }), "verify_failed", "wrong_memo");
  // …and even an RPC that lied about it hits the ledger's signature guard.
  txs.set(s, goodTx(b, u.wallet!));
  await rejects(confirmWalletPayment(db, deps, u.id, b.id, { signature: s }), "signature_reused");
  assert.equal((await db.execute<{ status: string }>(sql`select status from spoils_intents where id = ${b.id}`)).rows[0]?.status, "pending");
  // The database itself refuses a second row with the same signature.
  await assert.rejects(
    db.execute(sql`insert into spoils_payments (intent_id, backend, signature, amount_base, duplicate) values (${b.id}, 'wallet', ${s}, 1, true)`),
  );
});

test("wallet: a second valid payment of a paid intent is a duplicate (kept for refund, not granted)", async () => {
  const u = await userWithWallet();
  const it = await intentFor(u.id);
  const { rpc, txs } = fakeRpc();
  const { calls, handlers } = counter();
  const deps = walletDeps(rpc, handlers);
  const s1 = sig();
  const s2 = sig();
  txs.set(s1, goodTx(it, u.wallet!));
  txs.set(s2, goodTx(it, u.wallet!));
  await confirmWalletPayment(db, deps, u.id, it.id, { signature: s1 });
  const r = await confirmWalletPayment(db, deps, u.id, it.id, { signature: s2 });
  assert.equal(r.duplicate, true);
  assert.deepEqual(calls, [it.id]);
  assert.equal(await count(sql`select count(*)::int as n from spoils_payments where duplicate`), 1);
  assert.equal((await seasonPool(db, "t1")).onchain, "1250000");
  const admin = await adminSpoilsPay(db);
  assert.equal(admin.duplicates.length, 1);
  assert.equal(admin.duplicates[0]!.signature, s2);
});

test("wallet: prepare builds the transaction for the linked wallet, relay + confirm grants; tampering is refused", async () => {
  const kp = Keypair.generate();
  const u = await userWithWallet(kp.publicKey.toBase58());
  const it = await intentFor(u.id);
  const { rpc, txs, statuses, sent, setOnSend } = fakeRpc();
  const { calls, handlers } = counter();
  const deps = walletDeps(rpc, handlers);

  const p = await prepareWalletPayment(db, deps, u.id, it.id);
  assert.equal(p.payer, u.wallet);
  assert.equal(p.memo, payMemo(it.id));
  const tx = Transaction.from(Buffer.from(p.tx, "base64"));
  assert.equal(tx.instructions.length, 5);

  // Tampered: another amount in the same shape.
  const bad = Transaction.from(Buffer.from(p.tx, "base64"));
  bad.instructions[1]!.data.writeBigUInt64LE(1n, 1);
  bad.sign(kp);
  await rejects(confirmWalletPayment(db, deps, u.id, it.id, { signedTx: bad.serialize().toString("base64") }), "bad_signature");

  tx.sign(kp);
  const s = bs58.encode(tx.signature!);
  setOnSend(() => {
    statuses.set(s, { err: null, confirmationStatus: "confirmed" });
    txs.set(s, goodTx(it, u.wallet!));
  });
  const r = await confirmWalletPayment(db, deps, u.id, it.id, { signedTx: tx.serialize().toString("base64") });
  assert.equal(r.status, "granted");
  assert.equal(r.signature, s);
  assert.equal(sent.length, 1);
  assert.deepEqual(calls, [it.id]);
  // Paid: no new transaction for it, and the iDos backend cannot pay it again.
  await rejects(prepareWalletPayment(db, deps, u.id, it.id), "not_pending");
  const again = await payIntentWithIdos(db, u.id, { titleId: "T", userId: "U", ticket: "t".repeat(20) }, it.id, { pay: (async () => assert.fail("must not pay")) as unknown as typeof payLegs });
  assert.equal(again.status, "granted");
});

test("wallet: prepare refuses expired prices, missing balance, wallets off; locks out the iDos backend", async () => {
  const u = await userWithWallet();
  const it = await intentFor(u.id);
  await rejects(prepareWalletPayment(db, { ...walletDeps(fakeRpc({ balance: 1n }).rpc) }, u.id, it.id), "insufficient_spoils");
  await rejects(prepareWalletPayment(db, { ...walletDeps(fakeRpc().rpc), cfg: { ...CFG, wallets: null } }, u.id, it.id), "wallet_off");
  await rejects(prepareWalletPayment(db, { ...walletDeps(fakeRpc().rpc), now: () => new Date(NOW.getTime() + 16 * 60_000) }, u.id, it.id), "expired");
  await prepareWalletPayment(db, walletDeps(fakeRpc().rpc), u.id, it.id);
  await rejects(payIntentWithIdos(db, u.id, { titleId: "T", userId: "U", ticket: "t".repeat(20) }, it.id, { now: () => NOW }), "backend_locked");
  // Intent created while the wallets were unset cannot be paid from a wallet.
  const off = await createIntent(db, { userId: u.id, reason: "test", refId: "off", spoils: 1000 }, { cfg: { ...CFG, wallets: null } });
  await rejects(prepareWalletPayment(db, walletDeps(fakeRpc().rpc), u.id, off.id), "wallet_off");
});

test("grant: a failing handler leaves the intent paid with the error; a retry grants it once", async () => {
  const u = await userWithWallet();
  const it = await intentFor(u.id);
  const { rpc, txs } = fakeRpc();
  const s = sig();
  txs.set(s, goodTx(it, u.wallet!));
  const r = await confirmWalletPayment(db, walletDeps(rpc, { test: async () => { throw new Error("guild name taken"); } }), u.id, it.id, { signature: s });
  assert.equal(r.status, "paid");
  assert.equal(r.intent.grantError, "guild name taken");
  // The money is on record even though nothing was delivered.
  assert.equal((await seasonPool(db, "t1")).onchain, "1250000");
  const { calls, handlers } = counter();
  assert.equal(await retryGrants(db, { handlers }), 1);
  assert.equal(await retryGrants(db, { handlers }), 0);
  assert.deepEqual(calls, [it.id]);
  const admin = await adminSpoilsPay(db);
  assert.equal(admin.grantErrors.length, 0);
});

test("P2P split pays the seller on chain; the iDos backend refuses it", async () => {
  const buyer = await userWithWallet();
  const seller = addr();
  const it = await intentFor(buyer.id, { spoils: 20_000, splits: p2pSplits(seller) });
  assert.deepEqual(it.splits.map((s) => [s.kind, s.spoils]), [["recipient", "19000"], ["owner", "500"], ["pool", "500"]]);
  assert.equal(it.splits[0]!.wallet, seller);
  const { rpc, txs } = fakeRpc();
  const s = sig();
  txs.set(s, goodTx(it, buyer.wallet!));
  assert.equal((await confirmWalletPayment(db, walletDeps(rpc, counter().handlers), buyer.id, it.id, { signature: s })).status, "granted");
  assert.equal((await seasonPool(db, "t1")).onchain, "500");
  const it2 = await intentFor(buyer.id, { spoils: 20_000, splits: p2pSplits(seller) });
  await rejects(payIntentWithIdos(db, buyer.id, { titleId: "T", userId: "U", ticket: "t".repeat(20) }, it2.id, {}), "idos_unsupported");
});

// ------------------------------------------------------------------------------------------ iDos backend

const PLAYER = { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) };

function fakePay(outcome: "paid" | "unknown" | "failed" | "refund_owed") {
  const calls: Array<{ orderId: string; legs: unknown }> = [];
  const pay = (async (_p, orderId, legs) => {
    calls.push({ orderId, legs });
    const total = legs.reduce((s, l) => s + l.spoils, 0);
    if (outcome === "paid") return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
    if (outcome === "unknown") return { status: "unknown", paid: 0, legs: {}, message: "iDos did not answer." };
    if (outcome === "failed") return { status: "failed", code: "insufficient_spoils", message: "Not enough SPOILS on your iDos game balance.", paid: 0, legs: {} };
    return { status: "refund_owed", code: "debit_mismatch", message: "iDos did not take the expected amount.", paid: 100_000, legs: { "100k": { debited: 100_000, ok: true } } };
  }) as typeof payLegs;
  return { pay, calls };
}

test("iDos: pays with the store offers, owner part in the developer share, pool part owed", async () => {
  const u = await userWithWallet(null);
  const it = await intentFor(u.id); // 2 500 000 SPOILS → 25 × pay_100k
  const { pay, calls } = fakePay("paid");
  const g = counter();
  const r = await payIntentWithIdos(db, u.id, PLAYER, it.id, { pay, handlers: g.handlers, now: () => NOW });
  assert.equal(r.status, "granted");
  assert.equal(calls[0]!.orderId, it.id);
  assert.deepEqual(calls[0]!.legs, [{ offerId: "pay_100k", count: 25, spoils: 2_500_000, key: "100k" }]);
  const splits = await db.execute<{ kind: string; settlement: string; wallet: string | null }>(
    sql`select kind, settlement, wallet from spoils_pay_splits where intent_id = ${it.id} order by idx`,
  );
  assert.deepEqual(splits.rows.map((r) => [r.kind, r.settlement, r.wallet]), [["owner", "idos_dev_share", null], ["pool", "owed_to_pool", null]]);
  assert.deepEqual(await seasonPool(db, "t1"), { seasonId: "t1", onchain: "0", owed: "1250000", moved: "0", total: "1250000" });
  // Replay: no second payment, no second grant.
  const r2 = await payIntentWithIdos(db, u.id, PLAYER, it.id, { pay, handlers: g.handlers });
  assert.equal(r2.status, "granted", JSON.stringify(r2));
  assert.equal(calls.length, 1);
  assert.deepEqual(g.calls, [it.id]);
  // The wallet backend cannot pay it any more.
  await rejects(confirmWalletPayment(db, walletDeps(fakeRpc().rpc), u.id, it.id, { signature: sig() }), "backend_locked");
});

test("iDos: no answer stays pending; a refusal frees the backend; a partial debit is refund_owed", async () => {
  const u = await userWithWallet();
  const a = await intentFor(u.id);
  const unknown = await payIntentWithIdos(db, u.id, PLAYER, a.id, { pay: fakePay("unknown").pay, now: () => NOW });
  assert.equal(unknown.status, "pending");

  const b = await intentFor(u.id);
  await rejects(payIntentWithIdos(db, u.id, PLAYER, b.id, { pay: fakePay("failed").pay, now: () => NOW }), "idos_failed", "insufficient_spoils");
  // Nothing was taken: the wallet may pay it now.
  await prepareWalletPayment(db, walletDeps(fakeRpc().rpc), u.id, b.id);

  const c = await intentFor(u.id);
  const ro = await payIntentWithIdos(db, u.id, PLAYER, c.id, { pay: fakePay("refund_owed").pay, now: () => NOW });
  assert.equal(ro.status, "refund_owed");
  assert.equal((await adminSpoilsPay(db)).refundsOwed.length, 1);
  assert.equal((await seasonPool(db, "t1")).total, "0");

  // An exact price that is not a multiple of 1 000 cannot be paid with the offers.
  const d = await intentFor(u.id, { spoils: 1_500 });
  await rejects(payIntentWithIdos(db, u.id, PLAYER, d.id, { pay: fakePay("paid").pay }), "idos_unpayable");
});

test("season pool sums both backends; admin view lists intents and balances", async () => {
  const w = await userWithWallet();
  const i1 = await intentFor(w.id, { spoils: 4_000 });
  const { rpc, txs } = fakeRpc();
  const s = sig();
  txs.set(s, goodTx(i1, w.wallet!));
  await confirmWalletPayment(db, walletDeps(rpc, counter().handlers), w.id, i1.id, { signature: s });
  const i2 = await intentFor(w.id, { spoils: 10_000 });
  await payIntentWithIdos(db, w.id, PLAYER, i2.id, { pay: fakePay("paid").pay, handlers: counter().handlers, now: () => NOW });
  assert.deepEqual(await seasonPool(db, "t1"), { seasonId: "t1", onchain: "2000", owed: "5000", moved: "0", total: "7000" });
  const admin = await adminSpoilsPay(db);
  assert.deepEqual(admin.pools, [{ seasonId: "t1", onchain: "2000", owed: "5000", moved: "0", owedNotMoved: "5000", total: "7000" }]);
  assert.equal(admin.recent.length, 2);
  assert.equal(admin.recent.find((r) => r.id === i1.id)?.signature, s);
  assert.deepEqual(
    admin.byReason.map((r) => [r.backend, r.status, r.spoils]).sort(),
    [["idos", "granted", "10000"], ["wallet", "granted", "4000"]],
  );
});

// ------------------------------------------------------------------------------- price guard (loot v2)

/** One sample a minute at `usd`, from `fromMin` to `toMin` minutes before NOW. */
const steady = (usd: number, fromMin: number, toMin: number) =>
  Array.from({ length: toMin - fromMin }, (_, i) => ({ at: NOW.getTime() - (fromMin + i) * 60_000, usd }));

test("price guard (pure): min(spot, TWAP 30 min, TWAP 6 h); a jump over JUMP_MAX or too few samples pause", () => {
  const t = NOW.getTime();
  const base = steady(1, 0, 360);
  assert.deepEqual(guardedPrice(base, 1, t), { ok: true, usd: 1, twap30: 1, twap6h: 1 });
  // A pumped spot (×2, ×4): no intent at all, so nobody pays fewer SPOILS for a USD price.
  for (const k of [2, 4]) assert.deepEqual(guardedPrice(base, k, t), { ok: false, reason: "jump" });
  // A pump inside the band converts at the TWAP, never at the higher spot.
  const small = guardedPrice(base, 1 + PRICE_GUARD.JUMP_MAX * 0.9, t);
  assert.ok(small.ok && small.usd === 1);
  // A pump that held 30 minutes (the short TWAP caught up): the 6 h TWAP keeps the price down.
  const held = guardedPrice([...steady(2, 0, 30), ...steady(1, 30, 360)], 2, t);
  assert.ok(held.ok);
  assert.equal(held.ok && held.usd, (30 * 2 + 330) / 360);
  // Too few samples in the last 30 minutes; future, zero and broken samples do not count.
  assert.deepEqual(guardedPrice(steady(1, 0, PRICE_GUARD.MIN_SAMPLES - 1), 1, t), { ok: false, reason: "too_few_samples" });
  const junk = [...steady(1, 0, PRICE_GUARD.MIN_SAMPLES - 1), { at: t + 60_000, usd: 1 }, { at: t - 1000, usd: 0 }, { at: t - 2000, usd: Number.NaN }];
  assert.deepEqual(guardedPrice(junk, 1, t), { ok: false, reason: "too_few_samples" });
  assert.deepEqual(guardedPrice(base, Number.NaN, t), { ok: false, reason: "too_few_samples" });
  assert.equal(priceGuardEnabled({}), true);
  assert.equal(priceGuardEnabled({ SPOILS_PRICE_GUARD: " 0 " }), false);
});

test("price guard in createIntent: samples from spoils_price_samples; a pumped spot never lowers the SPOILS asked; jump or no samples → no_price; TTL 5 min", async () => {
  const u = await userWithWallet();
  const mk = (refId: string, spot: number) =>
    createIntent(db, { userId: u.id, reason: "test", refId, usdCents: 1000 }, { cfg: CFG, price: async () => ({ usd: spot, at: NOW.getTime() }), now: () => NOW });
  await rejects(mk("g0", PRICE.usd), "no_price");
  await assert.rejects(mk("g0b", PRICE.usd), (e: unknown) => e instanceof PayError && e.message === SHOP_GUARD.INTENT_PAUSED_LABEL);
  await db.insert(spoilsPriceSamples).values(steady(PRICE.usd, 0, 360).map((x) => ({ at: new Date(x.at), usdPerSpoils: x.usd, source: "test" })));
  const a = await mk("g1", PRICE.usd);
  assert.equal(a.spoils, "2500000", "$10 at $0.000004");
  assert.equal(a.expiresAt - NOW.getTime(), PRICE_GUARD.TTL_MS);
  const pumped = await mk("g2", PRICE.usd * 1.1);
  assert.equal(pumped.spoils, "2500000", "a +10 % spot converts at the TWAP");
  for (const k of [2, 4]) await rejects(mk(`gx${k}`, PRICE.usd * k), "no_price");
  const dumped = await mk("g3", PRICE.usd * 0.9);
  assert.equal(dumped.spoils, String(usdCentsToSpoils(1000, PRICE.usd * 0.9)), "a lower spot is the price");
  // A P2P price in whole SPOILS needs no price at all.
  const p2p = await createIntent(db, { userId: u.id, reason: "test", refId: "g4", spoils: 1000 }, { cfg: CFG, now: () => NOW });
  assert.equal(p2p.spoils, "1000");
});

test("price guard (pure): a price-jump hour is the hour after a sample that sat over JUMP_MAX off its own TWAP 30 min; the quote is the price an intent converts at", () => {
  const t = NOW.getTime();
  const steadyAll = steady(1, 0, 360);
  assert.equal(inJumpHour(steadyAll, t), false);
  const jumped = steadyAll.map((x) => (x.at === t - 40 * 60_000 ? { ...x, usd: 2 } : x));
  assert.equal(inJumpHour(jumped, t), true, "a ×2 sample 40 minutes ago");
  assert.equal(inJumpHour(jumped, t + 21 * 60_000), false, "an hour after it");
  const small = steadyAll.map((x) => (x.at === t - 40 * 60_000 ? { ...x, usd: 1 + PRICE_GUARD.JUMP_MAX * 0.9 } : x));
  assert.equal(inJumpHour(small, t), false, "inside the band is no jump");
  // The early samples of a fresh history (fewer than MIN_SAMPLES in their window) never count as a jump.
  assert.equal(inJumpHour([...steady(1, 0, 5), { at: t - 5 * 60_000, usd: 3 }], t), false);
  // Quote: the guarded price, the pause, no price, the guard off.
  assert.deepEqual(quoteGuarded(steadyAll, 1.1, t), { usd: 1, moving: false });
  assert.deepEqual(quoteGuarded(steadyAll, 0.9, t), { usd: 0.9, moving: false });
  assert.deepEqual(quoteGuarded(steadyAll, 2, t), { usd: null, moving: true });
  assert.deepEqual(quoteGuarded([], 1, t), { usd: null, moving: true }, "no samples: paused like createIntent");
  assert.deepEqual(quoteGuarded(steadyAll, null, t), { usd: null, moving: false });
  assert.deepEqual(quoteGuarded(null, 2, t), { usd: 2, moving: false }, "guard off: the spot");
});

test("price guard in createIntent: in a price-jump hour the open USD intents are capped by intent_jump_cap_cents (0 = no cap)", async () => {
  const u = await userWithWallet();
  const v = await userWithWallet();
  const mk = (userId: string, refId: string, usdCents: number) =>
    createIntent(db, { userId, reason: "test", refId, usdCents }, { cfg: CFG, price: async () => PRICE, now: () => NOW });
  // Six steady hours with one ×2 sample 40 minutes ago: the spot is back (the guard lets intents through), but it is
  // a price-jump hour.
  const samples = steady(PRICE.usd, 0, 360).map((x) => (x.at === NOW.getTime() - 40 * 60_000 ? { ...x, usd: x.usd * 2 } : x));
  assert.ok(inJumpHour(samples, NOW.getTime()));
  await db.insert(spoilsPriceSamples).values(samples.map((x) => ({ at: new Date(x.at), usdPerSpoils: x.usd, source: "test" })));
  try {
    await mk(u.id, "j0", 1000);
    await mk(v.id, "j0v", 5000);
    assert.ok((await mk(u.id, "j0x", 1000)).spoils, "no cap set (0): as before");
    await db.execute(sql`update spoils_intents set status = 'cancelled' where ref_id in ('j0v', 'j0x')`);
    await setParam(db, PARAM.INTENT_JUMP_CAP_CENTS, 2500);
    await mk(v.id, "j1", 1000); // open 2 000 ≤ 2 500
    await rejects(mk(u.id, "j2", 1000), "no_price"); // 3 000 > 2 500
    await assert.rejects(mk(u.id, "j2b", 1000), (e: unknown) => e instanceof PayError && e.message === SHOP_GUARD.INTENT_PAUSED_LABEL);
    assert.equal((await mk(u.id, "j0", 1000)).spoils, "2500000", "an existing intent comes back whatever the cap");
    await mk(u.id, "j3", 500); // exactly the cap
    // An expired intent is not open any more; P2P intents (whole SPOILS) are never capped.
    await db.execute(sql`update spoils_intents set expires_at = ${new Date(NOW.getTime() - 1)} where ref_id = 'j1'`);
    await mk(v.id, "j4", 1000);
    await rejects(mk(v.id, "j5", 1), "no_price");
    assert.equal((await createIntent(db, { userId: u.id, reason: "test", refId: "j6", spoils: 1000 }, { cfg: CFG, now: () => NOW })).spoils, "1000");
  } finally {
    await setParam(db, PARAM.INTENT_JUMP_CAP_CENTS, 0);
  }
});

test("spoils-price cron: one sample a run with its source (DBC pool, Jupiter fallback), nothing without a price, samples older than a day pruned", async () => {
  await db.insert(spoilsPriceSamples).values({ at: new Date(NOW.getTime() - 25 * 3_600_000), usdPerSpoils: 1, source: "test" });
  assert.deepEqual(await samplePrice(db, { fetchUsd: async () => PRICE.usd, now: () => NOW }), { at: NOW.getTime(), usd: PRICE.usd, source: "jupiter" });
  assert.equal(await samplePrice(db, { fetchUsd: async () => null, now: () => NOW }), null);
  assert.equal(await samplePrice(db, { fetchUsd: async () => -1, now: () => NOW }), null);
  // The default reading: the DBC pool's price with its source; nothing when no source has a price.
  const later = new Date(NOW.getTime() + 60_000);
  assert.deepEqual(await samplePrice(db, { read: async () => ({ usd: PRICE.usd * 0.97, source: "dbc" }), now: () => later }), {
    at: later.getTime(),
    usd: PRICE.usd * 0.97,
    source: "dbc",
  });
  assert.equal(await samplePrice(db, { read: async () => null, now: () => later }), null);
  const rows = await db.select().from(spoilsPriceSamples).orderBy(spoilsPriceSamples.at);
  assert.deepEqual(rows.map((r) => [r.usdPerSpoils, r.source]), [[PRICE.usd, "jupiter"], [PRICE.usd * 0.97, "dbc"]]);
});
