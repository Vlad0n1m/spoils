"use client";

import { useEffect, useId, useState } from "react";
import { templateKey, templateRefPriced } from "@extract/shared";
import type { HistoryResponse, MarketConfigDto, StashItemDto } from "@/lib/lobby/api-types";
import { formatPrice, parsePrice, saleBreakdown } from "@/lib/market/config";
import { templateLabel } from "@/lib/market/templates";
import { describeItem, fmtCr } from "@/lib/items-ui";
import { onEnterKey } from "@/lib/enter-key";
import { ItemCard } from "./item-card";
import { api } from "./use-lobby";

/**
 * Sell dialog (economy memo §7): fixed CR price, with the fee breakdown
 * (seller fee in CR + non-refundable CR listing fee), the price index and allowed band
 * when the template has enough trades, and the last sales of that template as a reference.
 */
export function ListDialog({
  item,
  market,
  credits,
  onClose,
  onListed,
}: {
  item: StashItemDto;
  market: MarketConfigDto;
  credits: number;
  onClose: () => void;
  onListed: () => void;
}) {
  const id = useId();
  const template = templateKey({ def: item.def, rarity: item.rarity });
  const [text, setText] = useState("");
  const [hist, setHist] = useState<HistoryResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = describeItem({ def: item.def, rarity: item.rarity });
  const feeCr = market.listingFeeCr[Math.max(0, Math.min(3, item.rarity))] ?? 0;

  useEffect(() => {
    if (!template) return;
    let live = true;
    api<HistoryResponse>(`/api/market/history?template=${encodeURIComponent(template)}`)
      .then((h) => live && setHist(h))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [template]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const price = parsePrice(text);
  const br = price ? saleBreakdown(price, market.feeBps) : null;
  const band = hist?.band;
  // The game's own price caps every lot of a def the traders sell (the band already includes it).
  const traderCap = hist?.traderCap ? BigInt(hist.traderCap) : null;
  const aboveTrader = price !== null && traderCap !== null && price > traderCap;
  const outOfBand = price !== null && band ? price < BigInt(band.min) || (band.max !== null && price > BigInt(band.max)) : false;
  const canAffordFee = credits >= feeCr;

  const canList = price !== null && !busy && !outOfBand && !aboveTrader && canAffordFee;
  const submit = async () => {
    if (!price || !canList) return;
    setBusy(true);
    setErr(null);
    try {
      await api("/api/market/list", { body: { itemId: item.id, price: price.toString() } });
      onListed();
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : "Listing failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 pl-[max(1rem,var(--safe-l))] pr-[max(1rem,var(--safe-r))]" role="dialog" aria-modal="true" aria-labelledby={`${id}-t`} onClick={onClose}>
      {/* Landscape phones: two columns (item and price | breakdown and buttons), so it fits the height;
          the faded scroll is only a fallback (e.g. under an on-screen keyboard). No <form>: the iDos
          frame drops form submits (lib/enter-key.ts), so List for sale and Enter call submit. */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="toon-panel scroll-fade max-h-[92dvh] w-full max-w-md overflow-y-auto bg-[#161b28] p-6 short:grid short:max-w-3xl short:grid-cols-2 short:gap-x-5 short:p-4"
      >
        <div>
        <div className="flex items-center gap-4">
          <ItemCard def={item.def} rarity={item.rarity} dur={item.dur} size="lg" />
          <div className="min-w-0">
            <h2 id={`${id}-t`} className="toon-text-thin truncate text-2xl tracking-wide text-white">
              Sell {d.name}
            </h2>
            <p className="text-xs lg:text-[0.8125rem] uppercase tracking-wider" style={{ color: d.color }}>
              {d.rarityName} · {Math.round(item.dur)}% durability
            </p>
          </div>
        </div>

        <label htmlFor={`${id}-p`} className="mt-6 short:mt-4 block text-xs lg:text-[0.8125rem] uppercase tracking-[0.12em] text-white/75">
          Price ({market.currency})
        </label>
        <div className="mt-2 flex items-center gap-2">
          <input
            id={`${id}-p`}
            autoFocus
            inputMode="numeric"
            autoComplete="off"
            placeholder="0"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onEnterKey(() => void submit())}
            enterKeyHint="done"
            className="w-full rounded-2xl border-[3px] border-black bg-white px-4 py-3 text-xl tabular-nums text-black placeholder:text-black/30 focus:outline-none focus:ring-4 focus:ring-zooa-lime/60"
          />
          <span className="text-lg text-white/70">{market.currency}</span>
        </div>
        {text && !price && <p className="font-body mt-1 text-sm text-rose-300">Enter a whole number of CR, like 1500.</p>}
        </div>

        <div>
        <dl className="font-body mt-5 short:mt-0 grid grid-cols-[1fr_auto] gap-y-1.5 rounded-2xl border-2 border-black bg-black/30 p-4 text-sm">
          <dt className="text-white/75">Buyer pays</dt>
          <dd className="text-right tabular-nums text-white">{price ? formatPrice(price) : "—"}</dd>
          <dt className="text-white/75">Market fee ({(market.feeBps / 100).toFixed(market.feeBps % 100 ? 1 : 0)}%)</dt>
          <dd className="text-right tabular-nums text-white/80">{br ? `− ${formatPrice(br.fee)}` : "—"}</dd>
          <dt className="font-semibold text-white">You receive</dt>
          <dd className="text-right font-semibold tabular-nums text-zooa-lime">{br ? formatPrice(br.net) : "—"}</dd>
          <dt className="mt-2 text-white/75">Listing fee (not refunded)</dt>
          <dd className={canAffordFee ? "mt-2 text-right tabular-nums text-amber-300" : "mt-2 text-right tabular-nums text-rose-300"}>{fmtCr(feeCr)}</dd>
        </dl>

        {template && (
          <div className="font-body mt-4 text-sm text-white/75">
            <p>
              <span className="text-white/70">{templateLabel(template)}: </span>
              {hist?.index ? (
                <>
                  index <span className="tabular-nums text-white">{formatPrice(hist.index)}</span>
                  {band && (
                    <>
                      {" "}
                      · allowed {formatPrice(band.min)} – {band.max ? formatPrice(band.max) : "∞"}
                    </>
                  )}
                </>
              ) : traderCap !== null ? (
                `no price index yet — any price up to ${formatPrice(traderCap)}.`
              ) : !templateRefPriced(template) ? (
                "new item — no reference price yet, any price goes."
              ) : (
                "no price index yet — any price goes."
              )}
            </p>
            {hist && hist.trades.length > 0 && (
              <p className="mt-1 text-white/70">
                Last sales: {hist.trades.slice(0, 5).map((t) => `${formatPrice(t.price)} (${Math.round(t.dur)}%)`).join(" · ")}
              </p>
            )}
          </div>
        )}
        {traderCap !== null && (
          <p className="font-body mt-2 text-sm text-white/75">
            Max price <span className="tabular-nums text-amber-300">{formatPrice(traderCap)}</span>: the traders&apos; price for this item.
          </p>
        )}
        {aboveTrader ? (
          <p className="font-body mt-2 text-sm text-rose-300">A lot can&apos;t ask more than the traders&apos; price.</p>
        ) : (
          outOfBand && <p className="font-body mt-2 text-sm text-rose-300">That price is outside the allowed band.</p>
        )}
        {err && (
          <p className="font-body mt-3 text-sm font-semibold text-rose-300" role="alert">
            {err}
          </p>
        )}

        <div className="mt-6 flex gap-3 short:mt-4">
          <button type="button" onClick={onClose} className="toon-btn-ghost min-h-12 flex-1 text-base">
            <span className="optical-center">Cancel</span>
          </button>
          <button type="button" onClick={() => void submit()} disabled={!canList} className="toon-btn min-h-12 flex-1 text-lg">
            <span className="optical-center">{busy ? "Listing…" : "List for sale"}</span>
          </button>
        </div>
        </div>
      </div>
    </div>
  );
}
