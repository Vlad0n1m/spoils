"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import type { MarketCurrency } from "@extract/shared";
import type { StashItemDto, StashResponse } from "@/lib/lobby/api-types";
import type { P2pListingDto } from "@/lib/p2p/market";
import type { IntentDto } from "@/lib/spoils-pay/ledger";
import { describeItem, durWithMax, fmtCr } from "@/lib/items-ui";
import { formatSpoils } from "@/lib/idos/shop-rules";
import { MAIN_SITE_URL } from "@/lib/edition";
import { MARKET_CATS, type MarketCat } from "@/lib/market/templates";
import { panelHref } from "@/lib/lobby/panels";
import { onEnterKey } from "@/lib/enter-key";
import { useSpoilsPayer } from "@/components/spoils-pay/use-spoils-payer";
import { Paged, PagedTiles, Segmented } from "@/components/paged";
import { ItemCard } from "./item-card";
import {
  CurrencyToggle,
  LotPrice,
  lotPriceText,
  sellerGets,
  usdOf,
} from "./market-price";
import {
  MyResourceLots,
  ResourceLotsBoard,
  ResourceSell,
} from "./p2p-resource-lots";
import { api, timeLeft, useResource, type Resource } from "./use-lobby";

interface P2pResponse {
  listings: P2pListingDto[];
  rules: {
    feeBps: number;
    maxActive: number;
    ttlMs: number;
    sellUnlockLevel: number;
    crPriceMax: number;
  };
  usdPerSpoils: number | null;
  wallet: string | null;
}

const CAT_LABEL: Record<MarketCat, string> = {
  all: "All",
  weapon: "Weapons",
  armor: "Armor",
  backpack: "Backpacks",
};
const SORTS = [
  { id: "price_asc", label: "Cheapest" },
  { id: "price_desc", label: "Priciest" },
  { id: "newest", label: "Newest" },
  { id: "rarity", label: "Rarest" },
] as const;
type Side = "sell" | "mine";
const SIDE: ReadonlyArray<{ id: Side; label: string }> = [
  { id: "sell", label: "Sell" },
  { id: "mine", label: "My lots" },
];
type CurFilter = "all" | MarketCurrency;
const CUR_FILTER: ReadonlyArray<{ id: CurFilter; label: string }> = [
  { id: "all", label: "Any price" },
  { id: "cr", label: "CR" },
  { id: "spoils", label: "SPOILS" },
];

const fmt2 = (n: number) =>
  n.toLocaleString("en-US", { maximumFractionDigits: 2 });
const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 1 : 0)}%`;

/**
 * Shop · Market (lib/p2p): players sell gear to players for CR or for SPOILS (pivot 21.10). A CR lot is bought at once
 * from the buyer's credits (the seller gets the price minus the 5 % fee); a SPOILS lot is paid from the buyer's linked
 * wallet straight to the seller's (95 %) plus the 5 % fee, in one transaction, and the item moves on the verified
 * payment — its price shows in dollars at the live rate too. Inside the iDos client CR lots work as anywhere; SPOILS
 * lots are traded on spoils.gg (an iDos balance cannot pay another player). No <form>.
 */
export function P2pMarketTab({
  stash,
  registered,
}: {
  stash: Resource<StashResponse> | null;
  registered: boolean;
}) {
  const payer = useSpoilsPayer();
  const inIdos = payer.via === "idos";
  const [refreshKey, setRefreshKey] = useState(0);
  const [side, setSide] = useState<Side>("sell");
  const [selling, setSelling] = useState<StashItemDto | null>(null);
  const s = stash?.data ?? null;
  const bump = () => {
    setRefreshKey((k) => k + 1);
    void stash?.reload();
    void payer.reload();
  };
  // Loot v2: a lot needs durability ≥ the market's minimum (ITEM_SINKS.LIST_MIN_DUR, sent with the stash).
  const minDur = Math.max(s?.market?.listMinDurPct ?? 0, Number.MIN_VALUE);
  const sellable = s
    ? s.uniques.filter(
        (u) =>
          u.state === "in_stash" &&
          !u.bound &&
          u.lockRaids === 0 &&
          u.dur >= minDur,
      )
    : [];
  const locked = s
    ? s.uniques.filter(
        (u) => u.state === "in_stash" && !u.bound && u.lockRaids > 0,
      ).length
    : 0;
  const rules = useResource<P2pResponse>(
    registered ? `/api/p2p/listings?mine=1&k=${refreshKey}` : null,
  );
  const r = rules.data;
  // Why a SPOILS lot cannot be listed here (CR always can).
  const spoilsOff = inIdos
    ? "SPOILS lots are traded on spoils.gg"
    : r && !r.wallet
      ? "Link a Solana wallet to sell for SPOILS"
      : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 land:grid land:grid-cols-[minmax(0,1.75fr)_minmax(15rem,1fr)] land:grid-rows-[minmax(0,1fr)] land:gap-4 short:!gap-2">
      <div className="flex min-h-0 flex-1 flex-col">
        <P2pBoard
          registered={registered}
          inIdos={inIdos}
          credits={s?.credits ?? null}
          refreshKey={refreshKey}
          onBought={bump}
          payer={payer}
        />
      </div>
      <div className="flex min-h-0 flex-col gap-3 port:max-h-[45%] short:gap-2">
        {!registered ? (
          <section className="toon-panel shrink-0 bg-[#161b28]/95 p-4 short:p-3">
            <h2 className="toon-text-thin text-xl tracking-wide text-white">
              Trade gear
            </h2>
            <p className="font-body mt-2 text-sm text-white/75">
              Register to buy and sell weapons, armor and backpacks with other
              raiders for CR or SPOILS.
            </p>
            <Link
              href={`/auth/register?next=${encodeURIComponent(panelHref({ panel: "shop", tab: "market" }))}`}
              className="toon-btn mt-3 min-h-12 w-full text-lg short:min-h-11"
            >
              <span className="optical-center">Register</span>
            </Link>
          </section>
        ) : (
          <>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
              <Segmented
                options={SIDE}
                value={side}
                onChange={setSide}
                label="Your market"
              />
              <p className="font-body text-sm text-white/70">
                {r ? `${pct(r.rules.feeBps)} fee on sales` : ""}
              </p>
            </div>
            {inIdos && (
              <p className="font-body shrink-0 rounded-xl border-2 border-black bg-white/[0.06] px-3 py-2 text-xs text-white/75">
                CR lots work here. For SPOILS lots{" "}
                <a
                  href={`${MAIN_SITE_URL}${panelHref({ panel: "shop", tab: "market" })}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-bold text-sky-300 underline"
                >
                  open spoils.gg ↗
                </a>{" "}
                (players pay each other from Solana wallets there).
              </p>
            )}
            {side === "sell" && (
              <ResourceSell
                resources={s?.resources}
                feeBps={r?.rules.feeBps ?? 0}
                rate={r?.usdPerSpoils ?? null}
                spoilsOff={spoilsOff}
                onListed={() => {
                  setSide("mine");
                  bump();
                }}
              />
            )}
            {side === "mine" && (
              <MyResourceLots refreshKey={refreshKey} onChanged={bump} />
            )}
            {side === "sell" ? (
              <section className="toon-panel flex min-h-0 flex-1 flex-col bg-[#161b28]/95 p-4 short:p-3">
                <h2 className="sr-only">Sell</h2>
                {s && r && s.level < r.rules.sellUnlockLevel ? (
                  <p className="font-body text-sm text-white/75">
                    Selling unlocks at level {r.rules.sellUnlockLevel}. Buying
                    is open to everyone.
                  </p>
                ) : sellable.length === 0 ? (
                  <p className="font-body text-sm text-white/75">
                    Nothing sellable in your stash.
                    {locked > 0
                      ? ` ${locked} item${locked === 1 ? " is" : "s are"} trade-locked: extract with ${locked === 1 ? "it" : "them"} first.`
                      : ""}{" "}
                    Gear in your loadout is locked.
                  </p>
                ) : (
                  <>
                    <p className="font-body shrink-0 text-sm text-white/70 short:hidden">
                      Pick an item to sell it for CR or SPOILS.
                    </p>
                    <PagedTiles
                      className="mt-3 short:mt-0"
                      gap={10}
                      label="Sellable item pages"
                    >
                      {sellable.map((u) => (
                        <li
                          key={u.id}
                          className="flex w-[5.5rem] justify-center pt-1 short:w-14"
                        >
                          <ItemCard
                            def={u.def}
                            rarity={u.rarity}
                            dur={u.dur}
                            size="md"
                            showName
                            onClick={() => setSelling(u)}
                            title="Sell this item"
                          />
                        </li>
                      ))}
                    </PagedTiles>
                  </>
                )}
              </section>
            ) : (
              <MyLots
                rows={r?.listings ?? []}
                loading={rules.loading}
                onChanged={bump}
              />
            )}
          </>
        )}
      </div>
      {selling && r && (
        <P2pListDialog
          item={selling}
          feeBps={r.rules.feeBps}
          crMax={r.rules.crPriceMax}
          rate={r.usdPerSpoils}
          spoilsOff={spoilsOff}
          onClose={() => setSelling(null)}
          onListed={() => {
            setSelling(null);
            setSide("mine");
            bump();
          }}
        />
      )}
    </div>
  );
}

function P2pBoard({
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
  const [cat, setCat] = useState<MarketCat>("all");
  const [cur, setCur] = useState<CurFilter>("all");
  // WP-10: the Resources chip shows the resource lots (p2p-resource-lots.tsx) in place of the gear.
  const [resources, setResources] = useState(false);
  const [sort, setSort] = useState<(typeof SORTS)[number]["id"]>("price_asc");
  const res = useResource<P2pResponse>(
    resources
      ? null
      : `/api/p2p/listings?cat=${cat}&sort=${sort}${cur === "all" ? "" : `&cur=${cur}`}`,
  );
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ id: string; stage: string } | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const now = Date.now();
  const { reload } = res;
  useEffect(() => {
    if (refreshKey > 0) void reload();
  }, [refreshKey, reload]);
  const rows = res.data?.listings ?? [];
  const rate = res.data?.usdPerSpoils ?? null;
  const wallet = payer.wallets.find((w) => w.name === payer.walletName) ?? null;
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

  const buyCr = async (l: P2pListingDto, name: string) => {
    setBusy({ id: l.id, stage: "Buying…" });
    setMsg(null);
    try {
      await api<{ bought: true; credits: number }>("/api/p2p/buy", {
        body: { listingId: l.id },
      });
      setMsg({
        ok: true,
        text: `Bought ${name} for ${fmtCr(l.price)}. It's in your stash.`,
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

  const buy = async (l: P2pListingDto) => {
    const name = describeItem({ def: l.item.def, rarity: l.item.rarity }).name;
    if (l.currency === "cr") return buyCr(l, name);
    setBusy({ id: l.id, stage: "Reserving…" });
    setMsg(null);
    let intent: IntentDto | null = null;
    try {
      intent = (
        await api<{ intent: IntentDto }>("/api/p2p/buy", {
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
          text: `Bought ${name} for ${formatSpoils(l.price)} SPOILS. It's in your stash.`,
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
      // Nothing signed yet (wallet rejected, no balance): free the lot for other buyers.
      if (intent)
        await api("/api/p2p/release", { body: { listingId: l.id } }).catch(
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

  const chip = (on: boolean, tone: "lime" | "amber" = "lime") =>
    clsx(
      "rounded-full border-2 border-black px-3 py-1.5 text-xs tracking-wide transition lg:text-[0.8125rem] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-4",
      on
        ? `${tone === "lime" ? "bg-zooa-lime" : "bg-amber-300"} text-black shadow-[0_2px_0_#000]`
        : "bg-black/30 text-white/75 hover:text-white",
    );

  return (
    <section className="toon-panel flex min-h-0 flex-1 flex-col bg-[#161b28]/95 p-5 short:p-3">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="toon-text-thin text-2xl tracking-wide text-white short:sr-only">
          Market
        </h2>
        <div className="flex flex-wrap items-center gap-1.5">
          {MARKET_CATS.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => {
                setCat(c);
                setResources(false);
              }}
              aria-pressed={!resources && cat === c}
              className={chip(!resources && cat === c)}
            >
              {CAT_LABEL[c]}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setResources(true)}
            aria-pressed={resources}
            className={chip(resources, "amber")}
          >
            Resources
          </button>
          <label className="sr-only" htmlFor="p2p-sort">
            Sort
          </label>
          <select
            hidden={resources}
            id="p2p-sort"
            value={sort}
            onChange={(e) => setSort(e.target.value as typeof sort)}
            className="ml-1 rounded-full border-2 border-black bg-white px-3 py-1.5 text-xs text-black lg:text-[0.8125rem] [@media(pointer:coarse)]:min-h-11"
          >
            {SORTS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      </header>
      {!resources && (
        <div
          className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Currency"
        >
          {CUR_FILTER.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setCur(c.id)}
              aria-pressed={cur === c.id}
              className={chip(cur === c.id, c.id === "cr" ? "amber" : "lime")}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
      {resources && (
        <ResourceLotsBoard
          registered={registered}
          inIdos={inIdos}
          credits={credits}
          refreshKey={refreshKey}
          onBought={onBought}
          payer={payer}
        />
      )}
      {!resources && (busy || msg) && (
        <p
          role="status"
          className={clsx(
            "font-body mt-3 shrink-0 rounded-xl border-2 border-black px-3 py-2 text-sm font-semibold text-black short:mt-1.5 short:py-1 short:text-xs",
            busy ? "bg-white/80" : msg?.ok ? "bg-zooa-lime" : "bg-rose-300",
          )}
        >
          {busy ? busy.stage : msg?.text}
        </p>
      )}
      {!resources && res.error && (
        <p className="font-body mt-4 shrink-0 text-sm text-rose-300">
          {res.error}
        </p>
      )}
      {!resources && !res.error && rows.length === 0 && (
        <p className="font-body mt-6 shrink-0 rounded-2xl border-2 border-dashed border-white/15 p-6 text-center text-sm text-white/70">
          {res.loading
            ? "Loading listings…"
            : "Nothing for sale in this category yet."}
        </p>
      )}
      {!resources && (
        <Paged
          as="ul"
          className="mt-4 short:mt-2"
          gap={8}
          minCol={360}
          maxCols={2}
          resetKey={`${cat}:${sort}:${cur}`}
          label="Market pages"
        >
          {rows.map((l) => {
            const d = describeItem({ def: l.item.def, rarity: l.item.rarity });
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
                  "grid grid-cols-[auto_1fr_auto] items-center gap-3 rounded-2xl border-2 border-black bg-black/25 p-2.5 pr-3 sm:grid-cols-[auto_1fr_auto_auto] short:gap-2 short:p-1.5 short:pr-2",
                  l.mine && "bg-sky-300/10",
                )}
              >
                <ItemCard
                  def={l.item.def}
                  rarity={l.item.rarity}
                  dur={l.item.dur}
                  size="sm"
                />
                <div className="min-w-0">
                  <p className="truncate text-sm tracking-wide text-white">
                    {d.name}
                  </p>
                  <p className="font-body truncate text-xs text-white/70 lg:text-[0.8125rem]">
                    <span style={{ color: d.color }}>{d.rarityName}</span> ·{" "}
                    {durWithMax(l.item.dur, l.item.maxDur)} ·{" "}
                    {l.mine ? "you" : l.seller}
                    <span className="hidden sm:inline">
                      {" "}
                      · {timeLeft(l.expiresAt, now)} left
                    </span>
                  </p>
                </div>
                <LotPrice
                  price={l.price}
                  currency={l.currency}
                  rate={rate}
                  className="text-right text-lg max-sm:col-span-3 max-sm:row-start-2 max-sm:text-left sm:text-xl short:!text-base"
                />
                <div className="max-sm:col-start-3 max-sm:row-start-1">
                  {l.mine ? (
                    <span className="text-xs uppercase tracking-wider text-sky-300 lg:text-[0.8125rem]">
                      Your lot
                    </span>
                  ) : !registered ? null : l.reserved ? (
                    <span className="text-xs uppercase tracking-wider text-amber-300 lg:text-[0.8125rem]">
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
      )}
      {!resources &&
        spoilsCannot &&
        spoilsCannot !== "Open spoils.gg to pay SPOILS lots" &&
        rows.some((l) => l.currency === "spoils" && !l.mine) && (
          <p className="font-body mt-2 shrink-0 text-xs text-white/65">
            {spoilsCannot === "No wallet on this device" ? (
              "SPOILS lots: no wallet to sign with on this device (Phantom, Solflare, Backpack, Seeker)."
            ) : (
              <>
                SPOILS lots are paid from your Solana wallet to the
                seller&apos;s.{" "}
                <Link href="/wallet" className="text-sky-300 underline">
                  Connect wallet
                </Link>
              </>
            )}
          </p>
        )}
    </section>
  );
}

function MyLots({
  rows,
  loading,
  onChanged,
}: {
  rows: P2pListingDto[];
  loading: boolean;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const now = Date.now();
  const cancel = async (id: string) => {
    setBusy(id);
    setErr(null);
    try {
      await api("/api/p2p/cancel", { body: { listingId: id } });
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not cancel.");
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="toon-panel flex min-h-0 flex-1 flex-col bg-[#161b28]/95 p-4 short:p-3">
      <h2 className="sr-only">My lots</h2>
      {err && (
        <p className="font-body mb-2 shrink-0 text-sm text-rose-300">{err}</p>
      )}
      {rows.length === 0 ? (
        <p className="font-body text-sm text-white/70">
          {loading ? "Loading…" : "No lots yet."}
        </p>
      ) : (
        <Paged
          as="ul"
          flowClassName="font-body text-sm"
          gap={6}
          label="My lot pages"
        >
          {rows.map((l) => {
            const d = describeItem({ def: l.item.def, rarity: l.item.rarity });
            return (
              <li key={l.id} className="flex items-center gap-2">
                <ItemCard
                  def={l.item.def}
                  rarity={l.item.rarity}
                  dur={l.item.dur}
                  size="sm"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-white/90">{d.name}</span>
                  <span className="block text-xs text-white/60">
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
            );
          })}
        </Paged>
      )}
    </section>
  );
}

function P2pListDialog({
  item,
  feeBps,
  crMax,
  rate,
  spoilsOff,
  onClose,
  onListed,
}: {
  item: StashItemDto;
  feeBps: number;
  crMax: number;
  rate: number | null;
  spoilsOff: string | null;
  onClose: () => void;
  onListed: () => void;
}) {
  const id = useId();
  const [currency, setCurrency] = useState<MarketCurrency>(
    spoilsOff ? "cr" : "spoils",
  );
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = describeItem({ def: item.def, rarity: item.rarity });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const raw = text.trim().replace(/[ ,_]/g, "");
  const price = /^\d{1,10}$/.test(raw) ? Number(raw) : null;
  const ok =
    price !== null && price > 0 && (currency === "spoils" || price <= crMax);
  const unit = currency === "cr" ? "CR" : "SPOILS";
  const net = ok ? sellerGets(price, currency, feeBps) : 0;
  const submit = async () => {
    if (!ok || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await api("/api/p2p/list", {
        body: { itemId: item.id, price, currency },
      });
      onListed();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Listing failed");
    } finally {
      setBusy(false);
    }
  };
  const usd = ok && currency === "spoils" ? usdOf(price, rate) : null;
  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 pl-[max(1rem,var(--safe-l))] pr-[max(1rem,var(--safe-r))]"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-t`}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="toon-panel scroll-fade max-h-[92dvh] w-full max-w-md overflow-y-auto bg-[#161b28] p-6 short:grid short:max-w-3xl short:grid-cols-2 short:gap-x-5 short:p-4"
      >
        <div>
          <div className="flex items-center gap-4">
            <ItemCard
              def={item.def}
              rarity={item.rarity}
              dur={item.dur}
              size="lg"
            />
            <div className="min-w-0">
              <h2
                id={`${id}-t`}
                className="toon-text-thin truncate text-2xl tracking-wide text-white"
              >
                Sell {d.name}
              </h2>
              <p
                className="text-xs uppercase tracking-wider lg:text-[0.8125rem]"
                style={{ color: d.color }}
              >
                {d.rarityName} · {durWithMax(item.dur, item.maxDur)} durability
              </p>
            </div>
          </div>
          <p className="mt-5 text-xs uppercase tracking-[0.12em] text-white/75 short:mt-3 lg:text-[0.8125rem]">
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
            className="mt-4 block text-xs uppercase tracking-[0.12em] text-white/75 lg:text-[0.8125rem]"
          >
            Price ({unit})
          </label>
          <div className="mt-2 flex items-center gap-2">
            <input
              id={`${id}-p`}
              autoFocus
              inputMode="numeric"
              autoComplete="off"
              placeholder="0"
              value={text}
              onChange={(e) => setText(e.target.value.slice(0, 14))}
              onKeyDown={onEnterKey(() => void submit())}
              enterKeyHint="done"
              className="w-full rounded-2xl border-[3px] border-black bg-white px-4 py-3 text-xl tabular-nums text-black placeholder:text-black/30 focus:outline-none focus:ring-4 focus:ring-zooa-lime/60"
            />
            <span className="text-lg text-white/70">{unit}</span>
          </div>
          {text && !ok && (
            <p className="font-body mt-1 text-sm text-rose-300">
              {currency === "cr"
                ? `Enter a whole number of CR, up to ${fmtCr(crMax)}.`
                : "Enter a whole number of SPOILS, like 50000."}
            </p>
          )}
        </div>
        <div>
          <dl className="font-body mt-5 grid grid-cols-[1fr_auto] gap-y-1.5 rounded-2xl border-2 border-black bg-black/30 p-4 text-sm short:mt-0">
            <dt className="text-white/75">Buyer pays</dt>
            <dd className="text-right tabular-nums text-white">
              {ok
                ? `${lotPriceText(price, currency)}${usd ? ` (${usd})` : ""}`
                : "—"}
            </dd>
            <dt className="text-white/75">Market fee ({pct(feeBps)})</dt>
            <dd className="text-right tabular-nums text-white/80">
              {ok ? `− ${fmt2(price - net)}` : "—"}
            </dd>
            <dt className="font-semibold text-white">You receive</dt>
            <dd
              className={clsx(
                "text-right font-semibold tabular-nums",
                currency === "cr" ? "text-amber-300" : "text-zooa-lime",
              )}
            >
              {ok ? `${fmt2(net)} ${unit}` : "—"}
            </dd>
          </dl>
          <p className="font-body mt-3 text-xs text-white/65">
            {currency === "cr"
              ? "Paid in CR to your account the moment someone buys. "
              : "Paid straight to your linked wallet when someone buys. "}
            The lot lasts 7 days; you can cancel it unless a buyer is paying.
          </p>
          {err && (
            <p
              className="font-body mt-3 text-sm font-semibold text-rose-300"
              role="alert"
            >
              {err}
            </p>
          )}
          <div className="mt-6 flex gap-3 short:mt-4">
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
    </div>
  );
}
