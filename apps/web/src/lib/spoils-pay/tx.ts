/**
 * The wallet payment transaction (server-built, player-signed). For every split, in order:
 *   1. Associated Token Account program `CreateIdempotent` (payer = the player): creates the
 *      receiver's SPOILS account when missing, a no-op when it exists;
 *   2. SPL Token `TransferChecked` of the split's exact base amount (mint + decimals checked by the
 *      token program) from the player's SPOILS account to the receiver's.
 * then one SPL Memo `spoils:pay:<intentId>`. Fee payer and token authority = the linked wallet.
 * Written without @solana/spl-token (instruction layouts are tiny and stable).
 */
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { ATA_PROGRAM, MEMO_PROGRAM, TOKEN_PROGRAM } from "./config";

const TOKEN_PROGRAM_ID = new PublicKey(TOKEN_PROGRAM);
const ATA_PROGRAM_ID = new PublicKey(ATA_PROGRAM);
const MEMO_PROGRAM_ID = new PublicKey(MEMO_PROGRAM);

/** The associated token account of `owner` for `mint` (classic token program). */
export function ataAddress(owner: PublicKey | string, mint: PublicKey | string, tokenProgram: PublicKey = TOKEN_PROGRAM_ID): PublicKey {
  const o = typeof owner === "string" ? new PublicKey(owner) : owner;
  const m = typeof mint === "string" ? new PublicKey(mint) : mint;
  return PublicKey.findProgramAddressSync([o.toBuffer(), tokenProgram.toBuffer(), m.toBuffer()], ATA_PROGRAM_ID)[0];
}

/** ATA program instruction 1 = CreateIdempotent. */
export function createAtaIdempotentIx(payer: PublicKey, owner: PublicKey, mint: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: ATA_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ataAddress(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

/** SPL Token instruction 12 = TransferChecked { amount: u64 LE, decimals: u8 }. */
export function transferCheckedIx(p: {
  source: PublicKey;
  mint: PublicKey;
  destination: PublicKey;
  owner: PublicKey;
  amount: bigint;
  decimals: number;
}): TransactionInstruction {
  const data = Buffer.alloc(10);
  data.writeUInt8(12, 0);
  data.writeBigUInt64LE(p.amount, 1);
  data.writeUInt8(p.decimals, 9);
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: p.source, isSigner: false, isWritable: true },
      { pubkey: p.mint, isSigner: false, isWritable: false },
      { pubkey: p.destination, isSigner: false, isWritable: true },
      { pubkey: p.owner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

/** Memo with the payer as a signer key (the memo program then requires its signature too). */
export function payMemoIx(text: string, signer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: MEMO_PROGRAM_ID,
    keys: [{ pubkey: signer, isSigner: true, isWritable: false }],
    data: Buffer.from(text, "utf8"),
  });
}

export interface PaymentLegInput {
  wallet: string;
  amount: bigint;
}

export function paymentInstructions(p: {
  payer: string;
  mint: string;
  decimals: number;
  legs: readonly PaymentLegInput[];
  memo: string;
}): TransactionInstruction[] {
  const payer = new PublicKey(p.payer);
  const mint = new PublicKey(p.mint);
  const source = ataAddress(payer, mint);
  const ixs: TransactionInstruction[] = [];
  for (const leg of p.legs) {
    const owner = new PublicKey(leg.wallet);
    ixs.push(createAtaIdempotentIx(payer, owner, mint));
    ixs.push(transferCheckedIx({ source, mint, destination: ataAddress(owner, mint), owner: payer, amount: leg.amount, decimals: p.decimals }));
  }
  ixs.push(payMemoIx(p.memo, payer));
  return ixs;
}

/** The unsigned legacy transaction (fee payer = the player) with a fresh blockhash. */
export function buildPaymentTx(p: Parameters<typeof paymentInstructions>[0] & { blockhash: string; lastValidBlockHeight: number }): Transaction {
  const tx = new Transaction({ feePayer: new PublicKey(p.payer), blockhash: p.blockhash, lastValidBlockHeight: p.lastValidBlockHeight });
  tx.add(...paymentInstructions(p));
  return tx;
}
