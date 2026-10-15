/**
 * The T−14 dry run of the season payout on DEVNET (GUILD_SEASON_RULES §1, §7.5; WP-16): the very transaction builders
 * the server uses (lib/season/payout.ts nftTxs / spoilsTxs), signed here locally by a devnet keypair in Vlad's role
 * and sent to devnet — never mainnet (the script refuses any other cluster). It
 *   1. creates a Metaplex Core collection (CreateCollectionV1) with the keypair as its update authority;
 *   2. mints a gold, a silver and a bronze prize NFT to three throwaway wallets through nftTxs (the assets' keys sign
 *      in the builder, the authority here) and reads each asset back: Core program, the owner, in the collection;
 *   3. creates a 6-decimal test token (the stand-in for SPOILS), mints some to the keypair's account (the stand-in for
 *      the pool wallet) and pays three throwaway wallets through spoilsTxs, then reads their balances back;
 *   4. reads every payout transaction back as the server does (getTransaction jsonParsed, `confirmed`) and checks it
 *      with checkBatchTx — the proof recordSent and reconcileBatches accept — and that a wrong amount, a wrong memo, a
 *      wrong owner or an unrelated transaction are refused. `--fixtures <dir>` writes those transactions as JSON
 *      fixtures for the unit tests (payouts-proof.test.ts): devnet public keys and signatures only.
 * Prints only public keys, signatures and explorer links — never a secret.
 *
 *   apps/game-server/node_modules/.bin/tsx apps/web/scripts/season-payout-devnet.ts \
 *     [--keypair programs/.keys/authority.json] [--url https://api.devnet.solana.com] [--origin https://spoils.gg] [--fixtures <dir>]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { CORE_PROGRAM_ID, createCollectionIxs } from "../src/lib/prizes/nft";
import { batchMemo, checkBatchTx, nftTxs, spoilsTxs, type BatchTxRows, type NftTier } from "../src/lib/season/payout";
import { TOKEN_PROGRAM } from "../src/lib/spoils-pay/config";
import { createPayRpc } from "../src/lib/spoils-pay/rpc";
import { ataAddress, createAtaIdempotentIx } from "../src/lib/spoils-pay/tx";

const args = process.argv.slice(2);
const flag = (name: string, d: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : d;
};
const URL_ = flag("url", "https://api.devnet.solana.com");
const KEYPAIR = resolve(flag("keypair", "programs/.keys/authority.json"));
const ORIGIN = flag("origin", "https://spoils.gg");
const FIXTURES = flag("fixtures", "");
const explorer = (kind: "tx" | "address", v: string) => `https://explorer.solana.com/${kind}/${v}?cluster=devnet`;

if (!/devnet/.test(URL_) || /mainnet/.test(URL_)) {
  console.error(`refusing: ${URL_} is not a devnet RPC (the dry run never touches mainnet)`);
  process.exit(2);
}

function loadKeypair(path: string): Keypair {
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(raw) || raw.length !== 64) throw new Error(`${path} is not a 64-byte keypair file`);
  return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
}

const TOKEN = new PublicKey(TOKEN_PROGRAM);
/** SPL Token InitializeMint2 (20): decimals, mint authority, no freeze authority. */
function initMint2Ix(mint: PublicKey, decimals: number, authority: PublicKey): TransactionInstruction {
  const data = Buffer.alloc(1 + 1 + 32 + 1);
  data.writeUInt8(20, 0);
  data.writeUInt8(decimals, 1);
  authority.toBuffer().copy(data, 2);
  data.writeUInt8(0, 34);
  return new TransactionInstruction({ programId: TOKEN, keys: [{ pubkey: mint, isSigner: false, isWritable: true }], data });
}
/** SPL Token MintToChecked (14). */
function mintToCheckedIx(mint: PublicKey, dest: PublicKey, authority: PublicKey, amount: bigint, decimals: number): TransactionInstruction {
  const data = Buffer.alloc(10);
  data.writeUInt8(14, 0);
  data.writeBigUInt64LE(amount, 1);
  data.writeUInt8(decimals, 9);
  return new TransactionInstruction({
    programId: TOKEN,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

async function main() {
  const conn = new Connection(URL_, "confirmed");
  const vlad = loadKeypair(KEYPAIR);
  console.log(`cluster ${URL_}\nsigner (Vlad's role) ${vlad.publicKey.toBase58()}`);
  // The run costs well under 0.05 SOL (rent of a collection, three assets, a mint, four token accounts, fees).
  let lamports = await conn.getBalance(vlad.publicKey);
  if (lamports < 0.05 * LAMPORTS_PER_SOL) {
    console.log(`balance ${lamports / LAMPORTS_PER_SOL} SOL — asking the devnet faucet for 1 SOL`);
    try {
      const sig = await conn.requestAirdrop(vlad.publicKey, LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    } catch (e) {
      console.log(`faucet refused (${e instanceof Error ? e.message : String(e)}): fund ${vlad.publicKey.toBase58()} on devnet and run again`);
      process.exit(1);
    }
    lamports = await conn.getBalance(vlad.publicKey);
  }
  console.log(`balance ${lamports / LAMPORTS_PER_SOL} SOL`);

  // 1. The prize collection.
  const c = createCollectionIxs({ authority: vlad, name: "SPOILS Season Prizes (devnet)", uri: `${ORIGIN}/api/season/nft/s1/gold` });
  const cSig = await sendAndConfirmTransaction(conn, new Transaction().add(...c.ixs), [vlad, c.collection], { commitment: "confirmed" });
  console.log(`collection ${c.collection.publicKey.toBase58()}\n  ${explorer("tx", cSig)}`);

  // 2. Gold, silver, bronze through the server's builder.
  const tiers: NftTier[] = ["gold", "silver", "bronze"];
  const owners = tiers.map(() => Keypair.generate().publicKey);
  const assets = tiers.map(() => Keypair.generate());
  const bh = await conn.getLatestBlockhash("confirmed");
  const nft = nftTxs({
    authority: vlad.publicKey.toBase58(),
    collection: c.collection.publicKey.toBase58(),
    uriBase: ORIGIN,
    season: { pointsId: "s1", name: "Season 1 — Founders" },
    blockhash: bh.blockhash,
    lastValidBlockHeight: bh.lastValidBlockHeight,
    items: tiers.map((tier, k) => ({ id: k + 1, owner: owners[k]!.toBase58(), tier, asset: assets[k]! })),
  });
  const nftSent: Array<{ sig: string; ids: number[] }> = [];
  for (const t of nft) {
    const tx = Transaction.from(Buffer.from(t.base64, "base64"));
    tx.partialSign(vlad); // Vlad's signature: the collection's authority and the fee payer
    const sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
    await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
    nftSent.push({ sig, ids: t.payoutIds });
    console.log(`mint tx (${t.payoutIds.length} NFT, ${t.bytes} bytes)\n  ${explorer("tx", sig)}`);
  }
  for (const [k, a] of assets.entries()) {
    const info = await conn.getAccountInfo(a.publicKey, "confirmed");
    const ownerOk = !!info && info.owner.equals(CORE_PROGRAM_ID) && new PublicKey(info.data.subarray(1, 33)).equals(owners[k]!);
    console.log(`${tiers[k]} asset ${a.publicKey.toBase58()} → ${owners[k]!.toBase58()} ${ownerOk ? "OK" : "MISMATCH"}\n  ${explorer("address", a.publicKey.toBase58())}`);
    if (!ownerOk) process.exitCode = 1;
  }

  // 3. A stand-in SPOILS token and three transfers through the server's builder.
  const decimals = 6;
  const mint = Keypair.generate();
  const rent = await conn.getMinimumBalanceForRentExemption(82);
  const poolAta = ataAddress(vlad.publicKey, mint.publicKey);
  const setup = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: vlad.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: 82, programId: TOKEN }),
    initMint2Ix(mint.publicKey, decimals, vlad.publicKey),
    createAtaIdempotentIx(vlad.publicKey, vlad.publicKey, mint.publicKey),
    mintToCheckedIx(mint.publicKey, poolAta, vlad.publicKey, 1_000_000_000n, decimals),
  );
  const mSig = await sendAndConfirmTransaction(conn, setup, [vlad, mint], { commitment: "confirmed" });
  console.log(`test token ${mint.publicKey.toBase58()} (1000 to the pool stand-in)\n  ${explorer("tx", mSig)}`);
  const amounts = [125_000_000n, 37_000_000n, 2_500_000n];
  const payees = amounts.map(() => Keypair.generate().publicKey);
  const bh2 = await conn.getLatestBlockhash("confirmed");
  const spoils = spoilsTxs({
    pool: vlad.publicKey.toBase58(),
    mint: mint.publicKey.toBase58(),
    decimals,
    blockhash: bh2.blockhash,
    lastValidBlockHeight: bh2.lastValidBlockHeight,
    memoPrefix: `spoils:prize:${DRY_SEASON}:${DRY_BATCH}`,
    items: payees.map((p, k) => ({ id: k + 1, wallet: p.toBase58(), amount: amounts[k]! })),
  });
  const spoilsSent: Array<{ sig: string; ids: number[]; k: number }> = [];
  for (const [k, t] of spoils.entries()) {
    const tx = Transaction.from(Buffer.from(t.base64, "base64"));
    tx.partialSign(vlad);
    const sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
    await conn.confirmTransaction({ signature: sig, ...bh2 }, "confirmed");
    spoilsSent.push({ sig, ids: t.payoutIds, k });
    console.log(`transfer tx (${t.payoutIds.length} payouts, ${t.bytes} bytes, memo ${t.memo})\n  ${explorer("tx", sig)}`);
  }
  for (const [k, p] of payees.entries()) {
    const bal = await conn.getTokenAccountBalance(ataAddress(p, mint.publicKey), "confirmed");
    const ok = BigInt(bal.value.amount) === amounts[k];
    console.log(`payee ${p.toBase58()} ${bal.value.uiAmountString} ${ok ? "OK" : "MISMATCH"}`);
    if (!ok) process.exitCode = 1;
  }

  // 4. The proof the server accepts: every transaction read back as the server reads it, checked by checkBatchTx.
  const rpc = createPayRpc(URL_, { timeoutMs: 15_000 });
  const chainCfg = { pool: vlad.publicKey.toBase58(), mint: mint.publicKey.toBase58(), decimals, collection: c.collection.publicKey.toBase58() };
  const season = { pointsId: DRY_SEASON };
  const expect = (name: string, got: string, want: string) => {
    const ok = got === want;
    console.log(`proof ${name}: ${got} ${ok ? "OK" : `MISMATCH (want ${want})`}`);
    if (!ok) process.exitCode = 1;
  };
  const fixtures: Array<{ name: string; signature: string; raw: unknown; rows: BatchTxRows }> = [];
  for (const s of spoilsSent) {
    const raw = await rpc.getTransaction(s.sig);
    const rows: BatchTxRows = {
      kind: "spoils",
      batchId: DRY_BATCH,
      batchTx: s.k,
      rows: s.ids.map((id) => ({ id, dest: `sol:${payees[id - 1]!.toBase58()}`, amount: amounts[id - 1]!, asset: null, owner: null })),
    };
    expect(`spoils tx ${s.k}`, checkBatchTx(raw, season, rows, chainCfg), "confirmed");
    expect(`spoils tx ${s.k}, an amount off by one`, checkBatchTx(raw, season, { ...rows, rows: rows.rows.map((r, i) => (i === 0 ? { ...r, amount: r.amount + 1n } : r)) }, chainCfg), "mismatch");
    expect(`spoils tx ${s.k}, another transaction's memo`, checkBatchTx(raw, season, { ...rows, batchTx: s.k + 1 }, chainCfg), "mismatch");
    expect(`spoils tx ${s.k} as an NFT proof`, checkBatchTx(raw, season, { kind: "nft", batchId: "x", batchTx: 0, rows: [{ id: 1, dest: null, amount: 0n, asset: assets[0]!.publicKey.toBase58(), owner: owners[0]!.toBase58() }] }, chainCfg), "mismatch");
    if (batchMemo(DRY_SEASON, DRY_BATCH, s.k) !== spoils[s.k]!.memo) expect("memo", spoils[s.k]!.memo ?? "", batchMemo(DRY_SEASON, DRY_BATCH, s.k));
    fixtures.push({ name: `spoils-${s.k}`, signature: s.sig, raw, rows });
  }
  for (const [k, n] of nftSent.entries()) {
    const raw = await rpc.getTransaction(n.sig);
    const rows: BatchTxRows = {
      kind: "nft",
      batchId: "dryrun",
      batchTx: k,
      rows: n.ids.map((id) => ({ id, dest: null, amount: 0n, asset: assets[id - 1]!.publicKey.toBase58(), owner: owners[id - 1]!.toBase58() })),
    };
    expect(`nft tx ${k}`, checkBatchTx(raw, season, rows, chainCfg), "confirmed");
    expect(`nft tx ${k}, another owner`, checkBatchTx(raw, season, { ...rows, rows: rows.rows.map((r) => ({ ...r, owner: payees[0]!.toBase58() })) }, chainCfg), "mismatch");
    expect(`nft tx ${k}, another collection`, checkBatchTx(raw, season, rows, { ...chainCfg, collection: mint.publicKey.toBase58() }), "mismatch");
    fixtures.push({ name: `nft-${k}`, signature: n.sig, raw, rows });
  }
  // An unrelated confirmed transaction (the collection's creation) proves no payout.
  const unrelated = await rpc.getTransaction(cSig);
  expect("the collection's creation as a SPOILS proof", checkBatchTx(unrelated, season, fixtures[0]!.rows, chainCfg), "mismatch");
  expect("the collection's creation as an NFT proof", checkBatchTx(unrelated, season, fixtures.find((f) => f.rows.kind === "nft")!.rows, chainCfg), "mismatch");
  if (FIXTURES) {
    const dir = resolve(FIXTURES);
    mkdirSync(dir, { recursive: true });
    const body = {
      $comment: "Devnet dry run of the season payout (apps/web/scripts/season-payout-devnet.ts --fixtures): getTransaction jsonParsed results of the payout transactions, with the rows each one pays. Public keys and signatures of throwaway devnet accounts only.",
      cluster: "devnet",
      season: DRY_SEASON,
      chain: chainCfg,
      unrelated: { signature: cSig, raw: unrelated },
      txs: fixtures.map((f) => ({ ...f, rows: { ...f.rows, rows: f.rows.rows.map((r) => ({ ...r, amount: r.amount.toString() })) } })),
    };
    writeFileSync(join(dir, "devnet-payout-txs.json"), `${JSON.stringify(body, null, 1)}\n`);
    console.log(`fixtures → ${join(dir, "devnet-payout-txs.json")}`);
  }
  console.log(process.exitCode ? "dry run: MISMATCH" : "dry run: OK");
}

/** The dry run's season and batch ids: its memos are `spoils:prize:devnet:dryrun:<nnn>` (batchMemo). */
const DRY_SEASON = "devnet";
const DRY_BATCH = "dryrun";

main().catch((e) => {
  console.error(`dry run failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
