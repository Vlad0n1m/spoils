"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import type { Wallet } from "@wallet-standard/base";
import { signingWallets } from "@/components/onchain/sign";
import { api } from "@/components/lobby/use-lobby";
import { idosClientSession } from "@/lib/idos/client-session";
import { SPOILS_TRADE_URL } from "@/lib/edition";
import type { IntentDto } from "@/lib/spoils-pay/ledger";
import { payIntent, type PayOutcome } from "./pay-client";

/**
 * Pays one SPOILS payment intent (lib/spoils-pay) from the lobby, for features that sell for SPOILS
 * (guild designs and the workshop print; guild founding and the season pass until the 21.10 pivot). Inside the iDos client: from the iDos balance (pay-client.ts
 * payIntent with the session ticket). On spoils.gg and Android: the linked wallet signs one transaction
 * (mainnet). Shows the amount, a wallet picker when several can sign, the stage, errors with the way
 * out (link a wallet, where to get SPOILS: the token's iDos page). No <form> (the iDos iframe has no allow-forms).
 */

interface WalletInfo {
  wallet: string | null;
  spoils: string | null;
  payEnabled: boolean;
}

const fmt = (s: string | null | undefined) => (s ? Number(s).toLocaleString("en-US", { maximumFractionDigits: 0 }) : "—");
const usd = (cents: number | null) => (cents === null ? "" : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`);

export function PayBox({
  intent,
  label,
  onDone,
  onCancel,
  className,
}: {
  intent: IntentDto;
  /** What is being bought, e.g. "Found [SPL] Spoils Crew". */
  label: string;
  /** Paid: granted (delivered) or paid (on record, delivery retried). */
  onDone: (r: PayOutcome) => void;
  onCancel?: () => void;
  className?: string;
}) {
  const [idos] = useState(() => idosClientSession());
  const [info, setInfo] = useState<WalletInfo | null>(null);
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [walletName, setWalletName] = useState<string | null>(null);
  const [stage, setStage] = useState<null | "starting" | "signing" | "sending" | "confirming">(null);
  const [err, setErr] = useState<{ text: string; code?: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const box = useRef<HTMLDivElement>(null);
  // Focus the box when it appears: a paged panel turns to the page that holds it.
  useEffect(() => {
    box.current?.focus({ preventScroll: true });
  }, [intent.id]);

  const loadInfo = useCallback(async () => {
    try {
      setInfo(await api<WalletInfo>("/api/spoils/wallet"));
    } catch {
      setInfo({ wallet: null, spoils: null, payEnabled: true });
    }
  }, []);
  useEffect(() => {
    if (idos) return;
    void loadInfo();
    const refresh = () => {
      const ws = signingWallets();
      setWallets(ws);
      setWalletName((cur) => cur ?? ws[0]?.name ?? null);
    };
    refresh();
    const t = window.setInterval(refresh, 1500);
    return () => window.clearInterval(t);
  }, [idos, loadInfo]);
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const expired = intent.status === "pending" && intent.expiresAt <= now && stage === null;
  const linked = info?.wallet ?? null;
  const wallet = wallets.find((w) => w.name === walletName) ?? null;
  const left = Math.max(0, Math.ceil((intent.expiresAt - now) / 1000));

  const pay = async () => {
    if (stage) return;
    setErr(null);
    setStage("starting");
    try {
      const r = await payIntent(intent.id, {
        idos,
        wallet,
        linked,
        onStage: (s) => setStage(s),
      });
      if (r.status === "pending") {
        setErr({ text: "The payment is still confirming. Check again in a minute — nothing is charged twice." });
      } else if (r.status === "refund_owed") {
        setErr({ text: r.message ?? "The payment did not go through completely. It will be refunded." });
      } else {
        onDone(r);
      }
    } catch (e) {
      const code = (e as { code?: string })?.code;
      setErr({ text: e instanceof Error ? e.message : "The payment failed. Nothing was charged.", code });
    } finally {
      setStage(null);
    }
  };

  const busyText =
    stage === "starting"
      ? "Preparing…"
      : stage === "signing"
        ? `Approve in ${wallet?.name ?? "your wallet"}…`
        : stage === "sending"
          ? "Sending…"
          : stage === "confirming"
            ? "Confirming on Solana…"
            : null;
  const noWallet = !idos && info !== null && !linked;
  const short = err?.code === "insufficient_spoils" || err?.code === "idos_failed";

  return (
    <div ref={box} tabIndex={-1} className={clsx("flex flex-col gap-2 rounded-xl border-2 border-zooa-lime/60 bg-zooa-lime/[0.07] p-3 outline-none", className)}>
      <p className="font-body text-sm text-white">
        {label}: <b className="tabular-nums text-zooa-lime">{fmt(intent.spoils)} SPOILS</b>
        {intent.usdCents !== null && <span className="text-white/70"> ({usd(intent.usdCents)} at the current price)</span>}
      </p>
      <p className="font-body text-xs text-white/65">
        {idos ? "Paid from your iDos SPOILS balance." : linked ? `Paid from your linked wallet ${linked.slice(0, 4)}…${linked.slice(-4)} (Solana mainnet).` : ""}
        {intent.status === "pending" && !expired && <span className="tabular-nums"> Price held for {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}.</span>}
      </p>
      {noWallet && (
        <p className="font-body text-sm text-amber-200">
          Link a Solana wallet to pay with SPOILS.{" "}
          <Link href="/wallet" className="text-sky-300 underline">
            Connect wallet
          </Link>
        </p>
      )}
      {!idos && linked && info && !info.payEnabled && <p className="font-body text-sm text-amber-200">Wallet payments are switched off right now. Try again later.</p>}
      {!idos && linked && wallets.length > 1 && (
        <label className="font-body flex items-center gap-2 text-xs text-white/80">
          Wallet
          <select value={walletName ?? ""} onChange={(e) => setWalletName(e.target.value)} className="min-h-9 rounded-lg border-2 border-black bg-white px-2 text-sm text-black">
            {wallets.map((w) => (
              <option key={w.name} value={w.name}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {expired ? (
          <span className="font-body text-sm text-amber-200">This price expired. Start again for a fresh one.</span>
        ) : (
          <button
            type="button"
            onClick={() => void pay()}
            disabled={stage !== null || noWallet || (!idos && info !== null && !info.payEnabled)}
            className="font-body inline-flex min-h-11 items-center justify-center rounded-xl border-[3px] border-black bg-zooa-lime px-4 text-sm font-bold text-black shadow-[0_3px_0_#000] active:translate-y-[2px] active:shadow-[0_1px_0_#000] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {busyText ?? `Pay ${fmt(intent.spoils)} SPOILS`}
          </button>
        )}
        {onCancel && stage === null && (
          <button
            type="button"
            onClick={onCancel}
            className="font-body inline-flex min-h-11 items-center justify-center rounded-xl border-[3px] border-black bg-white px-3 text-sm font-bold text-black shadow-[0_3px_0_#000]"
          >
            {expired ? "Close" : "Not now"}
          </button>
        )}
      </div>
      {err && (
        <p className="font-body text-sm text-rose-300" role="alert">
          {err.text}{" "}
          {short && (
            <a href={SPOILS_TRADE_URL} target="_blank" rel="noopener noreferrer" className="text-sky-300 underline">
              Get SPOILS ↗
            </a>
          )}
        </p>
      )}
    </div>
  );
}

/** Loads an intent by id (GET /api/spoils/pay/<id>) — for a payment started earlier. */
export function useIntent(id: string | null): { intent: IntentDto | null; reload: () => Promise<void> } {
  const [intent, setIntent] = useState<IntentDto | null>(null);
  const reload = useCallback(async () => {
    if (!id) return setIntent(null);
    try {
      setIntent((await api<{ intent: IntentDto }>(`/api/spoils/pay/${encodeURIComponent(id)}`)).intent);
    } catch {
      setIntent(null);
    }
  }, [id]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { intent, reload };
}
