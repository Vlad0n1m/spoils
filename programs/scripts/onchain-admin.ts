/**
 * Operator script for the season prize NFT collection (GUILD_SEASON_RULES §7.5; apps/web lib/prizes/nft.ts).
 * Loot v2 (WP-3) removed the SOL escrow market and the devnet item export, and with them this script's
 * init-market / status / smoke / e2e commands; the spoils_market program stays in programs/ for the record.
 * Keys come from the gitignored programs/.keys/ folder; only public keys and signatures are printed.
 *
 *   T=apps/game-server/node_modules/.bin/tsx
 *   $T programs/scripts/onchain-admin.ts create-collection <metadata-uri> [name]
 *        a Metaplex Core collection owned by authority.json; prints its address
 *   $T programs/scripts/onchain-admin.ts balance
 *        the authority's SOL balance (it pays the mints)
 * Options: --url <rpc> (default https://api.devnet.solana.com; mainnet only on Vlad's say-so).
 */
import { readFileSync } from "node:fs";
import { Transaction, type Keypair, type TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { explorerUrl, parseSecretKey } from "../../apps/web/src/lib/chain/config";
import { chainConnection } from "../../apps/web/src/lib/chain/sender";
import { createCollectionIxs } from "../../apps/web/src/lib/prizes/nft";

const args = process.argv.slice(2);
const urlFlag = args.indexOf("--url");
const RPC = urlFlag >= 0 ? args[urlFlag + 1]! : "https://api.devnet.solana.com";
const [cmd, arg, arg2] = args.filter((_, i) => urlFlag < 0 || (i !== urlFlag && i !== urlFlag + 1));

function key(name: "authority") {
  const kp = parseSecretKey(readFileSync(new URL(`../.keys/${name}.json`, import.meta.url), "utf8"));
  if (!kp) throw new Error(`programs/.keys/${name}.json is not a keypair file`);
  return kp;
}

const conn = chainConnection(RPC, 30_000);
const show = (sig: string) => `${sig}\n    ${explorerUrl("tx", sig)}`;

async function send(ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  const t = new Transaction().add(...ixs);
  return sendAndConfirmTransaction(conn, t, signers, { commitment: "confirmed" });
}

async function createCollection() {
  const uri = (arg ?? "").trim();
  if (!/^https:\/\//.test(uri)) throw new Error("usage: create-collection https://spoils.gg/<collection metadata json> [name]");
  const auth = key("authority");
  const c = createCollectionIxs({ authority: auth, name: (arg2 ?? "SPOILS Season").slice(0, 32), uri });
  console.log(`create collection: ${show(await send(c.ixs, [auth, c.collection]))}`);
  console.log(`collection ${c.collection.publicKey.toBase58()}`);
  console.log(`    ${explorerUrl("address", c.collection.publicKey.toBase58())}`);
}

async function balance() {
  const pk = key("authority").publicKey;
  console.log(`authority ${pk.toBase58()} ${(await conn.getBalance(pk)) / 1e9} SOL`);
}

const run: Record<string, () => Promise<void>> = { "create-collection": createCollection, balance };
const f = cmd ? run[cmd] : undefined;
if (!f) {
  console.error("usage: onchain-admin.ts create-collection <metadata-uri> [name] | balance");
  process.exit(2);
}
f().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
