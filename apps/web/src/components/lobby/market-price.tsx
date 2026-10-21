"use client";

import clsx from "clsx";
import {
  MARKET_CURRENCIES,
  crMarketFee,
  type MarketCurrency,
} from "@extract/shared";
import { fmtCr } from "@/lib/items-ui";
import { formatSpoils } from "@/lib/idos/shop-rules";

/**
 * The market's two currencies (pivot 21.10, lib/p2p/cr.ts): a lot is priced in CR — bought at once from the buyer's
 * credits — or in SPOILS — paid wallet to wallet, shown in dollars at the live rate too. Shared by the gear board
 * (p2p-market.tsx) and the resource lots (p2p-resource-lots.tsx).
 */
export const CURRENCY_LABEL: Readonly<Record<MarketCurrency, string>> = {
  cr: "CR",
  spoils: "SPOILS",
};

/** "≈ $1.20" of a SPOILS amount at `rate` (USD per SPOILS), null without a rate. */
export function usdOf(spoils: number, rate: number | null): string | null {
  if (!rate) return null;
  const v = spoils * rate;
  return `≈ $${v.toFixed(v < 10 ? 2 : 0)}`;
}

/** "1 234 CR" / "12,000 SPOILS". */
export function lotPriceText(price: number, currency: MarketCurrency): string {
  return currency === "cr" ? fmtCr(price) : `${formatSpoils(price)} SPOILS`;
}

/** What the seller receives of `price` after the market fee (`feeBps`; CR rounds the fee down, crMarketFee). */
export function sellerGets(
  price: number,
  currency: MarketCurrency,
  feeBps: number,
): number {
  return currency === "cr"
    ? price - crMarketFee(price)
    : price - (price * feeBps) / 10_000;
}

/** A lot's price on the board: CR in amber, SPOILS in lime with its dollars under it. */
export function LotPrice({
  price,
  currency,
  rate,
  className,
}: {
  price: number;
  currency: MarketCurrency;
  rate: number | null;
  className?: string;
}) {
  if (currency === "cr") {
    return (
      <p
        className={clsx(
          "toon-text-thin tabular-nums tracking-wide text-amber-300",
          className,
        )}
      >
        {fmtCr(price).replace(/ CR$/, "")}{" "}
        <span className="text-xs text-white/60">CR</span>
      </p>
    );
  }
  const usd = usdOf(price, rate);
  return (
    <p
      className={clsx(
        "toon-text-thin tabular-nums tracking-wide text-zooa-lime",
        className,
      )}
    >
      {formatSpoils(price)}{" "}
      <span className="text-xs text-white/60">SPOILS</span>
      {usd && (
        <span className="font-body block text-[0.6875rem] text-white/55">
          {usd}
        </span>
      )}
    </p>
  );
}

/** CR | SPOILS segmented choice of the sell windows; `spoilsOff` — why SPOILS cannot be picked now (no wallet, iDos). */
export function CurrencyToggle({
  value,
  onChange,
  spoilsOff,
}: {
  value: MarketCurrency;
  onChange: (c: MarketCurrency) => void;
  spoilsOff?: string | null;
}) {
  return (
    <div className="mt-2 flex gap-2" role="radiogroup" aria-label="Currency">
      {MARKET_CURRENCIES.map((c) => {
        const off = c === "spoils" && Boolean(spoilsOff);
        return (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={value === c}
            disabled={off}
            title={off ? (spoilsOff ?? undefined) : undefined}
            onClick={() => onChange(c)}
            className={clsx(
              "min-h-11 flex-1 rounded-xl border-[3px] border-black text-sm font-bold tracking-wide shadow-[0_3px_0_#000] disabled:cursor-not-allowed disabled:opacity-50",
              value === c
                ? c === "cr"
                  ? "bg-amber-300 text-black"
                  : "bg-zooa-lime text-black"
                : "bg-black/30 text-white/80",
            )}
          >
            {c === "cr" ? "CR" : "SPOILS"}
          </button>
        );
      })}
    </div>
  );
}
