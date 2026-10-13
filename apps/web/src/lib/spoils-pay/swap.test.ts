/**
 * Buy SPOILS (SOL → SPOILS via Jupiter): quote parsing against a real lite-api quote (fixtures/
 * jupiter-quote.json, 0.01 SOL, 13.10), the swap request body, and the relay guard (only a
 * transaction the server built for this player and this wallet, signed, within 2 minutes).
 * No network, nothing is swapped or sent.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/spoils-pay/swap.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { SWAP, buildSwapTx, checkSignedSwap, fetchSwapQuote, parseQuote, swapRequestBody, swapToken, validLamports } from "./swap";

const MINT = "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";
const QUOTE = JSON.parse(readFileSync(new URL("./fixtures/jupiter-quote.json", import.meta.url), "utf8")) as Record<string, unknown>;
const SECRET = "test-secret-test-secret-test-secret";

function v0(payer: Keypair): VersionedTransaction {
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi",
    instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
  }).compileToV0Message();
  return new VersionedTransaction(msg);
}
const b64 = (tx: VersionedTransaction) => Buffer.from(tx.serialize()).toString("base64");

test("a real Jupiter quote parses; a quote for something else is refused", () => {
  const q = parseQuote(QUOTE, 10_000_000, MINT)!;
  assert.ok(q);
  assert.equal(q.outAmount, "285132017384");
  assert.equal(q.minOut, "276578056863");
  assert.equal(q.slippageBps, 300);
  assert.deepEqual(q.route, ["Dynamic Bonding Curve"]);
  assert.ok(q.priceImpactPct > 0 && q.priceImpactPct < 5);
  assert.equal(parseQuote(QUOTE, 20_000_000, MINT), null); // another amount
  assert.equal(parseQuote(QUOTE, 10_000_000, Keypair.generate().publicKey.toBase58()), null); // another token
  assert.equal(parseQuote({ ...QUOTE, inputMint: MINT }, 10_000_000, MINT), null);
  assert.equal(parseQuote({ ...QUOTE, swapMode: "ExactOut" }, 10_000_000, MINT), null);
  assert.equal(parseQuote(null, 10_000_000, MINT), null);
});

test("quote fetch: the URL asks SOL → SPOILS ExactIn; failures answer null", async () => {
  let url = "";
  const q = await fetchSwapQuote(10_000_000, MINT, {
    fetchImpl: (async (u: string) => {
      url = u;
      return new Response(JSON.stringify(QUOTE), { status: 200 });
    }) as unknown as typeof fetch,
  });
  assert.ok(q);
  assert.match(url, /inputMint=So11111111111111111111111111111111111111112/);
  assert.match(url, new RegExp(`outputMint=${MINT}`));
  assert.match(url, /amount=10000000&slippageBps=300&swapMode=ExactIn/);
  assert.equal(await fetchSwapQuote(10_000_000, MINT, { fetchImpl: (async () => new Response("no", { status: 500 })) as unknown as typeof fetch }), null);
  assert.equal(validLamports(SWAP.MIN_LAMPORTS - 1), false);
  assert.equal(validLamports(10_000_000), true);
  assert.equal(validLamports(SWAP.MAX_LAMPORTS + 1), false);
});

test("swap build: the player's wallet is the user key; a transaction paid by someone else is refused", async () => {
  const kp = Keypair.generate();
  const q = parseQuote(QUOTE, 10_000_000, MINT)!;
  assert.deepEqual(swapRequestBody(q, kp.publicKey.toBase58()).userPublicKey, kp.publicKey.toBase58());
  assert.equal(swapRequestBody(q, "x").wrapAndUnwrapSol, true);
  const reply = (tx: VersionedTransaction) =>
    (async () => new Response(JSON.stringify({ swapTransaction: b64(tx), lastValidBlockHeight: 5 }), { status: 200 })) as unknown as typeof fetch;
  const mine = v0(kp);
  assert.deepEqual(await buildSwapTx(q, kp.publicKey.toBase58(), { fetchImpl: reply(mine) }), { tx: b64(mine), lastValidBlockHeight: 5 });
  assert.equal(await buildSwapTx(q, kp.publicKey.toBase58(), { fetchImpl: reply(v0(Keypair.generate())) }), null);
});

test("relay guard: only our own, signed, fresh transaction for the linked wallet", () => {
  const kp = Keypair.generate();
  const wallet = kp.publicKey.toBase58();
  const now = 1_800_000_000_000;
  const tx = v0(kp);
  const token = swapToken(SECRET, "user-1", b64(tx), now);
  // Unsigned → refused.
  assert.deepEqual(checkSignedSwap(SECRET, "user-1", wallet, b64(tx), token, now), { ok: false, reason: "not_signed" });
  tx.sign([kp]);
  const ok = checkSignedSwap(SECRET, "user-1", wallet, b64(tx), token, now + 1_000);
  assert.equal(ok.ok, true);
  // Another player, another secret, an expired token, a forged token, another transaction.
  assert.deepEqual(checkSignedSwap(SECRET, "user-2", wallet, b64(tx), token, now), { ok: false, reason: "bad_token" });
  assert.deepEqual(checkSignedSwap("other-secret-other-secret-other-secret", "user-1", wallet, b64(tx), token, now), { ok: false, reason: "bad_token" });
  assert.deepEqual(checkSignedSwap(SECRET, "user-1", wallet, b64(tx), token, now + SWAP.TOKEN_TTL_MS + 1), { ok: false, reason: "expired" });
  assert.deepEqual(checkSignedSwap(SECRET, "user-1", wallet, b64(tx), `${now + 99_999}.${token.split(".")[1]}`, now), { ok: false, reason: "bad_token" });
  const other = v0(kp);
  other.sign([kp]);
  assert.deepEqual(checkSignedSwap(SECRET, "user-1", wallet, b64(other), token, now), { ok: false, reason: "bad_token" });
  // The token is right but the account's linked wallet changed meanwhile.
  assert.deepEqual(checkSignedSwap(SECRET, "user-1", Keypair.generate().publicKey.toBase58(), b64(tx), token, now), { ok: false, reason: "wrong_payer" });
  assert.deepEqual(checkSignedSwap(SECRET, "user-1", wallet, "garbage", token, now), { ok: false, reason: "bad_tx" });
});
