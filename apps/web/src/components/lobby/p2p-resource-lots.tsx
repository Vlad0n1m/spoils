"use client";

import { useEffect, useId, useState } from "react";
import clsx from "clsx";
import {
  MARKET,
  RES_MARKET,
  RESOURCE_KEYS,
  RESOURCE_NAME,
  resourceLotLabel,
  resourceLotRuleLabel,
  sellResourceTitle,
  type MarketCurrency,
  type ResourceKey,
} from "@extract/shared";
import type { ResourceLotDto } from "@/lib/p2p/resource-lots";
import type { StashResourceDto } from "@/lib/world/resource-stash";
import type { IntentDto } from "@/lib/spoils-pay/ledger";
import { resourceIcon } from "@/lib/hex-art";
import { formatSpoils } from "@/lib/idos/shop-rules";
import { fmtCr } from "@/lib/items-ui";
import { onEnterKey } from "@/lib/enter-key";
import type { useSpoilsPayer } from "@/components/spoils-pay/use-spoils-payer";
import { Paged } from "@/components/paged";
import {
  CurrencyToggle,
  LotPrice,
  lotPriceText,
  sellerGets,
  usdOf,
} from "./market-price";
import { api, timeLeft, useResource } from "./use-lobby";

/**
 * Shop · Market · Resources (WP-10; docs/HEX_WORLD.md §9.8 «лот 5–100 единиц одного def», lib/p2p/resource-lots.ts): lots of
 * RES_MARKET.LOT_MIN…LOT_MAX units of one resource for CR (bought at once from the buyer's credits) or for SPOILS, on the
 * same rails as gear (the buyer's wallet pays the seller's, plus the market fee; the units move on the verified payment). A bought unit builds a base but never scores
 * (GS P-4 p. 2) — the board says so. p2p-market.tsx mounts the board (the Resources chip), the sell panel and the
 * seller's lots. No <form> (the iDos frame).
 */

interface ResLotsResponse {
  lots: ResourceLotDto[];
  rules: {
    lotMin: number;
    lotMax: number;
    feeBps: number;
    maxActive: number;
    ttlMs: number;
    crPriceMax: number;
  };
  usdPerSpoils: number | null;
}

const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 1 : 0)}%`;
const perBp = (l: Pick<ResourceLotDto, "price" | "bp">) =>
  l.bp > 0 ? l.price / l.bp : l.price;
const fmt2 = (n: number) =>
  n.toLocaleString("en-US", { maximumFractionDigits: 2 });

export const RESOURCE_LOT_NOTE =
  "Bought resources build your guild's base but never score season points.";
const LOT_ORDER_NOTE = "Units that would not score for you go first.";

/** The board of open resource lots (CR lots first, cheapest per BP first) with a resource filter and the buy flow. */
export function ResourceLotsBoard({
  registered,
  inIdos,
  credits,
  refreshKey,
  onBought,
  payer,
}: {
  registered: boolean;
  inIdos: boolean;
  credits: number | null;
  refreshKey: number;
  onBought: () => void;
  payer: ReturnType<typeof useSpoilsPayer>;
}) {
  const [pick, setPick] = useState<ResourceKey | "all">("all");
  const res = useResource<ResLotsResponse>(
    `/api/p2p/res/listings${pick === "all" ? "" : `?resource=${pick}`}`,
  );
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ id: string; stage: string } | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const { reload } = res;
  useEffect(() => {
    if (refreshKey > 0) void reload();
  }, [refreshKey, reload]);
  const now = Date.now();
  const rows = res.data?.lots ?? [];
  const wallet = payer.wallets.find((w) => w.name === payer.walletName) ?? null;
  const rate = res.data?.usdPerSpoils ?? null;
  // A CR lot needs only an account; a SPOILS lot a linked wallet on this device (never inside the iDos client).
  const spoilsCannot = !registered
    ? null
    : inIdos
      ? "Open spoils.gg to pay SPOILS lots"
      : payer.loaded && !payer.linked
        ? "Link a wallet to buy"
        : payer.loaded && !wallet
          ? "No wallet on this device"
          : null;
  const spoilsShown = rows.some((l) => l.currency === "spoils" && !l.mine);
  const hint = spoilsCannot && spoilsShown ? spoilsCannot : null;

  const buyCr = async (l: ResourceLotDto, name: string) => {
    setBusy({ id: l.id, stage: "Buying…" });
    setMsg(null);
    try {
      await api<{ bought: true; credits: number }>("/api/p2p/res/buy", {
        body: { listingId: l.id },
      });
      setMsg({
        ok: true,
        text: `Bought ${name} for ${fmtCr(l.price)}. It's in your stash's Resources.`,
      });
      onBought();
    } catch (e) {
      setMsg({
        ok: false,
        text:
          e instanceof Error
            ? e.message
            : "Purchase failed. Nothing was charged.",
      });
    } finally {
      setBusy(null);
      setConfirm(null);
      void reload();
    }
  };

  const buy = async (l: ResourceLotDto) => {
    const name = resourceLotLabel(l.resource, l.units, l.bp);
    if (l.currency === "cr") return buyCr(l, name);
    setBusy({ id: l.id, stage: "Reserving…" });
    setMsg(null);
    let intent: IntentDto | null = null;
    try {
      intent = (
        await api<{ intent: IntentDto }>("/api/p2p/res/buy", {
          body: { listingId: l.id },
        })
      ).intent;
      const r = await payer.pay(intent.id, (s) =>
        setBusy({
          id: l.id,
          stage:
            s === "signing"
              ? `Approve in ${payer.walletName ?? "your wallet"}…`
              : s === "sending"
                ? "Sending…"
                : "Confirming…",
        }),
      );
      if (r.status === "granted") {
        setMsg({
          ok: true,
          text: `Bought ${name} for ${formatSpoils(l.price)} SPOILS. It's in your stash's Resources.`,
        });
        onBought();
      } else if (r.status === "pending") {
        setMsg({
          ok: true,
          text: `${name}: the payment is still confirming. The lot stays yours; press Buy again in a minute to check.`,
        });
      } else {
        setMsg({
          ok: false,
          text:
            r.message ??
            `${name}: paid, the delivery is delayed. The team is notified.`,
        });
      }
    } catch (e) {
      if (intent)
        await api("/api/p2p/res/release", { body: { listingId: l.id } }).catch(
          () => undefined,
        );
      setMsg({
        ok: false,
        text:
          e instanceof Error
            ? e.message
            : "Purchase failed. Nothing was charged.",
      });
    } finally {
      setBusy(null);
      setConfirm(null);
      void reload();
      void payer.reload();
    }
  };

  return (
    <>
      <div
        className="mt-3 flex shrink-0 flex-wrap items-center gap-1.5 short:mt-1.5"
        role="group"
        aria-label="Resource"
      >
        {(["all", ...RESOURCE_KEYS] as const).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setPick(k)}
            aria-pressed={pick === k}
            className={clsx(
              "rounded-full border-2 border-black px-2.5 py-1 text-xs tracking-wide transition [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-3.5",
              pick === k
                ? "bg-amber-300 text-black shadow-[0_2px_0_#000]"
                : "bg-black/30 text-white/75 hover:text-white",
            )}
          >
            {k === "all" ? "All" : RESOURCE_NAME[k]}
          </button>
        ))}
      </div>
      <p className="font-body mt-2 shrink-0 text-xs text-white/65">
        {RESOURCE_LOT_NOTE}
      </p>
      {(busy || msg || hint) && (
        <p
          role="status"
          className={clsx(
            "font-body mt-2 shrink-0 rounded-xl border-2 border-black px-3 py-2 text-sm font-semibold text-black short:py-1 short:text-xs",
            busy
              ? "bg-white/80"
              : msg
                ? msg.ok
                  ? "bg-zooa-lime"
                  : "bg-rose-300"
                : "bg-amber-200",
          )}
        >
          {busy
            ? busy.stage
            : msg
              ? msg.text
              : hint === "No wallet on this device"
                ? "SPOILS lots: no wallet to sign with on this device (Phantom, Solflare, Backpack, Seeker)."
                : hint === "Open spoils.gg to pay SPOILS lots"
                  ? "CR lots work here; SPOILS lots are paid on spoils.gg."
                  : "SPOILS lots: link a Solana wallet to buy, you pay the seller from it. CR lots need no wallet."}
        </p>
      )}
      {res.error && (
        <p className="font-body mt-4 shrink-0 text-sm text-rose-300">
          {res.error}
        </p>
      )}
      {!res.error && rows.length === 0 && (
        <p className="font-body mt-6 shrink-0 rounded-2xl border-2 border-dashed border-white/15 p-6 text-center text-sm text-white/70">
          {res.loading ? "Loading lots…" : "No resources for sale yet."}
        </p>
      )}
      <Paged
        as="ul"
        className="mt-3 short:mt-2"
        gap={8}
        minCol={340}
        maxCols={2}
        resetKey={pick}
        label="Resource lot pages"
      >
        {rows.map((l) => {
          const isCr = l.currency === "cr";
          const cannot = !registered
            ? "Register to buy"
            : isCr
              ? null
              : spoilsCannot;
          const short = isCr
            ? credits !== null && credits < l.price
            : payer.balance !== null && payer.balance < l.price;
          return (
            <li
              key={l.id}
              className={clsx(
                "grid grid-cols-[auto_1fr_auto] items-center gap-3 rounded-2xl border-2 border-black bg-black/25 p-2.5 pr-3 short:gap-2 short:p-1.5",
                l.mine && "bg-sky-300/10",
              )}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={resourceIcon(l.resource)}
                alt=""
                width={40}
                height={40}
                className="h-10 w-10 object-contain"
              />
              <div className="min-w-0">
                <p className="truncate text-sm tracking-wide text-white">
                  {resourceLotLabel(l.resource, l.units, l.bp)}
                </p>
                <p className="font-body truncate text-xs text-white/70">
                  {fmt2(perBp(l))} {isCr ? "CR" : "SPOILS"} a BP ·{" "}
                  {l.mine ? "you" : l.seller} · {timeLeft(l.expiresAt, now)}{" "}
                  left
                </p>
              </div>
              <div className="flex flex-col items-end gap-1">
                <LotPrice
                  price={l.price}
                  currency={l.currency}
                  rate={rate}
                  className="text-right text-lg"
                />
                {l.mine ? (
                  <span className="text-xs uppercase tracking-wider text-sky-300">
                    Your lot
                  </span>
                ) : !registered ? null : l.reserved ? (
                  <span className="text-xs uppercase tracking-wider text-amber-300">
                    Reserved
                  </span>
                ) : confirm === l.id || l.reservedByMe ? (
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => void buy(l)}
                      disabled={busy !== null || Boolean(cannot)}
                      className="toon-btn min-h-9 px-3 text-sm [@media(pointer:coarse)]:min-h-11"
                    >
                      <span className="optical-center">
                        {busy?.id === l.id
                          ? "…"
                          : l.reservedByMe
                            ? "Pay"
                            : "Confirm"}
                      </span>
                    </button>
                    {!l.reservedByMe && (
                      <button
                        type="button"
                        onClick={() => setConfirm(null)}
                        className="toon-btn-ghost min-h-9 px-3 text-sm [@media(pointer:coarse)]:min-h-11"
                        aria-label="Cancel"
                      >
                        <span className="optical-center">✕</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirm(l.id)}
                    disabled={busy !== null || Boolean(cannot) || short}
                    title={
                      short
                        ? isCr
                          ? "Not enough CR"
                          : "Not enough SPOILS in your wallet"
                        : (cannot ?? undefined)
                    }
                    className="toon-btn min-h-9 px-4 text-sm [@media(pointer:coarse)]:min-h-11"
                  >
                    <span className="optical-center">Buy</span>
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </Paged>
    </>
  );
}

/** The sell side: the stash's resources with enough units for a lot, each with a Sell button and its window. */
export function ResourceSell({
  resources,
  feeBps,
  rate = null,
  spoilsOff = null,
  onListed,
}: {
  resources: readonly StashResourceDto[] | undefined;
  feeBps: number;
  /** USD per SPOILS, for the dollars of a SPOILS price. */
  rate?: number | null;
  /** Why a SPOILS lot cannot be listed now (no wallet, the iDos client); CR always can. */
  spoilsOff?: string | null;
  onListed: () => void;
}) {
  const [selling, setSelling] = useState<StashResourceDto | null>(null);
  const rows = (resources ?? []).filter((r) => r.units >= RES_MARKET.LOT_MIN);
  if (rows.length === 0) return null;
  return (
    <section className="toon-panel flex shrink-0 flex-col gap-2 bg-[#161b28]/95 p-4 short:p-3">
      <h2 className="toon-text-thin text-lg tracking-wide text-white">
        Sell resources
      </h2>
      <ul className="flex flex-col gap-1.5">
        {rows.map((r) => (
          <li
            key={r.def}
            className="font-body flex items-center gap-2 text-sm text-white/90"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={resourceIcon(r.resource)}
              alt=""
              width={28}
              height={28}
              className="h-7 w-7 object-contain"
            />
            <span className="min-w-0 flex-1 truncate">
              {resourceLotLabel(r.resource, r.units, r.bp)}
            </span>
            <button
              type="button"
              onClick={() => setSelling(r)}
              className="toon-btn min-h-9 px-3 text-sm [@media(pointer:coarse)]:min-h-11"
            >
              <span className="optical-center">Sell</span>
            </button>
          </li>
        ))}
      </ul>
      {selling && (
        <ResourceListDialog
          row={selling}
          feeBps={feeBps}
          rate={rate}
          spoilsOff={spoilsOff}
          onClose={() => setSelling(null)}
          onListed={() => {
            setSelling(null);
            onListed();
          }}
        />
      )}
    </section>
  );
}

/** The seller's resource lots (open first), with Cancel. */
export function MyResourceLots({
  refreshKey,
  onChanged,
}: {
  refreshKey: number;
  onChanged: () => void;
}) {
  const res = useResource<ResLotsResponse>(
    `/api/p2p/res/listings?mine=1&k=${refreshKey}`,
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const rows = res.data?.lots ?? [];
  if (rows.length === 0) return null;
  const now = Date.now();
  const cancel = async (id: string) => {
    setBusy(id);
    setErr(null);
    try {
      await api("/api/p2p/res/cancel", { body: { listingId: id } });
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not cancel.");
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="toon-panel flex shrink-0 flex-col bg-[#161b28]/95 p-4 short:p-3">
      <h2 className="toon-text-thin text-lg tracking-wide text-white">
        Resource lots
      </h2>
      {err && <p className="font-body mb-2 text-sm text-rose-300">{err}</p>}
      <ul className="font-body mt-1 flex flex-col gap-1.5 text-sm">
        {rows.map((l) => (
          <li key={l.id} className="flex items-center gap-2">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={resourceIcon(l.resource)}
              alt=""
              width={28}
              height={28}
              className="h-7 w-7 object-contain"
            />
            <span className="min-w-0 flex-1">
              <span className="font-body block truncate leading-tight text-white/90">
                {resourceLotLabel(l.resource, l.units, l.bp)}
              </span>
              <span className="font-body block text-xs leading-tight text-white/60">
                {l.status === "active"
                  ? l.reserved
                    ? "A buyer is paying…"
                    : `${timeLeft(l.expiresAt, now)} left`
                  : l.status === "sold"
                    ? "Sold"
                    : l.status === "expired"
                      ? "Expired"
                      : "Cancelled"}
              </span>
            </span>
            <span
              className={clsx(
                "tabular-nums",
                l.currency === "cr" ? "text-amber-300" : "text-zooa-lime",
              )}
            >
              {lotPriceText(l.price, l.currency)}
            </span>
            {l.status === "active" && (
              <button
                type="button"
                onClick={() => void cancel(l.id)}
                disabled={busy !== null || l.reserved}
                className="toon-btn-ghost min-h-9 px-2.5 text-xs [@media(pointer:coarse)]:min-h-11"
              >
                <span className="optical-center">
                  {busy === l.id ? "…" : "Cancel"}
                </span>
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function ResourceListDialog({
  row,
  feeBps,
  rate,
  spoilsOff,
  onClose,
  onListed,
}: {
  row: StashResourceDto;
  feeBps: number;
  rate: number | null;
  spoilsOff: string | null;
  onClose: () => void;
  onListed: () => void;
}) {
  const id = useId();
  const [currency, setCurrency] = useState<MarketCurrency>(
    spoilsOff ? "cr" : "spoils",
  );
  const unit = currency === "cr" ? "CR" : "SPOILS";
  const max = Math.min(RES_MARKET.LOT_MAX, row.units);
  const [units, setUnits] = useState(max);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const clean = text.trim().replace(/[ ,_]/g, "");
  const price = /^\d{1,10}$/.test(clean) ? Number(clean) : null;
  const ok =
    price !== null &&
    price > 0 &&
    (currency === "spoils" || price <= MARKET.CR_PRICE_MAX) &&
    units >= RES_MARKET.LOT_MIN &&
    units <= max;
  const net = ok ? sellerGets(price, currency, feeBps) : 0;
  const usd = ok && currency === "spoils" ? usdOf(price, rate) : null;
  const submit = async () => {
    if (!ok || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await api("/api/p2p/res/list", {
        body: { resource: row.resource, units, price, currency },
      });
      onListed();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Listing failed");
    } finally {
      setBusy(false);
    }
  };
  const step = (d: number) =>
    setUnits((u) => Math.max(RES_MARKET.LOT_MIN, Math.min(max, u + d)));
  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-t`}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="toon-panel max-h-[92dvh] w-full max-w-md overflow-y-auto bg-[#161b28] p-5"
      >
        <h2
          id={`${id}-t`}
          className="toon-text-thin text-2xl tracking-wide text-white"
        >
          {sellResourceTitle(row.resource)}
        </h2>
        <p className="font-body mt-1 text-xs text-white/65">{`${resourceLotRuleLabel()} ${LOT_ORDER_NOTE} ${RESOURCE_LOT_NOTE}`}</p>
        <div
          className="mt-4 flex items-center gap-2"
          role="group"
          aria-label="Units"
        >
          <button
            type="button"
            onClick={() => step(-RES_MARKET.LOT_MIN)}
            className="toon-btn-ghost min-h-11 w-11"
            aria-label="Fewer units"
          >
            <span className="optical-center">−</span>
          </button>
          <span className="font-body min-w-0 flex-1 text-center text-base font-bold text-white tabular-nums">
            {resourceLotLabel(
              row.resource,
              units,
              Math.round((row.bp * units) / Math.max(1, row.units)),
            )}
          </span>
          <button
            type="button"
            onClick={() => step(RES_MARKET.LOT_MIN)}
            className="toon-btn-ghost min-h-11 w-11"
            aria-label="More units"
          >
            <span className="optical-center">+</span>
          </button>
        </div>
        <p className="mt-4 text-xs uppercase tracking-[0.12em] text-white/75">
          Sell for
        </p>
        <CurrencyToggle
          value={currency}
          onChange={setCurrency}
          spoilsOff={spoilsOff}
        />
        {spoilsOff && (
          <p className="font-body mt-1 text-xs text-white/60">{spoilsOff}.</p>
        )}
        <label
          htmlFor={`${id}-p`}
          className="mt-4 block text-xs uppercase tracking-[0.12em] text-white/75"
        >
          Price for the lot ({unit})
        </label>
        <input
          id={`${id}-p`}
          autoFocus
          inputMode="numeric"
          autoComplete="off"
          value={text}
          onChange={(e) => setText(e.target.value.slice(0, 14))}
          onKeyDown={onEnterKey(() => void submit())}
          enterKeyHint="done"
          className="mt-2 w-full rounded-2xl border-[3px] border-black bg-white px-4 py-3 text-xl tabular-nums text-black placeholder:text-black/30 focus:outline-none focus:ring-4 focus:ring-zooa-lime/60"
        />
        <p className="font-body mt-2 text-sm text-white/75">
          Market fee {pct(feeBps)}: you receive {ok ? fmt2(net) : "—"} {unit}.
          {usd ? ` Buyer pays ${usd}.` : ""}
        </p>
        {err && (
          <p
            className="font-body mt-2 text-sm font-semibold text-rose-300"
            role="alert"
          >
            {err}
          </p>
        )}
        <div className="mt-5 flex gap-3">
          <button
            type="button"
            onClick={onClose}
            className="toon-btn-ghost min-h-12 flex-1 text-base"
          >
            <span className="optical-center">Cancel</span>
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!ok || busy}
            className="toon-btn min-h-12 flex-1 text-lg"
          >
            <span className="optical-center">
              {busy ? "Listing…" : "List for sale"}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
