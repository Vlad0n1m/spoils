/**
 * Test helpers of the payout proof (WP-16; not a test file itself): a built batch transaction rendered the way the
 * cluster returns it once it landed — getTransaction jsonParsed, the shape of the devnet fixtures
 * (fixtures/devnet-payout-txs.json, scripts/season-payout-devnet.ts) — and a fake PayoutChain over such transactions.
 * The server's own builders made the transaction, so a test can land «the batch's transaction», an altered one or an
 * unrelated one, and see what recordSent and reconcileBatches accept.
 */
import bs58 from "bs58";
import { Transaction } from "@solana/web3.js";
import { MEMO_PROGRAM, TOKEN_PROGRAM } from "../spoils-pay/config";
import type { PayoutChain } from "./payout";

/** TransferChecked (SPL Token instruction 12): amount u64 LE at 1, decimals at 9; accounts source, mint, destination, authority. */
const TRANSFER_CHECKED = 12;

/**
 * `b64` (a batch transaction as built, unsigned or partly signed) as a landed jsonParsed transaction. `err` — it landed
 * with an error; `memo` — another memo text in place of the batch's; `amountDelta` — every transfer moves this much
 * more (an altered transaction).
 */
export function landedTx(b64: string, o: { err?: unknown; memo?: string; amountDelta?: bigint } = {}): Record<string, unknown> {
  const tx = Transaction.from(Buffer.from(b64, "base64"));
  const msg = tx.compileMessage();
  const keys = msg.accountKeys.map((k, i) => ({ pubkey: k.toBase58(), signer: msg.isAccountSigner(i), source: "transaction", writable: msg.isAccountWritable(i) }));
  const post: Array<Record<string, unknown>> = [];
  const instructions = msg.instructions.map((ix) => {
    const programId = keys[ix.programIdIndex]!.pubkey;
    const accounts = ix.accounts.map((a) => keys[a]!.pubkey);
    const data = Buffer.from(bs58.decode(ix.data));
    if (programId === MEMO_PROGRAM) return { parsed: o.memo ?? data.toString("utf8"), program: "spl-memo", programId, stackHeight: 1 };
    if (programId === TOKEN_PROGRAM && data[0] === TRANSFER_CHECKED) {
      const amount = (data.readBigUInt64LE(1) + (o.amountDelta ?? 0n)).toString();
      const decimals = data[9]!;
      post.push({ accountIndex: keys.findIndex((k) => k.pubkey === accounts[2]), mint: accounts[1], programId, uiTokenAmount: { amount, decimals } });
      return {
        parsed: { info: { authority: accounts[3], destination: accounts[2], mint: accounts[1], source: accounts[0], tokenAmount: { amount, decimals } }, type: "transferChecked" },
        program: "spl-token",
        programId,
        stackHeight: 1,
      };
    }
    return { accounts, data: ix.data, programId, stackHeight: 1 };
  });
  return {
    blockTime: Math.floor(Date.now() / 1000),
    slot: 1,
    meta: { err: o.err ?? null, preTokenBalances: [], postTokenBalances: post },
    transaction: { message: { accountKeys: keys, instructions }, signatures: [] },
    version: "legacy",
  };
}

/** A fake cluster: `txs` signature → its landed transaction (absent — not known yet); the rest as the route would read env. */
export function fakeChain(txs: ReadonlyMap<string, unknown>, c: Omit<PayoutChain, "fetchTx">): PayoutChain & { asked: string[] } {
  const asked: string[] = [];
  return { ...c, asked, fetchTx: async (sig) => (asked.push(sig), txs.get(sig) ?? null) };
}
