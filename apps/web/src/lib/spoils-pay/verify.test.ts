/**
 * On-chain verification of wallet payments against fixture transactions (test-fixtures.ts) and one
 * real mainnet SPOILS transfer (fixtures/mainnet-swap-tx.json): the good payment, then every failure —
 * failed tx, not signed by the linked wallet, missing / foreign memo, wrong mint, wrong decimals,
 * wrong amount, wrong destination, missing split, balance delta mismatch.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/spoils-pay/verify.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { payMemo } from "./rules";
import { paymentTxFixture, type FixtureLeg } from "./test-fixtures";
import { ataAddress } from "./tx";
import { verifyPaymentTx, type ExpectedPayment } from "./verify";

const MINT = "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";
const addr = () => Keypair.generate().publicKey.toBase58();
const payer = addr();
const owner = addr();
const pool = addr();
const INTENT = "6f0c3c1e-1b0a-4d4e-9a1b-3c6c5f1d2e3f";
const AMOUNT = 1_389_000_000_000n;

const exp: ExpectedPayment = {
  intentId: INTENT,
  memo: payMemo(INTENT),
  payer,
  mint: MINT,
  decimals: 6,
  legs: [
    { wallet: owner, amount: AMOUNT },
    { wallet: pool, amount: AMOUNT },
  ],
};

const goodLegs = (): FixtureLeg[] => [
  { wallet: owner, amount: AMOUNT },
  { wallet: pool, amount: AMOUNT },
];

function check(legs: FixtureLeg[], o: { memo?: string | null; signers?: string[]; err?: unknown } = {}) {
  return verifyPaymentTx(paymentTxFixture({ payer, mint: MINT, legs, memo: o.memo === undefined ? payMemo(INTENT) : o.memo, signers: o.signers, err: o.err }), exp);
}

function code(r: ReturnType<typeof verifyPaymentTx>) {
  return r.ok ? "ok" : r.code;
}

test("a correct payment verifies", () => {
  const r = check(goodLegs());
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.slot, 456_000_000);
});

test("not on chain yet / failed on chain", () => {
  assert.equal(code(verifyPaymentTx(null, exp)), "not_found");
  assert.equal(code(check(goodLegs(), { err: { InstructionError: [1, { Custom: 1 }] } })), "tx_failed");
});

test("signer is not the linked wallet", () => {
  const other = addr();
  // Someone else signed and moved their own tokens with our memo.
  const legs = goodLegs().map((l) => ({ ...l, authority: other }));
  assert.equal(code(verifyPaymentTx(paymentTxFixture({ payer: other, mint: MINT, legs, memo: payMemo(INTENT) }), exp)), "signer_not_linked");
  // The linked wallet co-signed but another wallet's tokens moved (authority ≠ linked wallet).
  assert.equal(code(check(legs, { signers: [payer, other] })), "signer_not_linked");
});

test("missing or foreign memo", () => {
  assert.equal(code(check(goodLegs(), { memo: null })), "missing_memo");
  assert.equal(code(check(goodLegs(), { memo: "hello" })), "missing_memo");
  assert.equal(code(check(goodLegs(), { memo: payMemo("11111111-2222-3333-4444-555555555555") })), "wrong_memo");
});

test("wrong mint (a look-alike token) or wrong decimals", () => {
  const fake = addr();
  assert.equal(code(check(goodLegs().map((l) => ({ ...l, mint: fake })))), "wrong_mint");
  // Right destination account, wrong mint field (forged parse) — still refused.
  assert.equal(code(check([{ wallet: owner, amount: AMOUNT, mint: fake, destination: ataAddress(owner, MINT).toBase58() }, { wallet: pool, amount: AMOUNT }])), "wrong_mint");
  assert.equal(code(check(goodLegs().map((l) => ({ ...l, decimals: 9 })))), "wrong_mint");
});

test("wrong amount", () => {
  assert.equal(code(check([{ wallet: owner, amount: AMOUNT - 1n }, { wallet: pool, amount: AMOUNT }])), "wrong_amount");
  assert.equal(code(check([{ wallet: owner, amount: AMOUNT }, { wallet: pool, amount: AMOUNT * 2n }])), "wrong_amount");
  // The instruction says the right amount but the receiver's balance did not grow by it.
  assert.equal(code(check([{ wallet: owner, amount: AMOUNT, delta: 1n }, { wallet: pool, amount: AMOUNT }])), "wrong_amount");
  // Owner got the whole price, pool nothing.
  assert.equal(code(check([{ wallet: owner, amount: AMOUNT * 2n }])), "wrong_amount");
});

test("wrong destination / missing split", () => {
  const thief = addr();
  assert.equal(code(check([{ wallet: owner, amount: AMOUNT }, { wallet: thief, amount: AMOUNT }])), "wrong_destination");
  // Right owner wallet, but sent to a token account that is not its associated account.
  assert.equal(code(check([{ wallet: owner, amount: AMOUNT, destination: addr() }, { wallet: pool, amount: AMOUNT }])), "wrong_destination");
  assert.equal(code(check([{ wallet: owner, amount: AMOUNT }])), "missing_transfer");
});

test("a real mainnet SPOILS transfer (swap + burn, 13.10) is not a payment", () => {
  const real = JSON.parse(readFileSync(new URL("./fixtures/mainnet-swap-tx.json", import.meta.url), "utf8")) as unknown;
  // As its own signer: no memo of ours.
  assert.equal(code(verifyPaymentTx(real, { ...exp, payer: "Bpa6xiU3kMSDgjDX6ponUnduos8bAQ38PKHgcK4tzGuD" })), "missing_memo");
  // As any linked wallet: not signed by it.
  assert.equal(code(verifyPaymentTx(real, exp)), "signer_not_linked");
});
