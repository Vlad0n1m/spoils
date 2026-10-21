"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { cosmeticDef } from "@extract/shared";
import { Paged, Segmented } from "@/components/paged";
import { useSpoilsPayer } from "@/components/spoils-pay/use-spoils-payer";
import { formatSpoils, formatUsdCents } from "@/lib/idos/shop-rules";
import { SPOILS_TRADE_URL } from "@/lib/edition";
import { rarityHex, rarityName } from "@/lib/items-ui";
import type { StoreQuote, StoreQuotes } from "@/lib/store/store";
import type { IntentDto } from "@/lib/spoils-pay/ledger";
import { api, ApiCallError, newRequestId } from "./use-lobby";

/** Quotes follow the token price (the server caches it for 60 s). */
const REFRESH_MS = 60_000;

type Section = "gear" | "kit" | "cosmetic";
const SECTIONS: ReadonlyArray<{ id: Section; label: string }> = [
  { id: "gear", label: "Gear" },
  { id: "kit", label: "Starter packs" },
  { id: "cosmetic", label: "Cosmetics" },
];

/** Errors after which the same purchase can be continued with the same request id (nothing decided yet). */
const KEEP_REQUEST = new Set(["idos_unavailable", "in_progress", "chain_error", "rate_limited"]);

/**
 * Shop · Store (economy v2, lib/store): gear up to T3, three starter packs (21.10) and cosmetics, priced in dollars
 * and paid in SPOILS at the live rate. Inside the iDos client it pays from the iDos game balance,
 * elsewhere from the linked wallet (one SPL transaction signed in the wallet). A purchase is a payment
 * intent (POST /api/store/buy) paid through the SPOILS rails; the item lands in the stash once paid.
 * Store gear is trade-locked for a few raids. No <form> (the iDos iframe has no allow-forms).
 */
export function StoreTab({ registered, onDelivered }: { registered: boolean; onDelivered: () => void }) {
  const payer = useSpoilsPayer();
  const [quotes, setQuotes] = useState<StoreQuotes | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [section, setSection] = useState<Section>("gear");
  const [busy, setBusy] = useState<{ id: string; stage: string } | null>(null);
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null);
  const requests = useRef<Record<string, string>>({});

  const refresh = useCallback(async () => {
    try {
      setQuotes(await api<StoreQuotes>("/api/store"));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load the store.");
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = window.setInterval(() => void refresh(), REFRESH_MS);
    return () => window.clearInterval(t);
  }, [refresh]);

  const buy = async (q: StoreQuote) => {
    if (!registered) return;
    const requestId = requests.current[q.id] ?? newRequestId();
    requests.current[q.id] = requestId;
    setBusy({ id: q.id, stage: "Preparing…" });
    setToast(null);
    try {
      const { intent } = await api<{ intent: IntentDto }>("/api/store/buy", { body: { product: q.id, requestId } });
      const r = await payer.pay(intent.id, (s) =>
        setBusy({ id: q.id, stage: s === "signing" ? `Approve in ${payer.walletName ?? "your wallet"}…` : s === "sending" ? "Sending…" : "Confirming…" }),
      );
      if (r.status === "pending") {
        setToast({ ok: true, text: `${q.name}: the payment is still confirming. Press Buy again in a minute to check — you won't pay twice.` });
        return;
      }
      delete requests.current[q.id];
      if (r.status === "granted") setToast({ ok: true, text: `${q.name} is yours${q.section === "cosmetic" ? ": equip it in Rewards." : ": it's in your stash."}` });
      else setToast({ ok: false, text: r.message ?? `${q.name}: paid, the delivery is delayed. It will arrive; the team is notified.` });
      onDelivered();
    } catch (e) {
      if (!(e instanceof ApiCallError && KEEP_REQUEST.has(e.code ?? ""))) delete requests.current[q.id];
      setToast({ ok: false, text: e instanceof Error ? e.message : "Purchase failed. Nothing was charged." });
    } finally {
      setBusy(null);
      void refresh();
      void payer.reload();
    }
  };

  const list = (quotes?.products ?? []).filter((p) => p.section === section);
  const walletMode = payer.via === "wallet";
  const blocked = !registered ? "Register to buy" : walletMode && payer.loaded && !payer.linked ? "Link a wallet to buy" : walletMode && payer.loaded && payer.wallets.length === 0 ? "No wallet on this device" : null;

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col gap-3 land:grid land:grid-cols-[minmax(12rem,1fr)_minmax(0,2.6fr)] land:grid-rows-[minmax(0,1fr)] land:gap-4 short:!gap-2">
      <section className="toon-panel flex shrink-0 flex-col gap-2 bg-[#161b28]/95 p-5 land:self-start short:p-3">
        <p className="text-xs uppercase tracking-[0.12em] text-white/70 lg:text-[0.8125rem]">{walletMode ? "Wallet SPOILS" : "SPOILS balance"}</p>
        <p className="toon-text-thin text-4xl tabular-nums tracking-wide text-zooa-lime short:text-3xl">{payer.balance === null ? "—" : formatSpoils(payer.balance)}</p>
        {walletMode ? (
          registered && payer.loaded && !payer.linked ? (
            <p className="font-body text-sm text-white/80">
              Link a Solana wallet to pay with SPOILS.{" "}
              <Link href="/wallet" className="text-sky-300 underline">
                Connect wallet
              </Link>
            </p>
          ) : null
        ) : (
          <a href={SPOILS_TRADE_URL} target="_blank" rel="noopener noreferrer" className="toon-btn-ghost min-h-10 px-3 text-sm short:min-h-9">
            <span className="optical-center">iDos wallet ↗</span>
          </a>
        )}
        {walletMode && payer.linked && payer.wallets.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="font-body text-white/70">Pay with:</span>
            {payer.wallets.map((w) => (
              <button
                key={w.name}
                type="button"
                onClick={() => payer.setWalletName(w.name)}
                className={clsx("rounded-full border-2 border-black px-2.5 py-0.5", payer.walletName === w.name ? "bg-zooa-lime text-black" : "bg-white/10 text-white")}
              >
                {w.name}
              </button>
            ))}
          </div>
        )}
        <p className="font-body text-xs leading-relaxed text-white/60 short:hidden">
          Prices are set in dollars and paid in SPOILS at today&apos;s rate, from your wallet or your iDos balance.
          {quotes ? ` Store gear is trade-locked for ${quotes.lockRaids} raids and is lost on death like any gear.` : ""}
        </p>
      </section>

      <section className="toon-panel flex min-h-0 flex-1 flex-col bg-[#1b2234]/95 p-5 short:p-3">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <h2 className="toon-text-thin text-2xl tracking-wide text-zooa-lime short:text-xl">Store</h2>
          <Segmented options={SECTIONS} value={section} onChange={setSection} label="Store sections" />
        </header>
        {err && !quotes && (
          <p role="alert" className="font-body mt-3 text-sm text-rose-300">
            {err}
          </p>
        )}
        {quotes?.priceMoving && (
          <p role="status" className="font-body mt-2 shrink-0 text-sm text-amber-300">
            {quotes.pausedLabel}
          </p>
        )}
        {quotes && (
          <Paged className="mt-3 short:mt-2" gap={0} minCol={300} maxCols={3} resetKey={section} label="Store pages">
            <ul className="paged-group">
              {list.map((q) => {
                const short = payer.balance !== null && q.spoils !== null && payer.balance < q.spoils;
                const why = !q.onSale ? "Coming soon" : q.owned ? "Owned" : quotes.priceMoving ? quotes.pausedLabel : q.spoils === null ? "No price right now" : blocked;
                return (
                  <li key={q.id} className="flex items-center gap-3 border-b-2 border-black/40 py-2.5 short:py-1.5">
                    <ProductArt q={q} />
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-1.5 text-sm tracking-wide text-white">
                        <span className="truncate">{q.name}</span>
                        {q.tier !== null && <span className="shrink-0 rounded-md border border-black bg-white/15 px-1 text-[0.6875rem] leading-4 text-white/85">T{q.tier}</span>}
                      </p>
                      <p className="font-body truncate text-xs text-white/65 lg:text-[0.8125rem]">{subtitle(q)}</p>
                      <p className="font-body text-xs tabular-nums text-white/85 lg:text-[0.8125rem]">
                        {formatUsdCents(q.usdCents)}
                        {q.partsUsdCents !== null && q.partsUsdCents > q.usdCents && (
                          <span className="text-white/50">
                            {" "}
                            (<s>{formatUsdCents(q.partsUsdCents)}</s> separately)
                          </span>
                        )}
                        {q.spoils !== null && q.onSale && <> · {formatSpoils(q.spoils)} SPOILS</>}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void buy(q)}
                      disabled={Boolean(why) || busy !== null}
                      title={why ?? (short ? "Not enough SPOILS" : undefined)}
                      className="toon-btn ml-auto min-h-10 min-w-[5.5rem] shrink-0 px-3 text-sm [@media(pointer:coarse)]:min-h-11"
                    >
                      <span className="optical-center">{busy?.id === q.id ? "…" : !q.onSale ? "Soon" : q.owned ? "Owned" : "Buy"}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Paged>
        )}
        {(busy || toast || (blocked && registered)) && (
          <p role="status" className={clsx("font-body mt-2 shrink-0 text-sm", busy ? "text-white/80" : toast ? (toast.ok ? "text-zooa-lime" : "text-rose-300") : "text-amber-300")}>
            {busy ? busy.stage : toast ? toast.text : blocked === "No wallet on this device" ? "No wallet to sign with on this device (Phantom, Solflare, Backpack, Seeker)." : null}
          </p>
        )}
      </section>
    </div>
  );
}

function subtitle(q: StoreQuote): string {
  if (q.cat === "weapon" && q.items[0]) { const r = rarityName(q.items[0].rarity); return `${r[0]!.toUpperCase()}${r.slice(1)} · ${q.blurb}`; }
  return q.blurb;
}

function ProductArt({ q }: { q: StoreQuote }) {
  if (q.cat === "color") {
    const hex = cosmeticDef(q.cosmetic)?.hex ?? "#fff";
    return (
      <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border-2 border-black bg-black/40 text-lg font-bold" style={{ color: hex }} aria-hidden>
        Aa
      </span>
    );
  }
  if (!q.icon) {
    return (
      <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border-2 border-dashed border-white/30 text-xl text-white/40" aria-hidden>
        ?
      </span>
    );
  }
  const r = q.items[0]?.rarity ?? 0;
  return (
    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border-2 bg-black/30" style={{ borderColor: rarityHex(r) }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={`/sprites/${q.icon}.png`} alt="" className="h-10 w-10 object-contain" draggable={false} />
    </span>
  );
}
