/**
 * Pure rules of the SPOILS payment rails: USD → SPOILS conversion (the iDos shop's rounding), split
 * math (50/50, P2P seller + fee, remainders), split validation, the payment transaction layout.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/spoils-pay/rules.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { spoilsForCents } from "../idos/shop-rules";
import { currentSeasonId, payRpcUrl, payWallets } from "./config";
import {
  DEFAULT_SPLITS,
  formatBase,
  p2pSplits,
  payMemo,
  splitAmounts,
  spoilsToBase,
  usdCentsToSpoils,
  validateSplits,
} from "./rules";
import { ataAddress, buildPaymentTx } from "./tx";

const MINT = "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";

test("USD → SPOILS rounds up to whole 1 000s, like the iDos shop", () => {
  assert.equal(usdCentsToSpoils(100, 0.000004), 250_000); // exact multiple stays (float epsilon)
  assert.equal(usdCentsToSpoils(1000, 0.0000036), 2_778_000); // $10 guild: 2 777 777.8 → 2 778 000
  assert.equal(usdCentsToSpoils(500, 0.0000037295453979), 1_341_000); // $5 pass at the 13.10 price
  assert.equal(usdCentsToSpoils(1, 1), 1_000); // never below one step
  // Same answer as the iDos shop inside its range (both backends charge the same).
  for (const [c, p] of [[5, 0.0000036], [40, 0.0000041], [100, 0.0000029]] as const) {
    assert.equal(usdCentsToSpoils(c, p), spoilsForCents(c, p));
  }
});

test("USD → SPOILS refuses missing or absurd prices", () => {
  assert.equal(usdCentsToSpoils(100, 0), null);
  assert.equal(usdCentsToSpoils(100, Number.NaN), null);
  assert.equal(usdCentsToSpoils(0, 0.000004), null);
  assert.equal(usdCentsToSpoils(100_000, 1e-12), null); // more than the whole supply
});

test("default split (pivot 21.10): 100 % to the owner wallet, no season pool", () => {
  assert.deepEqual(DEFAULT_SPLITS, [{ to: "owner", bps: 10_000 }]);
  const total = spoilsToBase(2_778_000);
  assert.deepEqual(splitAmounts(total, DEFAULT_SPLITS), [total]);
  assert.deepEqual(splitAmounts(1_000_001n, DEFAULT_SPLITS), [1_000_001n]);
});

test("P2P split: seller gets price − 5 %, the whole fee goes to the owner", () => {
  const seller = Keypair.generate().publicKey.toBase58();
  const specs = p2pSplits(seller);
  assert.deepEqual(specs.map((s) => s.bps), [9_500, 500]);
  assert.deepEqual(specs.map((s) => (typeof s.to === "string" ? s.to : "seller")), ["seller", "owner"]);
  const total = spoilsToBase(12_345);
  const amounts = splitAmounts(total, specs);
  assert.deepEqual(amounts, [11_727_750_000n, 617_250_000n]);
  assert.equal(amounts.reduce((a, b) => a + b, 0n), total);
  assert.deepEqual(p2pSplits(seller, 501).map((s) => s.bps), [9_499, 501]);
});

test("split validation", () => {
  const w = Keypair.generate().publicKey.toBase58();
  assert.equal(validateSplits(DEFAULT_SPLITS), null);
  assert.match(validateSplits([{ to: "owner", bps: 6_000 }, { to: { wallet: w }, bps: 5_000 }])!, /sum/);
  assert.match(validateSplits([{ to: "owner", bps: 10_000 }, { to: { wallet: w }, bps: 0 }])!, /bps/);
  // The season pool split is gone (21.10): a "pool" target is refused.
  assert.match(validateSplits([{ to: "pool" as never, bps: 10_000 }])!, /unknown/);
  assert.match(validateSplits([{ to: "owner", bps: 5_000 }, { to: "owner", bps: 5_000 }])!, /twice/);
  assert.match(validateSplits([{ to: { wallet: "nope" }, bps: 10_000 }])!, /address/);
  assert.equal(validateSplits([{ to: { wallet: w }, bps: 10_000 }]), null);
  assert.equal(validateSplits([]), "no splits");
  assert.throws(() => splitAmounts(1n, p2pSplits(w)), /too small/);
});

test("amount formatting and memo", () => {
  assert.equal(formatBase(1_389_000_000_000n), "1389000");
  assert.equal(formatBase(308_625_000n), "308.625");
  assert.equal(formatBase("1"), "0.000001");
  assert.equal(payMemo("abc"), "spoils:pay:abc");
});

test("config: the wallet backend needs the owner wallet only (no pool wallet since 21.10); RPC and season fall back", () => {
  const a = Keypair.generate().publicKey.toBase58();
  const b = Keypair.generate().publicKey.toBase58();
  assert.deepEqual(payWallets({ SPOILS_OWNER_WALLET: a }), { owner: a });
  assert.deepEqual(payWallets({ SPOILS_OWNER_WALLET: a, SPOILS_SEASON_POOL_WALLET: b }), { owner: a });
  assert.equal(payWallets({ SPOILS_SEASON_POOL_WALLET: b }), null);
  assert.equal(payWallets({ SPOILS_OWNER_WALLET: "nope" }), null);
  assert.equal(payRpcUrl({}), "https://api.mainnet-beta.solana.com");
  assert.equal(payRpcUrl({ SEEKER_RPC_URL: "https://s" }), "https://s");
  assert.equal(payRpcUrl({ SOLANA_MAINNET_RPC_URL: "https://m", SEEKER_RPC_URL: "https://s" }), "https://m");
  assert.equal(currentSeasonId({}), "s1");
  assert.equal(currentSeasonId({ SPOILS_SEASON_ID: "s2" }), "s2");
  assert.equal(currentSeasonId({ SPOILS_SEASON_ID: "bad id!" }), "s1");
});

test("payment transaction: create-idempotent + TransferChecked per split, then the memo", () => {
  const payer = Keypair.generate().publicKey.toBase58();
  const owner = Keypair.generate().publicKey.toBase58();
  const pool = Keypair.generate().publicKey.toBase58();
  const tx = buildPaymentTx({
    payer,
    mint: MINT,
    decimals: 6,
    legs: [
      { wallet: owner, amount: 1_389_000_000_000n },
      { wallet: pool, amount: 1_389_000_000_000n },
    ],
    memo: payMemo("i1"),
    blockhash: "11111111111111111111111111111111",
    lastValidBlockHeight: 100,
  });
  assert.equal(tx.feePayer?.toBase58(), payer);
  const ixs = tx.instructions;
  assert.equal(ixs.length, 5);
  assert.equal(ixs[0]!.programId.toBase58(), "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  assert.deepEqual([...ixs[0]!.data], [1]);
  assert.equal(ixs[0]!.keys[1]!.pubkey.toBase58(), ataAddress(owner, MINT).toBase58());
  const t = ixs[1]!;
  assert.equal(t.programId.toBase58(), "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  assert.equal(t.data[0], 12);
  assert.equal(t.data.readBigUInt64LE(1), 1_389_000_000_000n);
  assert.equal(t.data[9], 6);
  assert.equal(t.keys[0]!.pubkey.toBase58(), ataAddress(payer, MINT).toBase58());
  assert.equal(t.keys[1]!.pubkey.toBase58(), MINT);
  assert.equal(t.keys[2]!.pubkey.toBase58(), ataAddress(owner, MINT).toBase58());
  assert.ok(t.keys[3]!.pubkey.equals(new PublicKey(payer)) && t.keys[3]!.isSigner);
  assert.equal(ixs[3]!.keys[2]!.pubkey.toBase58(), ataAddress(pool, MINT).toBase58());
  assert.equal(ixs[4]!.programId.toBase58(), "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  assert.equal(ixs[4]!.data.toString("utf8"), "spoils:pay:i1");
  // Serializes unsigned (what the wallet receives) well under the 1232-byte limit.
  assert.ok(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length < 900);
});

test("ATA derivation matches mainnet (the 13.10 transfer to the incinerator's SPOILS account)", () => {
  assert.equal(ataAddress("1nc1nerator11111111111111111111111111111111", MINT).toBase58(), "Pnhz8kBdWcgiUHRE5jjaYQge3dTMuv8pJu742NXfqUy");
});
