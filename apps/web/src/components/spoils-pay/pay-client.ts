"use client";

import type { Wallet } from "@wallet-standard/base";
import { api } from "@/components/lobby/use-lobby";
import { signPrepared } from "@/components/onchain/sign";
import type { IdosClientSession } from "@/lib/idos/client-session";
import { idosTicket } from "@/lib/idos/client-session";
import type { ConfirmResult, IntentDto, PreparedPayment } from "@/lib/spoils-pay/ledger";

/**
 * Client side of the SPOILS payment rails, for the features that sell for SPOILS (guild creation,
 * season pass, shop, P2P). Their server route creates the intent (lib/spoils-pay createIntent) and
 * returns its id; the UI then calls payIntent:
 *   - inside the iDos client (an iDos SDK session): POST /api/idos/pay/<id> with the session ticket —
 *     paid from the iDos balance;
 *   - elsewhere: prepare → the linked wallet signs (mainnet) → confirm (the server relays, waits and
 *     verifies on chain), polling while it is still confirming.
 * Errors throw ApiCallError with a player-readable message.
 */

export const MAINNET_CHAIN = "solana:mainnet" as const;

export type PayOutcome = Pick<ConfirmResult, "status" | "intent" | "signature" | "duplicate" | "message">;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function payIntent(
  intentId: string,
  opts: { idos?: IdosClientSession | null; wallet?: Wallet | null; linked?: string | null; onStage?: (s: "signing" | "sending" | "confirming") => void },
): Promise<PayOutcome> {
  const id = encodeURIComponent(intentId);
  if (opts.idos) {
    const ticket = idosTicket(opts.idos);
    if (!ticket) throw new Error("Your iDos session has expired. Reload the game.");
    return api<PayOutcome>(`/api/idos/pay/${id}`, { body: { ticket } });
  }
  if (!opts.linked) throw new Error("Link a Solana wallet first.");
  if (!opts.wallet) throw new Error("No wallet that can sign transactions found on this device.");
  const p = await api<PreparedPayment>(`/api/spoils/pay/${id}/prepare`, { body: {} });
  opts.onStage?.("signing");
  const signedTx = await signPrepared(opts.wallet, opts.linked, p.tx, MAINNET_CHAIN);
  opts.onStage?.("sending");
  let r = await api<PayOutcome>(`/api/spoils/pay/${id}/confirm`, { body: { signedTx } });
  opts.onStage?.("confirming");
  for (let i = 0; r.status === "pending" && i < 30; i++) {
    await sleep(2_000);
    const g = await api<{ intent: IntentDto }>(`/api/spoils/pay/${id}`);
    r = { ...r, intent: g.intent, status: g.intent.status === "pending" ? "pending" : g.intent.status === "granted" ? "granted" : g.intent.status === "refund_owed" ? "refund_owed" : "paid" };
  }
  return r;
}
