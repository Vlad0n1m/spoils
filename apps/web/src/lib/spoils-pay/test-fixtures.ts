/**
 * Fixture transactions for the payment-rail tests: `getTransaction` (jsonParsed) results shaped like
 * mainnet's (see fixtures/mainnet-swap-tx.json, a real SPOILS TransferChecked read on 13.10), built
 * from parameters so each verification failure can be produced on purpose. Test-only.
 */
import { ATA_PROGRAM, MEMO_PROGRAM, TOKEN_PROGRAM } from "./config";
import { ataAddress } from "./tx";

export interface FixtureLeg {
  wallet: string;
  amount: bigint;
  /** Overrides (to fake a wrong payment). */
  mint?: string;
  decimals?: number;
  destination?: string;
  authority?: string;
  /** Balance change of the destination account (default = amount). */
  delta?: bigint;
}

export interface FixtureOpts {
  payer: string;
  mint: string;
  legs: FixtureLeg[];
  /** null = no memo at all. */
  memo: string | null;
  /** Signers (default: [payer]). */
  signers?: string[];
  err?: unknown;
  slot?: number;
}

export function paymentTxFixture(o: FixtureOpts): Record<string, unknown> {
  const signers = o.signers ?? [o.payer];
  const keys: Array<{ pubkey: string; signer: boolean; writable: boolean; source: string }> = [];
  const keyIndex = (k: string, signer = false): number => {
    let i = keys.findIndex((x) => x.pubkey === k);
    if (i < 0) {
      keys.push({ pubkey: k, signer, writable: true, source: "transaction" });
      i = keys.length - 1;
    } else if (signer) keys[i]!.signer = true;
    return i;
  };
  for (const s of signers) keyIndex(s, true);
  const source = ataAddress(o.payer, o.mint).toBase58();
  keyIndex(source);
  const instructions: unknown[] = [];
  const pre: unknown[] = [];
  const post: unknown[] = [];
  for (const leg of o.legs) {
    const mint = leg.mint ?? o.mint;
    const dest = leg.destination ?? ataAddress(leg.wallet, mint).toBase58();
    const idx = keyIndex(dest);
    instructions.push({
      parsed: {
        info: { account: dest, mint, source: o.payer, systemProgram: "11111111111111111111111111111111", tokenProgram: TOKEN_PROGRAM, wallet: leg.wallet },
        type: "createIdempotent",
      },
      program: "spl-associated-token-account",
      programId: ATA_PROGRAM,
      stackHeight: 1,
    });
    const decimals = leg.decimals ?? 6;
    instructions.push({
      parsed: {
        info: {
          authority: leg.authority ?? o.payer,
          destination: dest,
          mint,
          source,
          tokenAmount: { amount: leg.amount.toString(), decimals, uiAmount: Number(leg.amount) / 1e6, uiAmountString: String(Number(leg.amount) / 1e6) },
        },
        type: "transferChecked",
      },
      program: "spl-token",
      programId: TOKEN_PROGRAM,
      stackHeight: 1,
    });
    const delta = leg.delta ?? leg.amount;
    const ui = (a: bigint) => ({ amount: a.toString(), decimals, uiAmount: Number(a) / 1e6, uiAmountString: String(Number(a) / 1e6) });
    pre.push({ accountIndex: idx, mint, owner: leg.wallet, programId: TOKEN_PROGRAM, uiTokenAmount: ui(5_000_000n) });
    post.push({ accountIndex: idx, mint, owner: leg.wallet, programId: TOKEN_PROGRAM, uiTokenAmount: ui(5_000_000n + delta) });
  }
  if (o.memo !== null) {
    instructions.push({ parsed: o.memo, program: "spl-memo", programId: MEMO_PROGRAM, stackHeight: null });
  }
  keyIndex(o.mint);
  return {
    blockTime: 1_791_900_000,
    slot: o.slot ?? 456_000_000,
    version: "legacy",
    meta: { err: o.err ?? null, fee: 5000, innerInstructions: [], preTokenBalances: pre, postTokenBalances: post, status: o.err ? { Err: o.err } : { Ok: null } },
    transaction: {
      message: { accountKeys: keys, instructions, recentBlockhash: "11111111111111111111111111111111" },
      signatures: ["5".repeat(87)],
    },
  };
}
