/**
 * On-chain proof of a wallet payment (pure: takes a `getTransaction` jsonParsed result). A payment
 * counts only when ALL of these hold:
 *   - the transaction exists at `confirmed` or better and did not fail (meta.err null);
 *   - the linked wallet signed it;
 *   - one top-level SPL Memo is exactly `spoils:pay:<intentId>`;
 *   - for every split there is exactly one top-level TransferChecked of the SPOILS mint (6 decimals)
 *     from the linked wallet (authority) to the receiver's associated token account, of exactly the
 *     split's base amount;
 *   - the receivers' token balance deltas (meta pre/post token balances) equal those amounts.
 * Signature reuse is the ledger's job (unique signature in spoils_payments).
 */
import { MEMO_PROGRAM, TOKEN_PROGRAM } from "./config";
import { ataAddress } from "./tx";

export interface ExpectedPayment {
  intentId: string;
  /** The memo text (spoils:pay:<intentId>). */
  memo: string;
  /** The player's linked wallet (signer + token authority). */
  payer: string;
  mint: string;
  decimals: number;
  legs: ReadonlyArray<{ wallet: string; amount: bigint }>;
}

export type VerifyCode =
  | "not_found"
  | "tx_failed"
  | "signer_not_linked"
  | "missing_memo"
  | "wrong_memo"
  | "wrong_mint"
  | "wrong_amount"
  | "wrong_destination"
  | "missing_transfer";

export type VerifyResult =
  | { ok: true; slot: number; blockTime: number | null }
  | { ok: false; code: VerifyCode; message: string };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const fail = (code: VerifyCode, message: string): VerifyResult => ({ ok: false, code, message });

interface Transfer {
  mint: string | null;
  destination: string | null;
  authority: string | null;
  amount: string | null;
  decimals: number | null;
}

function accountKeyList(message: Obj | null): Array<{ pubkey: string; signer: boolean }> {
  return arr(message?.accountKeys).map((k) => {
    if (typeof k === "string") return { pubkey: k, signer: false };
    const o = obj(k);
    return { pubkey: String(o?.pubkey ?? ""), signer: o?.signer === true };
  });
}

/** Token balance of `account` (by its account index) in a pre/post list, in base units (0 when absent). */
function balanceOf(list: unknown, index: number, mint: string): bigint {
  for (const b of arr(list)) {
    const o = obj(b);
    if (!o || Number(o.accountIndex) !== index || o.mint !== mint) continue;
    const amount = obj(o.uiTokenAmount)?.amount;
    if (typeof amount === "string" && /^\d{1,30}$/.test(amount)) return BigInt(amount);
  }
  return 0n;
}

export function verifyPaymentTx(raw: unknown, exp: ExpectedPayment): VerifyResult {
  const tx = obj(raw);
  if (!tx) return fail("not_found", "The payment transaction is not on chain yet.");
  const meta = obj(tx.meta);
  if (!meta || (meta.err !== null && meta.err !== undefined)) return fail("tx_failed", "The payment transaction failed on chain.");
  const message = obj(obj(tx.transaction)?.message);
  const keys = accountKeyList(message);
  if (!keys.some((k) => k.pubkey === exp.payer && k.signer)) {
    return fail("signer_not_linked", "The payment was not signed by your linked wallet.");
  }

  const ixs = arr(message?.instructions).map(obj).filter((x): x is Obj => x !== null);

  // Memo: exactly one memo of ours, with this intent's id.
  const memos = ixs
    .filter((ix) => ix.programId === MEMO_PROGRAM || ix.program === "spl-memo")
    .map((ix) => (typeof ix.parsed === "string" ? ix.parsed : null));
  const ours = memos.filter((m) => m === exp.memo);
  if (ours.length === 0) {
    return memos.some((m) => m?.startsWith("spoils:pay:"))
      ? fail("wrong_memo", "The payment memo belongs to another purchase.")
      : fail("missing_memo", "The payment has no SPOILS memo.");
  }
  if (memos.filter((m) => m?.startsWith("spoils:pay:")).length > 1) return fail("wrong_memo", "The payment carries more than one SPOILS memo.");

  const transfers: Transfer[] = ixs
    .filter((ix) => ix.programId === TOKEN_PROGRAM && obj(ix.parsed)?.type === "transferChecked")
    .map((ix) => {
      const info = obj(obj(ix.parsed)?.info);
      const ta = obj(info?.tokenAmount);
      return {
        mint: typeof info?.mint === "string" ? info.mint : null,
        destination: typeof info?.destination === "string" ? info.destination : null,
        authority: typeof info?.authority === "string" ? info.authority : typeof info?.multisigAuthority === "string" ? info.multisigAuthority : null,
        amount: typeof ta?.amount === "string" ? ta.amount : null,
        decimals: typeof ta?.decimals === "number" ? ta.decimals : null,
      };
    });
  const fromPayer = transfers.filter((t) => t.authority === exp.payer);
  if (fromPayer.length > 0 && fromPayer.every((t) => t.mint !== exp.mint)) {
    return fail("wrong_mint", "The payment sent another token instead of SPOILS.");
  }

  const legAtas = new Set(exp.legs.map((l) => ataAddress(l.wallet, exp.mint).toBase58()));
  for (const leg of exp.legs) {
    const ata = ataAddress(leg.wallet, exp.mint).toBase58();
    const toLeg = transfers.filter((t) => t.destination === ata);
    if (toLeg.length === 0) {
      return fromPayer.some((t) => t.mint === exp.mint && t.amount === leg.amount.toString() && !legAtas.has(t.destination ?? ""))
        ? fail("wrong_destination", "The payment went to the wrong account.")
        : fail("missing_transfer", "A part of the payment is missing.");
    }
    if (toLeg.length > 1) return fail("wrong_amount", "The payment splits do not match the purchase.");
    const t = toLeg[0]!;
    if (t.mint !== exp.mint || t.decimals !== exp.decimals) return fail("wrong_mint", "The payment sent another token instead of SPOILS.");
    if (t.authority !== exp.payer) return fail("signer_not_linked", "The payment was not made from your linked wallet.");
    if (t.amount !== leg.amount.toString()) return fail("wrong_amount", "The payment amount does not match the price.");
    const index = keys.findIndex((k) => k.pubkey === ata);
    if (index < 0) return fail("wrong_destination", "The payment went to the wrong account.");
    const delta = balanceOf(meta.postTokenBalances, index, exp.mint) - balanceOf(meta.preTokenBalances, index, exp.mint);
    if (delta !== leg.amount) return fail("wrong_amount", "The received amount does not match the price.");
  }

  const slot = Number(tx.slot);
  const blockTime = typeof tx.blockTime === "number" ? tx.blockTime : null;
  return { ok: true, slot: Number.isFinite(slot) ? slot : 0, blockTime };
}
