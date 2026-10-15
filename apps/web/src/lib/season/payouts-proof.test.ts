/**
 * The payout proof and the batch builders at full scale (WP-16, GS §7.5), pure — no database:
 *   - checkBatchTx on REAL devnet transactions (fixtures/devnet-payout-txs.json, written by the dry run
 *     scripts/season-payout-devnet.ts --fixtures): the batch's own transaction is accepted; an amount, a memo, an owner,
 *     a collection, a pool off by anything, an unrelated confirmed transaction, an error or an unknown signature are not;
 *   - the test chain (payout-test-chain.ts landedTx) renders a built transaction in the same shape, so the DB tests'
 *     fake cluster reads like the real one;
 *   - the mint batch for the largest prize list the rules allow: 3 places × (24 seats + 3 kicked members with the
 *     right, M-1 / M-5) — every transaction ≤ 1 232 bytes, every asset signed once, each transaction's proof accepted.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/season/payouts-proof.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, Transaction } from "@solana/web3.js";
import { CORE_PROGRAM_ID } from "../prizes/nft";
import { TX_MAX_BYTES, checkBatchTx, nftTxs, spoilsTxs, type BatchTxRows, type NftTier } from "./payout";
import { landedTx } from "./payout-test-chain";

interface Fixture {
  season: string;
  chain: { pool: string; mint: string; decimals: number; collection: string };
  unrelated: { signature: string; raw: unknown };
  txs: Array<{ name: string; signature: string; raw: Record<string, unknown>; rows: Omit<BatchTxRows, "rows"> & { rows: Array<BatchTxRows["rows"][number] & { amount: string }> } }>;
}

const fx = JSON.parse(readFileSync(new URL("./fixtures/devnet-payout-txs.json", import.meta.url), "utf8")) as Fixture;
const season = { pointsId: fx.season };
const rowsOf = (t: Fixture["txs"][number]): BatchTxRows => ({ ...t.rows, rows: t.rows.rows.map((r) => ({ ...r, amount: BigInt(r.amount) })) });
const spoils = fx.txs.find((t) => t.rows.kind === "spoils")!;
const nft = fx.txs.find((t) => t.rows.kind === "nft")!;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test("devnet: the batch's own SPOILS transaction is the proof; anything off is not", () => {
  const rows = rowsOf(spoils);
  assert.equal(rows.rows.length, 3);
  assert.equal(checkBatchTx(spoils.raw, season, rows, fx.chain), "confirmed");
  // A row of it alone is proven too (Vlad may report part of a transaction).
  assert.equal(checkBatchTx(spoils.raw, season, { ...rows, rows: rows.rows.slice(1, 2) }, fx.chain), "confirmed");
  const off = (f: (r: BatchTxRows["rows"][number]) => BatchTxRows["rows"][number]) => ({ ...rows, rows: rows.rows.map((r, i) => (i === 0 ? f(r) : r)) });
  assert.equal(checkBatchTx(spoils.raw, season, off((r) => ({ ...r, amount: r.amount - 1n })), fx.chain), "mismatch", "an amount");
  assert.equal(checkBatchTx(spoils.raw, season, off((r) => ({ ...r, dest: `sol:${Keypair.generate().publicKey.toBase58()}` })), fx.chain), "mismatch", "a wallet");
  assert.equal(checkBatchTx(spoils.raw, season, off((r) => ({ ...r, dest: "idos:someone" })), fx.chain), "mismatch", "not a Solana destination");
  assert.equal(checkBatchTx(spoils.raw, season, { ...rows, batchTx: rows.batchTx + 1 }, fx.chain), "mismatch", "another transaction's memo");
  assert.equal(checkBatchTx(spoils.raw, season, { ...rows, batchId: "other" }, fx.chain), "mismatch", "another batch");
  assert.equal(checkBatchTx(spoils.raw, { pointsId: "s9" }, rows, fx.chain), "mismatch", "another season");
  assert.equal(checkBatchTx(spoils.raw, season, rows, { ...fx.chain, pool: Keypair.generate().publicKey.toBase58() }), "mismatch", "not the pool wallet");
  assert.equal(checkBatchTx(spoils.raw, season, rows, { ...fx.chain, mint: Keypair.generate().publicKey.toBase58() }), "mismatch", "another token");
  assert.equal(checkBatchTx(spoils.raw, season, rows, { ...fx.chain, pool: null }), "mismatch", "no pool configured");
  // The cluster's other answers.
  assert.equal(checkBatchTx(null, season, rows, fx.chain), "pending", "not known or not confirmed yet");
  const failed = clone(spoils.raw);
  (failed.meta as Record<string, unknown>).err = { InstructionError: [1, { Custom: 1 }] };
  assert.equal(checkBatchTx(failed, season, rows, fx.chain), "failed");
  assert.equal(checkBatchTx(fx.unrelated.raw, season, rows, fx.chain), "mismatch", "an unrelated confirmed transaction (the collection's creation)");
});

test("devnet: the batch's own mint transaction is the proof; another owner, collection or asset is not", () => {
  const rows = rowsOf(nft);
  assert.equal(rows.rows.length, 3);
  assert.equal(checkBatchTx(nft.raw, season, rows, fx.chain), "confirmed");
  assert.equal(checkBatchTx(nft.raw, season, { ...rows, rows: rows.rows.slice(0, 1) }, fx.chain), "confirmed");
  const [a, b] = rows.rows;
  assert.equal(checkBatchTx(nft.raw, season, { ...rows, rows: [{ ...a!, owner: b!.owner }] }, fx.chain), "mismatch", "an owner");
  assert.equal(checkBatchTx(nft.raw, season, { ...rows, rows: [{ ...a!, asset: Keypair.generate().publicKey.toBase58() }] }, fx.chain), "mismatch", "an asset this transaction did not create");
  assert.equal(checkBatchTx(nft.raw, season, { ...rows, rows: [{ ...a!, asset: null }] }, fx.chain), "mismatch", "no asset");
  assert.equal(checkBatchTx(nft.raw, season, rows, { ...fx.chain, collection: Keypair.generate().publicKey.toBase58() }), "mismatch", "another collection");
  // The asset touched but not signed (anyone can send to an account): not its creation.
  const unsigned = clone(nft.raw);
  const keys = ((unsigned.transaction as Record<string, unknown>).message as { accountKeys: Array<{ pubkey: string; signer: boolean }> }).accountKeys;
  for (const k of keys) if (k.pubkey === a!.asset) k.signer = false;
  assert.equal(checkBatchTx(unsigned, season, { ...rows, rows: [a!] }, fx.chain), "mismatch");
  assert.equal(checkBatchTx(fx.unrelated.raw, season, rows, fx.chain), "mismatch");
  assert.equal(checkBatchTx(spoils.raw, season, rows, fx.chain), "mismatch", "a SPOILS transaction is no mint");
});

test("the test chain renders a built transaction like the cluster: the same proof passes on both", () => {
  const pool = Keypair.generate().publicKey.toBase58();
  const mint = Keypair.generate().publicKey.toBase58();
  const items = [1, 2, 3, 4].map((id) => ({ id, wallet: Keypair.generate().publicKey.toBase58(), amount: BigInt(id) * 1_000_000n }));
  const txs = spoilsTxs({ pool, mint, decimals: 6, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 9, memoPrefix: "spoils:prize:s1:bx", items });
  const chain = { pool, mint, decimals: 6, collection: null };
  for (const [k, t] of txs.entries()) {
    const rows: BatchTxRows = { kind: "spoils", batchId: "bx", batchTx: k, rows: t.payoutIds.map((id) => ({ id, dest: `sol:${items[id - 1]!.wallet}`, amount: items[id - 1]!.amount, asset: null, owner: null })) };
    const raw = landedTx(t.base64);
    // The same keys as a real one.
    assert.deepEqual(Object.keys(raw).sort(), ["blockTime", "meta", "slot", "transaction", "version"]);
    assert.equal(checkBatchTx(raw, { pointsId: "s1" }, rows, chain), "confirmed");
    assert.equal(checkBatchTx(landedTx(t.base64, { amountDelta: 1n }), { pointsId: "s1" }, rows, chain), "mismatch");
    assert.equal(checkBatchTx(landedTx(t.base64, { memo: "spoils:prize:s1:bx:999" }), { pointsId: "s1" }, rows, chain), "mismatch");
    assert.equal(checkBatchTx(landedTx(t.base64, { err: { InstructionError: [0, "x"] } }), { pointsId: "s1" }, rows, chain), "failed");
  }
});

test("the mint batch at the rules' largest prize list: 3 places × (24 seats + 3 kicked with the right)", () => {
  const authority = Keypair.generate().publicKey.toBase58();
  const collection = Keypair.generate().publicKey.toBase58();
  const tiers: NftTier[] = ["gold", "silver", "bronze"];
  const PER_GUILD = 24 + 3;
  const items = tiers.flatMap((tier, p) =>
    Array.from({ length: PER_GUILD }, (_, k) => ({ id: p * PER_GUILD + k + 1, owner: Keypair.generate().publicKey.toBase58(), tier, asset: Keypair.generate() })),
  );
  const txs = nftTxs({ authority, collection, uriBase: "https://spoils.example", season: { pointsId: "s1", name: "Season 1 — Founders" }, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 9, items });
  assert.deepEqual(txs.flatMap((t) => t.payoutIds).sort((a, b) => a - b), items.map((i) => i.id), "every recipient once");
  assert.ok(txs.length >= Math.ceil(items.length / 8), `${txs.length} transactions`);
  const byId = new Map(items.map((i) => [i.id, i] as const));
  for (const [k, t] of txs.entries()) {
    assert.ok(t.bytes <= TX_MAX_BYTES, `tx ${k}: ${t.bytes} bytes`);
    const tx = Transaction.from(Buffer.from(t.base64, "base64"));
    assert.ok(tx.verifySignatures(false), "the new assets signed");
    assert.ok(!tx.verifySignatures(true), "the authority signs later, in Vlad's wallet");
    assert.equal(tx.instructions.length, t.payoutIds.length);
    for (const [j, ix] of tx.instructions.entries()) {
      const it = byId.get(t.payoutIds[j]!)!;
      assert.ok(ix.programId.equals(CORE_PROGRAM_ID));
      assert.equal(ix.keys[0]!.pubkey.toBase58(), it.asset.publicKey.toBase58());
      assert.equal(ix.keys[4]!.pubkey.toBase58(), it.owner);
    }
    const rows: BatchTxRows = { kind: "nft", batchId: "nx", batchTx: k, rows: t.payoutIds.map((id) => ({ id, dest: null, amount: 0n, asset: byId.get(id)!.asset.publicKey.toBase58(), owner: byId.get(id)!.owner })) };
    assert.equal(checkBatchTx(landedTx(t.base64), { pointsId: "s1" }, rows, { pool: null, mint: "", decimals: 6, collection }), "confirmed");
    // A neighbour transaction's rows are not proven by this one.
    const other = txs[(k + 1) % txs.length]!;
    if (other !== t) {
      const theirs: BatchTxRows = { ...rows, rows: other.payoutIds.map((id) => ({ id, dest: null, amount: 0n, asset: byId.get(id)!.asset.publicKey.toBase58(), owner: byId.get(id)!.owner })) };
      assert.equal(checkBatchTx(landedTx(t.base64), { pointsId: "s1" }, theirs, { pool: null, mint: "", decimals: 6, collection }), "mismatch");
    }
  }
});
