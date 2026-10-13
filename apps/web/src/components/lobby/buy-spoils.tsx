"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import type { Wallet } from "@wallet-standard/base";
import { signPrepared, signingWallets } from "@/components/onchain/sign";
import { MAINNET_CHAIN } from "@/components/spoils-pay/pay-client";
import { useInIdosClient } from "@/components/menu/use-idos-frame";
import { SPOILS_TRADE_URL } from "@/lib/edition";
import { useLobby } from "@/lib/lobby/lobby-context";
import { api } from "./use-lobby";

/**
 * Shop · SPOILS on spoils.gg and Android: the linked wallet's SPOILS (and SOL) balance on mainnet and
 * "Buy SPOILS" — SOL → SPOILS through Jupiter (lib/spoils-pay/swap.ts). The server builds the swap for
 * the linked wallet, the wallet signs it (Phantom / Solflare / Backpack, or Seed Vault through the
 * Mobile Wallet Adapter), the server relays it. Inside the iDos frame wallets are blocked
 * (WALLET_USE_SITE_PANEL): a link to the SPOILS page of the iDos wallet instead. No <form> anywhere
 * (the iDos iframe has no allow-forms).
 */

interface WalletInfo {
  wallet: string | null;
  spoils: string | null;
  sol: string | null;
  payEnabled: boolean;
}

interface Quote {
  out: string;
  minOut: string;
  priceImpactPct: number;
  route: string[];
}

const PRESETS = ["0.05", "0.1", "0.25", "0.5"] as const;
const LAMPORTS = 1_000_000_000;

function toLamports(sol: string): number | null {
  const m = /^(\d{1,2})(?:[.,](\d{1,9}))?$/.exec(sol.trim());
  if (!m) return null;
  const v = Number(m[1]) * LAMPORTS + Number((m[2] ?? "").padEnd(9, "0") || "0");
  return v >= 1_000_000 && v <= 5 * LAMPORTS ? v : null;
}

const fmt = (s: string | null) => (s === null ? "—" : Number(s).toLocaleString("en-US", { maximumFractionDigits: 2 }));
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export function BuySpoils() {
  const inIdos = useInIdosClient();
  const { user } = useLobby();
  const [info, setInfo] = useState<WalletInfo | null>(null);
  const [infoErr, setInfoErr] = useState<string | null>(null);
  const [amount, setAmount] = useState<string>("0.1");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [walletName, setWalletName] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "building" | "signing" | "sending">(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; sig?: string } | null>(null);
  const quoteSeq = useRef(0);

  const loadInfo = useCallback(async () => {
    try {
      setInfo(await api<WalletInfo>("/api/spoils/wallet"));
      setInfoErr(null);
    } catch (e) {
      setInfoErr(e instanceof Error ? e.message : "Could not read your wallet.");
    }
  }, []);

  useEffect(() => {
    if (inIdos || !user) return;
    void loadInfo();
  }, [inIdos, user, loadInfo]);

  useEffect(() => {
    if (inIdos) return;
    const refresh = () => {
      const ws = signingWallets();
      setWallets(ws);
      setWalletName((cur) => cur ?? ws[0]?.name ?? null);
    };
    refresh();
    const t = window.setInterval(refresh, 1500);
    return () => window.clearInterval(t);
  }, [inIdos]);

  const lamports = toLamports(amount);

  // Live quote, debounced; display only (the build step re-quotes).
  useEffect(() => {
    if (inIdos || lamports === null) {
      setQuote(null);
      return;
    }
    const my = ++quoteSeq.current;
    const t = window.setTimeout(async () => {
      try {
        const q = await api<Quote>(`/api/spoils/swap/quote?lamports=${lamports}`);
        if (my === quoteSeq.current) {
          setQuote(q);
          setQuoteErr(null);
        }
      } catch (e) {
        if (my === quoteSeq.current) {
          setQuote(null);
          setQuoteErr(e instanceof Error ? e.message : "No price right now.");
        }
      }
    }, 350);
    return () => window.clearTimeout(t);
  }, [lamports, inIdos]);

  if (inIdos) {
    return (
      <div className="mx-auto flex w-full max-w-xl flex-col gap-3">
        <section className="toon-panel flex flex-col gap-3 bg-[#161b28]/95 p-5">
          <h2 className="toon-text-thin text-2xl tracking-wide text-zooa-lime">Buy SPOILS</h2>
          <p className="font-body text-sm leading-relaxed text-white/80">
            Inside iDos Games your SPOILS live in the iDos wallet. Buy or deposit them there, then spend them in the game.
          </p>
          <a href={SPOILS_TRADE_URL} target="_blank" rel="noopener noreferrer" className="toon-btn min-h-11 px-4 text-base">
            <span className="optical-center">Open the iDos wallet ↗</span>
          </a>
        </section>
      </div>
    );
  }

  const linked = info?.wallet ?? null;
  const wallet = wallets.find((w) => w.name === walletName) ?? null;

  const buy = async () => {
    if (!linked || lamports === null) return;
    if (!wallet) return setMsg({ ok: false, text: "No wallet that can sign transactions found on this device." });
    setMsg(null);
    setBusy("building");
    try {
      const b = await api<{ tx: string; token: string; out: string; minOut: string }>("/api/spoils/swap/build", { body: { lamports } });
      setBusy("signing");
      const signed = await signPrepared(wallet, linked, b.tx, MAINNET_CHAIN);
      setBusy("sending");
      const r = await api<{ signature: string }>("/api/spoils/swap/send", { body: { tx: signed, token: b.token } });
      setMsg({ ok: true, text: `Swap sent: about ${fmt(b.out)} SPOILS (at least ${fmt(b.minOut)}). Your balance updates in a few seconds.`, sig: r.signature });
      for (const ms of [4_000, 8_000, 15_000]) window.setTimeout(() => void loadInfo(), ms);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "The swap failed. Nothing was spent." });
    } finally {
      setBusy(null);
    }
  };

  const busyText = busy === "building" ? "Preparing…" : busy === "signing" ? `Approve in ${wallet?.name ?? "your wallet"}…` : busy === "sending" ? "Sending…" : null;

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col gap-3 overflow-y-auto land:grid land:grid-cols-[minmax(13rem,1fr)_minmax(0,1.6fr)] land:gap-4 short:!gap-2">
      <section className="toon-panel flex shrink-0 flex-col gap-2 bg-[#161b28]/95 p-5 land:self-start short:p-3">
        <p className="text-xs uppercase tracking-[0.12em] text-white/70">Wallet SPOILS</p>
        <p className="toon-text-thin text-4xl tabular-nums tracking-wide text-zooa-lime short:text-3xl">{linked ? fmt(info?.spoils ?? null) : "—"}</p>
        {linked ? (
          <p className="font-body text-xs text-white/70">
            {short(linked)} · {info?.sol ?? "—"}{" "}
            <button type="button" onClick={() => void loadInfo()} className="ml-1 underline decoration-white/40 hover:text-white">
              Refresh
            </button>
          </p>
        ) : info ? (
          <p className="font-body text-sm text-white/80">
            Link a Solana wallet to buy and spend SPOILS.{" "}
            <Link href="/wallet" className="text-sky-300 underline">
              Connect wallet
            </Link>
          </p>
        ) : null}
        {infoErr && <p className="font-body text-xs text-rose-300">{infoErr}</p>}
        <p className="font-body text-xs leading-relaxed text-white/60">
          SPOILS is the game&apos;s token on Solana. What players spend in the game also fills the season prize pool.
        </p>
      </section>

      <section className="toon-panel flex flex-col gap-3 bg-[#1b2234]/95 p-5 short:gap-2 short:p-3">
        <header>
          <h2 className="toon-text-thin text-2xl tracking-wide text-zooa-lime short:text-xl">Buy SPOILS</h2>
          <p className="font-body text-sm text-white/75">Swap SOL for SPOILS through Jupiter. You sign it in your wallet; the game never holds your funds.</p>
        </header>

        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Amount of SOL">
          {PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setAmount(p)}
              className={clsx("min-h-10 rounded-full border-2 border-black px-3 text-sm tabular-nums", amount === p ? "bg-zooa-lime text-black" : "bg-white/10 text-white")}
            >
              {p} SOL
            </button>
          ))}
          <label className="font-body flex items-center gap-2 text-sm text-white/80">
            <span className="sr-only">Custom amount in SOL</span>
            <input
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value.slice(0, 12))}
              onKeyDown={(e) => {
                if (e.key === "Enter") void buy();
              }}
              className="h-10 w-24 rounded-lg border-2 border-black bg-black/40 px-2 tabular-nums text-white"
              aria-invalid={lamports === null}
            />
            SOL
          </label>
        </div>

        <p className="font-body min-h-[2.5rem] text-sm tabular-nums text-white/85" aria-live="polite">
          {lamports === null ? (
            <span className="text-rose-300">Enter between 0.001 and 5 SOL.</span>
          ) : quote ? (
            <>
              ≈ <b className="text-zooa-lime">{fmt(quote.out)} SPOILS</b>
              <span className="text-white/60">
                {" "}
                · at least {fmt(quote.minOut)} · price impact {quote.priceImpactPct.toFixed(2)}%{quote.route.length ? ` · ${quote.route.join(" → ")}` : ""}
              </span>
            </>
          ) : quoteErr ? (
            <span className="text-rose-300">{quoteErr}</span>
          ) : (
            <span className="text-white/60">Getting a price…</span>
          )}
        </p>

        {linked && wallets.length > 1 && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-body text-white/70">Sign with:</span>
            {wallets.map((w) => (
              <button
                key={w.name}
                type="button"
                onClick={() => setWalletName(w.name)}
                className={clsx("rounded-full border-2 border-black px-3 py-1 text-xs", walletName === w.name ? "bg-zooa-lime text-black" : "bg-white/10 text-white")}
              >
                {w.name}
              </button>
            ))}
          </div>
        )}
        {linked && wallets.length === 0 && <p className="font-body text-xs text-white/60">No wallet found on this device (install Phantom or Solflare).</p>}

        <button
          type="button"
          onClick={() => void buy()}
          disabled={!linked || !wallet || lamports === null || !quote || busy !== null}
          className="toon-btn min-h-11 px-4 text-base"
        >
          <span className="optical-center">{busyText ?? (lamports !== null ? `Buy with ${amount} SOL` : "Buy SPOILS")}</span>
        </button>

        {msg && (
          <p role="status" className={clsx("font-body text-sm", msg.ok ? "text-zooa-lime" : "text-rose-300")}>
            {msg.text}{" "}
            {msg.sig && (
              <a href={`https://solscan.io/tx/${msg.sig}`} target="_blank" rel="noopener noreferrer" className="underline">
                View on Solscan
              </a>
            )}
          </p>
        )}
      </section>
    </div>
  );
}
