/**
 * The T−14 dry run of the season payout on DEVNET (GUILD_SEASON_RULES §1, §7.5; WP-16): the very transaction builders
 * the server uses (lib/season/payout.ts nftTxs / spoilsTxs), signed here locally by a devnet keypair in Vlad's role
 * and sent to devnet — never mainnet (the script refuses any other cluster). It
 *   1. creates a Metaplex Core collection (CreateCollectionV1) with the keypair as its update authority;
 *   2. mints a gold, a silver and a bronze prize NFT to three throwaway wallets through nftTxs (the assets' keys sign
 *      in the builder, the authority here) and reads each asset back: Core program, the owner, in the collection;
 *   3. creates a 6-decimal test token (the stand-in for SPOILS), mints some to the keypair's account (the stand-in for
 *      the pool wallet) and pays three throwaway wallets through spoilsTxs, then reads their balances back.
 * Prints only public keys, signatures and explorer links — never a secret.
 *
 *   apps/game-server/node_modules/.bin/tsx apps/web/scripts/season-payout-devnet.ts \
 *     [--keypair programs/.keys/authority.json] [--url https://api.devnet.solana.com] [--origin https://spoils.gg]
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
import { nftTxs, spoilsTxs, type NftTier } from "../src/lib/season/payout";
import { TOKEN_PROGRAM } from "../src/lib/spoils-pay/config";
import { ataAddress, createAtaIdempotentIx } from "../src/lib/spoils-pay/tx";

const args = process.argv.slice(2);
const flag = (name: string, d: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : d;
};
const URL_ = flag("url", "https://api.devnet.solana.com");
const KEYPAIR = resolve(flag("keypair", "programs/.keys/authority.json"));
const ORIGIN = flag("origin", "https://spoils.gg");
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
  for (const t of nft) {
    const tx = Transaction.from(Buffer.from(t.base64, "base64"));
    tx.partialSign(vlad); // Vlad's signature: the collection's authority and the fee payer
    const sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
    await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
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
    memoPrefix: "spoils:prize:devnet:dryrun",
    items: payees.map((p, k) => ({ id: k + 1, wallet: p.toBase58(), amount: amounts[k]! })),
  });
  for (const t of spoils) {
    const tx = Transaction.from(Buffer.from(t.base64, "base64"));
    tx.partialSign(vlad);
    const sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
    await conn.confirmTransaction({ signature: sig, ...bh2 }, "confirmed");
    console.log(`transfer tx (${t.payoutIds.length} payouts, ${t.bytes} bytes, memo ${t.memo})\n  ${explorer("tx", sig)}`);
  }
  for (const [k, p] of payees.entries()) {
    const bal = await conn.getTokenAccountBalance(ataAddress(p, mint.publicKey), "confirmed");
    const ok = BigInt(bal.value.amount) === amounts[k];
    console.log(`payee ${p.toBase58()} ${bal.value.uiAmountString} ${ok ? "OK" : "MISMATCH"}`);
    if (!ok) process.exitCode = 1;
  }
  console.log(process.exitCode ? "dry run: MISMATCH" : "dry run: OK");
}

main().catch((e) => {
  console.error(`dry run failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
